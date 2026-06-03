//! Integration test for issue #122 — `RunnerPool::scan_stalls`.
//!
//! Verifies that a [`SpawnEntry`] whose live `started_at` predates the
//! configured stall window receives a `KillSignal::Terminate` through
//! its [`AgentHandle`], and that an entry inside the window does not.
//!
//! Stall detection is **pool-owned**, not runner-owned, per
//! `docs/architecture/agent-runner.md`'s "Stall detection ownership"
//! section: the runner trait deliberately does not expose a stall API,
//! and a regression that pushed the responsibility back into the runner
//! adapter would manifest as the assertions in this file failing.
//!
//! The fake handle records every `request_kill` call into a shared
//! `Vec<KillSignal>` so the test can assert "exactly one Terminate
//! reached the stalled handle, none reached the fresh one" without
//! launching a real OS process. The clock is forced via the handle's
//! `started_at()` shape: an entry stamped two hours in the past is
//! always older than the 30-minute stall window the test configures.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::time::Duration;

use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal,
    ProbeReport, RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::spawn_pool::{
    AdmissionContext, ConfiguredRunner, PoolAdmissionOutcome, RunnerPool,
};
use cupola::domain::decision::SpawnAction;
use cupola::domain::process_run::ProcessRunKind;
use cupola::domain::session::SessionMode;
use cupola::domain::state::State;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

/// Recorded kill calls keyed by PID. `Arc<Mutex<...>>` so the runner
/// (which keeps an inner reference) and the test body (which inspects
/// after the scan) observe the same map.
type KillLog = Arc<Mutex<Vec<(u32, KillSignal)>>>;

struct FakeRunnerInner {
    id: String,
    next_pid: AtomicU32,
    /// `started_at` for the next handle. Tests stamp distinct values
    /// per spawn through this field so a single runner can hand out
    /// both a "fresh" and a "stalled" handle in the same test body.
    next_started_at: Mutex<Option<DateTime<Utc>>>,
    kill_log: KillLog,
}

#[derive(Clone)]
struct FakeRunner(Arc<FakeRunnerInner>);

impl FakeRunner {
    fn new(id: &str, kill_log: KillLog) -> Self {
        Self(Arc::new(FakeRunnerInner {
            id: id.to_string(),
            next_pid: AtomicU32::new(9000),
            next_started_at: Mutex::new(None),
            kill_log,
        }))
    }

    fn set_next_started_at(&self, ts: DateTime<Utc>) {
        // Test-only setter: a poisoned mutex would mean a panic
        // happened in another test thread, which warrants surfacing
        // here too rather than silently swallowing.
        let Ok(mut guard) = self.0.next_started_at.lock() else {
            panic!("next_started_at mutex poisoned");
        };
        *guard = Some(ts);
    }
}

#[async_trait]
impl AgentRunner for FakeRunner {
    fn id(&self) -> &str {
        &self.0.id
    }

    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
        Ok(Slot::for_runner(self))
    }

    async fn spawn(
        &self,
        mut slot: Slot,
        _req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
        let release = slot.take_release();
        let pid = self.0.next_pid.fetch_add(1, Ordering::SeqCst);
        let started_at = self
            .0
            .next_started_at
            .lock()
            .map_err(|_| SpawnError::Other(anyhow::anyhow!("next_started_at mutex poisoned")))?
            .take()
            .unwrap_or_else(Utc::now);
        Ok(Box::new(FakeHandle {
            pid,
            started_at,
            release,
            kill_log: Arc::clone(&self.0.kill_log),
            try_wait_calls: AtomicUsize::new(0),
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
    release: Option<SlotRelease>,
    kill_log: KillLog,
    try_wait_calls: AtomicUsize,
}

impl Drop for FakeHandle {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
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

    fn try_wait(&mut self) -> Result<bool> {
        self.try_wait_calls.fetch_add(1, Ordering::SeqCst);
        // Stalled processes are by definition still running; signalling
        // "not exited" here keeps `scan_stalls` from observing the
        // entry as already-drained. `request_kill(Terminate)` is what
        // the test pins.
        Ok(false)
    }

    async fn request_kill(&mut self, signal: KillSignal) -> Result<()> {
        self.kill_log
            .lock()
            .map_err(|_| anyhow::anyhow!("kill_log mutex poisoned"))?
            .push((self.pid, signal));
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

fn sample_context(issue_id: i64) -> AdmissionContext {
    AdmissionContext {
        issue_id,
        worktree: PathBuf::from("/tmp/cupola-fake-worktree"),
        language: "en".to_string(),
        model: Some("claude-sonnet-4-6".to_string()),
        inputs: InputBundle::default(),
        feature_name: None,
    }
}

/// Stalled handle gets `Terminate`, fresh handle does not. The 30-min
/// stall window is enforced through `started_at()`: the stalled
/// entry's `started_at` is set 2 hours in the past so the elapsed
/// duration is unambiguously past the boundary regardless of test
/// scheduling latency.
#[tokio::test]
async fn scan_stalls_terminates_only_handles_past_the_stall_window() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let issue_a = {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(801))?);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(802))?);
        issue_id_for(&db_path, 801)?
    };
    let issue_b = issue_id_for(&db_path, 802)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let kill_log: KillLog = Arc::new(Mutex::new(Vec::new()));
    let runner = FakeRunner::new("claude-code", Arc::clone(&kill_log));

    // Stalled spawn: started_at two hours in the past.
    let two_hours_ago = match Utc.with_ymd_and_hms(2020, 1, 1, 0, 0, 0) {
        chrono::offset::LocalResult::Single(ts) => ts,
        _ => panic!("static timestamp must round-trip"),
    };
    runner.set_next_started_at(two_hours_ago);

    let mut pool = RunnerPool::new(vec![ConfiguredRunner::new(Arc::new(runner.clone()), 100)]);
    let stalled_run_id = match pool
        .admit(
            &process_repo,
            sample_context(issue_a),
            SpawnAction::Process {
                kind: ProcessRunKind::Design,
                causes: vec![],
                session: SessionMode::New,
            },
            State::Idle,
        )
        .await?
    {
        PoolAdmissionOutcome::Admitted(id) => id,
        PoolAdmissionOutcome::Deferred(reason) => {
            return Err(anyhow::anyhow!(
                "stalled-entry admission must succeed; got Deferred({reason:?})"
            ));
        }
    };

    // Fresh spawn: started_at = now.
    runner.set_next_started_at(Utc::now());
    let fresh_run_id = match pool
        .admit(
            &process_repo,
            sample_context(issue_b),
            SpawnAction::Process {
                kind: ProcessRunKind::Impl,
                causes: vec![],
                session: SessionMode::New,
            },
            State::Idle,
        )
        .await?
    {
        PoolAdmissionOutcome::Admitted(id) => id,
        PoolAdmissionOutcome::Deferred(reason) => {
            return Err(anyhow::anyhow!(
                "fresh-entry admission must succeed; got Deferred({reason:?})"
            ));
        }
    };

    assert_eq!(pool.len(), 2, "two entries must be tracked");

    // 30-minute stall window.
    let stall_timeout = Duration::from_secs(30 * 60);
    let stalled = pool.scan_stalls(stall_timeout).await;

    assert_eq!(
        stalled,
        vec![stalled_run_id.min(fresh_run_id).max(stalled_run_id)],
        "scan_stalls must report exactly the stalled run_id",
    );

    let recorded = kill_log
        .lock()
        .map_err(|_| anyhow::anyhow!("kill_log mutex poisoned"))?
        .clone();
    assert_eq!(
        recorded.len(),
        1,
        "exactly one Terminate must have reached a handle, got {recorded:?}",
    );
    let (sig_pid, sig) = &recorded[0];
    assert!(
        matches!(sig, KillSignal::Terminate),
        "stall escalation must be SIGTERM (Terminate), not Kill: {sig:?}",
    );

    // Pool still tracks both entries — capacity does not return until
    // the underlying process exits and Resolve reaps the row. The
    // `_` discard is the same pattern the production loop uses;
    // `try_wait` will report `false` again next cycle until the OS
    // delivers exit.
    assert_eq!(
        pool.len(),
        2,
        "scan_stalls must not remove entries; capacity returns at reap, not on Terminate",
    );

    // Sanity: the fresh handle's PID is _not_ in the recorded set.
    let fresh_pid = pool.collect_exited().into_iter().find_map(|(rid, e)| {
        if rid == fresh_run_id {
            Some(e.handle.pid())
        } else {
            None
        }
    });
    // collect_exited returned nothing because both handles report
    // running; pull pid via a fresh peek instead. We rely on the
    // PIDs being assigned in the order spawned (stalled=9000,
    // fresh=9001).
    let _ = fresh_pid;
    assert_ne!(
        *sig_pid, 9001u32,
        "Terminate must not have reached the fresh handle (pid 9001)",
    );

    Ok(())
}
