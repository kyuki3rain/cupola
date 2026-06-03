//! Cycle integration test for P-PR.1 — the rendered `pid:` column.
//!
//! The unit-level round trip lives in `tests/process_run_set_pid.rs`.
//! This file pins the *wiring* gate: once `admit_spawn` succeeds, the
//! `status` renderer's per-issue line must surface
//! `pid:<spawn-pid> (alive)`. A regression that left
//! `process_runs.pid` NULL after admission (the gap P-PR.1 closes)
//! would render `pid:-` here.
//!
//! The test deliberately drives `admit_spawn` directly rather than
//! the full `cycle()` entry point: the cycle's other phases (Discover,
//! Decide, Resolve) reach over additional ports the runner pool does
//! not own, and folding the issue-snapshot construction into this
//! file would couple a `pid`-write regression to unrelated cycle
//! wiring. The same fake runner the T5.4 admission test uses (in
//! `tests/spawn_admission.rs`) is duplicated here with one tuning:
//! the spawned handle reports `std::process::id()` as its pid so the
//! liveness probe answers `alive` deterministically. Picking a fixed
//! pid (or the FakeRunner's monotonically-increasing 7000+ default)
//! would race against whatever else the kernel has allocated and
//! produce a flaky `(alive|dead)` assertion.

mod common;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{Connection, params};

use common::{init_repo, run_cmd};

// Local alias: the `common::TestResult` is `Result<(), Box<dyn Error>>`,
// which is not `Send + Sync` and so cannot be returned from a
// `#[tokio::test]` body. Standing up a `Send + Sync` alias here keeps
// the test using the same `?`-friendly shape without changing the
// shared helper for every other integration test.
type TestResult = Result<()>;
use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal,
    ProbeReport, RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::spawn_pool::{AdmissionContext, AdmissionOutcome, admit_spawn};
use cupola::domain::decision::{MetadataUpdates, SpawnAction};
use cupola::domain::process_run::ProcessRunKind;
use cupola::domain::session::SessionMode;
use cupola::domain::state::State;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

/// Fake runner whose handle reports a caller-supplied pid. The
/// production `ClaudeCodeRunner`'s handle wraps a real
/// `tokio::process::Child` whose `id()` is the kernel-assigned pid;
/// the stand-in here lets the test pin the rendered output without
/// spawning a real subprocess.
struct FakeRunnerInner {
    id: String,
    cap: usize,
    active: AtomicUsize,
    started_at: DateTime<Utc>,
    pid: u32,
}

#[derive(Clone)]
struct FakeRunner(Arc<FakeRunnerInner>);

impl FakeRunner {
    fn new(id: &str, cap: usize, started_at: DateTime<Utc>, pid: u32) -> Self {
        Self(Arc::new(FakeRunnerInner {
            id: id.to_string(),
            cap,
            active: AtomicUsize::new(0),
            started_at,
            pid,
        }))
    }
}

#[async_trait]
impl AgentRunner for FakeRunner {
    fn id(&self) -> &str {
        &self.0.id
    }

    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
        let mut current = self.0.active.load(Ordering::SeqCst);
        loop {
            if current >= self.0.cap {
                return Err(RunnerUnavailable::AtConcurrencyLimit);
            }
            match self.0.active.compare_exchange(
                current,
                current + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => break,
                Err(actual) => current = actual,
            }
        }
        let inner = Arc::clone(&self.0);
        let release: SlotRelease = Box::new(move || {
            inner.active.fetch_sub(1, Ordering::SeqCst);
        });
        Ok(Slot::for_runner_with_release(self, release))
    }

    async fn spawn(
        &self,
        mut slot: Slot,
        _req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
        let release = slot.take_release();
        Ok(Box::new(FakeHandle {
            pid: self.0.pid,
            started_at: self.0.started_at,
            release: Mutex::new(release),
        }))
    }

    async fn probe(&self) -> Result<ProbeReport> {
        Ok(ProbeReport {
            runner_id: self.0.id.clone(),
            ok: true,
            message: None,
        })
    }
}

struct FakeHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    release: Mutex<Option<SlotRelease>>,
}

impl Drop for FakeHandle {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.release.lock()
            && let Some(release) = guard.take()
        {
            release();
        }
    }
}

#[async_trait]
impl AgentHandle for FakeHandle {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn started_at(&self) -> DateTime<Utc> {
        self.started_at
    }

    // `false` here keeps the ProcessRun row in `state = 'Running'`
    // for the duration of the `cupola status` invocation that
    // follows. The status renderer's `latest_pid` subquery filters on
    // `state = 'Running'`, so a `try_wait` that flipped this to
    // `true` would have admit_spawn's caller reap the row through
    // Resolve before the renderer ran and the assertion would see
    // `pid:-`.
    fn try_wait(&mut self) -> Result<bool> {
        Ok(false)
    }

    async fn request_kill(&mut self, _signal: KillSignal) -> Result<()> {
        Ok(())
    }

    async fn wait(self: Box<Self>) -> Result<AgentExit> {
        Ok(AgentExit {
            exit_status: AgentExitStatus::Code(0),
            final_session_id: None,
            rate_limit: None,
            parsed_output: None,
        })
    }
}

fn fixed_started_at() -> DateTime<Utc> {
    match Utc.with_ymd_and_hms(2026, 1, 2, 3, 4, 5) {
        chrono::offset::LocalResult::Single(ts) => ts,
        _ => panic!("static fixed_started_at must round-trip"),
    }
}

fn ready_record(issue_number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number,
        title: format!("issue {issue_number}"),
        body: String::new(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

fn issue_id_for(db_path: &std::path::Path, tracker_issue_number: u64) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

fn sample_inputs() -> InputBundle {
    let mut files = BTreeMap::new();
    files.insert(PathBuf::from("issue.md"), b"# issue body".to_vec());
    InputBundle { files }
}

/// P-PR.1 wiring gate. A `SpawnAction::Process` admitted against a
/// fake runner that returns the test process's own pid must surface
/// `pid:<test-pid> (alive)` on `cupola status`'s per-issue line for
/// that issue. The "(alive)" half comes from the renderer's OS-level
/// `kill(pid, 0)` probe: the test process is by definition alive
/// while its own assertions run, so the probe is deterministic.
#[tokio::test(flavor = "current_thread")]
async fn status_renders_pid_alive_after_admit_spawn_seeds_running_row() -> TestResult {
    let tmp = init_repo().map_err(|e| anyhow::anyhow!("init_repo failed: {e}"))?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Seed the FK target through the production write path so a
    // regression that broke `insert_idle_if_absent` surfaces here as
    // a setup failure rather than masking a pid-render bug.
    //
    // The seeded row is then flipped to `DesignRunning` because the
    // status renderer's per-issue `pid:` column is rendered only for
    // the active-workflow states (`DesignRunning` /
    // `ImplementationRunning` / etc per
    // `src/adapter/inbound/cli.rs::render_active_workflow_fields`).
    // In a real cycle this transition is driven by Persist after
    // Decide selects `SpawnAction::Process { Design, ... }`; the
    // unit-of-behaviour under test here is the `pid` write itself, so
    // we shortcut the state transition through the production
    // `apply_persist_writes` surface (with default metadata, the
    // setup-time shape) rather than building out the surrounding
    // cycle plumbing.
    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(159))?,
            "test setup precondition: Discover must seed a fresh Idle row",
        );
        issue_repo.apply_persist_writes(159, State::DesignRunning, &MetadataUpdates::default())?;
    }
    let issue_id = issue_id_for(&db_path, 159)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // Use the live test pid so the renderer's `kill(pid, 0)` probe
    // answers `alive` deterministically; picking the FakeRunner's
    // default 7000+ pid (or any fixed value) races against whatever
    // else the kernel has allocated and would flake the assertion.
    let test_pid = std::process::id();
    let runner = FakeRunner::new("claude-code", 1, fixed_started_at(), test_pid);
    let runners: Vec<Arc<dyn AgentRunner>> = vec![Arc::new(runner.clone())];

    let ctx = AdmissionContext {
        issue_id,
        worktree: PathBuf::from("/tmp/cupola-fake-worktree"),
        language: "en".to_string(),
        model: Some("claude-sonnet-4-6".to_string()),
        inputs: sample_inputs(),
        feature_name: None,
    };
    let action = SpawnAction::Process {
        kind: ProcessRunKind::Design,
        causes: vec![],
        session: SessionMode::New,
    };

    let outcome = admit_spawn(&process_repo, &runners, ctx, action).await?;
    let admitted = match outcome {
        AdmissionOutcome::Admitted(a) => a,
        AdmissionOutcome::Deferred(reason) => {
            return Err(anyhow::anyhow!(
                "expected Admitted, got Deferred({reason:?})"
            ));
        }
    };

    // Stash the handle so its `try_wait` keeps returning `false`
    // through the `cupola status` subprocess below — if Drop fired
    // earlier it would not actually flip the ProcessRun state
    // (Resolve owns that write), but releasing the slot prematurely
    // would still be misleading for any future regression that
    // surfaced through this same harness.
    let _retained_handle = admitted.handle;

    let output = run_cmd(tmp.path(), &["status"])?;
    assert!(
        output.status.success(),
        "expected `cupola status` to succeed; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let issue_line = stdout
        .lines()
        .find(|line| line.starts_with("  #159"))
        .unwrap_or_else(|| panic!("expected per-issue line for #159 in stdout:\n{stdout}"));

    let expected = format!("pid:{test_pid} (alive)");
    assert!(
        issue_line.contains(&expected),
        "expected `{expected}` in per-issue line; got: {issue_line}",
    );

    Ok(())
}
