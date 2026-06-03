//! Integration test for issue #157 — pool reap records the
//! runner-local rate-limit cooldown.
//!
//! Pins path 3 of `docs/architecture/agent-runner.md` "Three paths,
//! one outcome": when `AgentExit.rate_limit` surfaces a post-spawn
//! rate-limit hit, the pool reap calls
//! `AgentRunner::record_rate_limit` before Resolve persists the row.
//! Without this call, the next cycle's `try_acquire_slot` would happily
//! admit another spawn against the same backend and immediately re-hit
//! the same 429.
//!
//! Setup:
//! - Real `SqliteProcessRunRepository` against a temp DB seeded with
//!   one Idle issue.
//! - A `RunnerPool` over a `CooldownTrackingFakeRunner` whose
//!   `record_rate_limit` mutates an internal `Mutex<Option<...>>` and
//!   whose `try_acquire_slot` refuses with `RunnerUnavailable::RateLimited`
//!   once the cooldown is recorded.
//! - The runner hands out a `FakeHandle` whose `wait()` returns
//!   `AgentExit { rate_limit: Some(RateLimitHit { ... }), .. }`.
//!
//! Verification:
//! - `RunnerPool::collect_exited` drains the entry whose handle reports
//!   exited.
//! - `resolve_exited_run` consumes the entry and routes through the
//!   rate-limit branch, which calls `runner.record_rate_limit`.
//! - After the reap, `runner.try_acquire_slot()` returns
//!   `Err(RunnerUnavailable::RateLimited { until: Some(t), kind: ... })`.
//!
//! A regression that wired the trait method but forgot the call site
//! inside Resolve (or one that consumed `exit.rate_limit` without
//! threading the runner reference through `SpawnEntry`) would leave
//! `try_acquire_slot` still returning Ok — pinned here.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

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
    ProbeReport, RateLimitHit, RateLimitKind, RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::resolve::resolve_exited_run;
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

/// Fake runner that mirrors the cooldown semantics of
/// [`cupola::adapter::outbound::claude_code_runner::ClaudeCodeRunner`]
/// just closely enough to pin the reap-records-cooldown contract:
///
/// - `try_acquire_slot` consults the cooldown first and refuses with
///   `RateLimited` while it is set; otherwise admits up to `cap` slots.
/// - `record_rate_limit` stores the `(kind, until)` pair so subsequent
///   acquires fail.
/// - `spawn` hands out a `FakeHandle` whose `wait()` returns the
///   pre-programmed `AgentExit`, including the rate-limit hit under
///   test.
struct FakeRunnerInner {
    id: String,
    cap: usize,
    active: AtomicUsize,
    started_at: DateTime<Utc>,
    next_pid: AtomicU32,
    exit_program: ExitProgram,
    cooldown: Mutex<Option<(RateLimitKind, Option<DateTime<Utc>>)>>,
}

#[derive(Clone)]
struct ExitProgram {
    rate_limit: Option<RateLimitHit>,
}

#[derive(Clone)]
struct CooldownTrackingFakeRunner(Arc<FakeRunnerInner>);

impl CooldownTrackingFakeRunner {
    fn new(id: &str, cap: usize, started_at: DateTime<Utc>, exit_program: ExitProgram) -> Self {
        Self(Arc::new(FakeRunnerInner {
            id: id.to_string(),
            cap,
            active: AtomicUsize::new(0),
            started_at,
            next_pid: AtomicU32::new(9000),
            exit_program,
            cooldown: Mutex::new(None),
        }))
    }
}

#[async_trait]
impl AgentRunner for CooldownTrackingFakeRunner {
    fn id(&self) -> &str {
        &self.0.id
    }

    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
        // Cooldown check first — mirrors ClaudeCodeRunner so the test
        // asserts on the same observable a production runner would
        // refuse on.
        if let Ok(g) = self.0.cooldown.lock()
            && let Some((kind, until)) = g.as_ref()
        {
            return Err(RunnerUnavailable::RateLimited {
                until: *until,
                kind: kind.clone(),
            });
        }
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
        let pid = self.0.next_pid.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(FakeHandle {
            pid,
            started_at: self.0.started_at,
            release,
            exit_program: self.0.exit_program.clone(),
        }))
    }

    async fn probe(&self) -> Result<ProbeReport> {
        Ok(ProbeReport {
            runner_id: self.0.id.clone(),
            ok: true,
            message: None,
        })
    }

    fn record_rate_limit(&self, kind: RateLimitKind, until: Option<DateTime<Utc>>) {
        if let Ok(mut g) = self.0.cooldown.lock() {
            *g = Some((kind, until));
        }
    }
}

struct FakeHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    release: Option<SlotRelease>,
    exit_program: ExitProgram,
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
        Ok(true)
    }

    async fn request_kill(&mut self, _signal: KillSignal) -> Result<()> {
        Ok(())
    }

    async fn wait(self: Box<Self>) -> Result<AgentExit> {
        Ok(AgentExit {
            exit_status: AgentExitStatus::Code(0),
            final_session_id: None,
            rate_limit: self.exit_program.rate_limit.clone(),
            parsed_output: None,
        })
    }
}

#[allow(clippy::expect_used, clippy::unwrap_used)]
fn fixed_started_at() -> DateTime<Utc> {
    match Utc.with_ymd_and_hms(2026, 5, 13, 12, 0, 0) {
        chrono::offset::LocalResult::Single(ts) => ts,
        _ => panic!("static fixed_started_at must round-trip"),
    }
}

#[allow(clippy::expect_used, clippy::unwrap_used)]
fn rate_limit_until() -> DateTime<Utc> {
    match Utc.with_ymd_and_hms(2026, 5, 13, 17, 0, 0) {
        chrono::offset::LocalResult::Single(ts) => ts,
        _ => panic!("static rate_limit_until must round-trip"),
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

fn sample_context(issue_id: i64) -> AdmissionContext {
    AdmissionContext {
        issue_id,
        worktree: PathBuf::from("/tmp/cupola-fake-worktree"),
        language: "en".to_string(),
        model: Some("claude-sonnet-4-6".to_string()),
        inputs: sample_inputs(),
        feature_name: None,
    }
}

#[tokio::test]
async fn reap_records_cooldown_so_next_acquire_refuses() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(801))?,
            "test setup: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(&db_path, 801)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let until = rate_limit_until();
    let runner = CooldownTrackingFakeRunner::new(
        "claude-code",
        2,
        fixed_started_at(),
        ExitProgram {
            rate_limit: Some(RateLimitHit {
                kind: RateLimitKind::FiveHourWindow,
                until: Some(until),
            }),
        },
    );

    // Sanity: before any reap, the runner has free capacity.
    {
        let probe_slot = runner
            .try_acquire_slot()
            .map_err(|e| anyhow::anyhow!("clean runner must admit before reap, got {e:?}"))?;
        drop(probe_slot);
    }

    let runners: Vec<ConfiguredRunner> = vec![ConfiguredRunner::new(Arc::new(runner.clone()), 100)];
    let mut pool = RunnerPool::new(runners);

    let action = SpawnAction::Process {
        kind: ProcessRunKind::Design,
        causes: vec![],
        session: SessionMode::New,
    };
    let admitted_run_id = match pool
        .admit(&process_repo, sample_context(issue_id), action, State::Idle)
        .await?
    {
        PoolAdmissionOutcome::Admitted(run_id) => run_id,
        PoolAdmissionOutcome::Deferred(reason) => {
            return Err(anyhow::anyhow!(
                "expected Admitted, got Deferred({reason:?})"
            ));
        }
    };

    // Reap path: collect_exited drains the entry, then resolve drives
    // through the rate-limit branch which calls record_rate_limit on
    // the entry's runner before mark_stale persists the row.
    let exited = pool.collect_exited();
    assert_eq!(exited.len(), 1, "one entry must be drained");
    let (run_id, entry) = exited
        .into_iter()
        .next()
        .ok_or_else(|| anyhow::anyhow!("collect_exited reported len=1 but yielded no entry"))?;
    assert_eq!(run_id, admitted_run_id);

    resolve_exited_run(
        &process_repo,
        entry.runner.as_ref(),
        run_id,
        entry.registered_state,
        State::Idle,
        entry.handle,
    )
    .await?;

    // Primary assertion: after the reap, the runner refuses fresh
    // acquires with the exact `until` and `kind` that came back through
    // `AgentExit.rate_limit`. A regression that dropped the
    // `record_rate_limit` call would let this acquire succeed.
    match runner.try_acquire_slot() {
        Err(RunnerUnavailable::RateLimited {
            until: u,
            kind: RateLimitKind::FiveHourWindow,
        }) => {
            assert_eq!(
                u,
                Some(until),
                "cooldown must surface the exact until from AgentExit.rate_limit",
            );
        }
        other => {
            return Err(anyhow::anyhow!(
                "expected RunnerUnavailable::RateLimited, got {other:?}"
            ));
        }
    }

    Ok(())
}
