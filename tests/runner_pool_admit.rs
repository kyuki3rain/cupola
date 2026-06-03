//! Integration test for issue #122 — `RunnerPool::admit` /
//! `collect_exited` round trip.
//!
//! Verifies the smallest end-to-end slice that proves the pool struct
//! tracks live `AgentHandle`s in `entries` and drains them when their
//! underlying process exits:
//!
//! 1. `RunnerPool::admit` consumes a `SpawnAction::Process`, records a
//!    `Running` `ProcessRun` row through the real
//!    [`SqliteProcessRunRepository`], and inserts a [`SpawnEntry`]
//!    keyed on the new run id (verified through `pool.len()`).
//! 2. `RunnerPool::collect_exited` returns the `(run_id, SpawnEntry)`
//!    pair when the underlying handle reports exited, and removes the
//!    entry from the pool's interior map.
//! 3. The reaped `SpawnEntry` carries the `registered_state` and
//!    `issue_id` Resolve needs — without those, the cycle wiring's
//!    stale-guard input would have to be reconstructed from the row.
//!
//! Failure-mode pinned by this file: a regression that returned the
//! `run_id` from `admit` but failed to retain the live handle in
//! `entries` would silently leak the spawn — `collect_exited` would
//! return an empty vector and Resolve would never reap the row. The
//! `pool.len()` assertion before drain catches that explicitly.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};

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
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::spawn_pool::{
    AdmissionContext, ConfiguredRunner, PoolAdmissionOutcome, RunnerPool,
};
use cupola::domain::decision::SpawnAction;
use cupola::domain::process_run::{ProcessRunKind, ProcessRunState};
use cupola::domain::session::SessionMode;
use cupola::domain::state::State;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

/// Inline fake runner — instantly-exiting handles. Capacity tracking
/// is unnecessary here because the test does not pin the cap-blocks-
/// admission path (that is already covered by `tests/spawn_admission.rs`).
struct FakeRunnerInner {
    id: String,
    started_at: DateTime<Utc>,
    next_pid: AtomicU32,
    try_wait_errs: AtomicBool,
}

#[derive(Clone)]
struct FakeRunner(Arc<FakeRunnerInner>);

impl FakeRunner {
    fn new(id: &str, started_at: DateTime<Utc>) -> Self {
        Self(Arc::new(FakeRunnerInner {
            id: id.to_string(),
            started_at,
            next_pid: AtomicU32::new(8000),
            try_wait_errs: AtomicBool::new(false),
        }))
    }

    /// All handles spawned after this call return `Err` from
    /// `try_wait()` — used to pin the
    /// "permanently-broken probe stays in the pool" branch of
    /// `RunnerPool::collect_exited`.
    fn make_handles_err_on_try_wait(&self) {
        self.0.try_wait_errs.store(true, Ordering::SeqCst);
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
        Ok(Box::new(FakeHandle {
            pid,
            started_at: self.0.started_at,
            release,
            try_wait_calls: AtomicUsize::new(0),
            try_wait_errs: self.0.try_wait_errs.load(Ordering::SeqCst),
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
    try_wait_calls: AtomicUsize,
    try_wait_errs: bool,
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
        if self.try_wait_errs {
            return Err(anyhow::anyhow!("simulated try_wait probe failure"));
        }
        // Instantly exited fake — `collect_exited` drains immediately.
        Ok(true)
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

/// Primary verification: `admit` records the entry under the new
/// `run_id`, and a subsequent `collect_exited` returns the entry while
/// emptying the pool. The presence of `pool.len() == 1` between the
/// two calls is what proves the pool's `entries` map is the
/// authoritative live-handle store — the Resolve-phase wiring depends
/// on this.
#[tokio::test]
async fn admit_records_entry_and_collect_exited_drains_it() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(701))?,
            "test setup: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(&db_path, 701)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let runner = FakeRunner::new("claude-code", fixed_started_at());
    let runners: Vec<ConfiguredRunner> = vec![ConfiguredRunner::new(Arc::new(runner), 100)];
    let mut pool = RunnerPool::new(runners);

    let action = SpawnAction::Process {
        kind: ProcessRunKind::Design,
        causes: vec![],
        session: SessionMode::New,
    };

    assert_eq!(pool.len(), 0, "fresh pool must start empty");

    let outcome = pool
        .admit(&process_repo, sample_context(issue_id), action, State::Idle)
        .await?;
    let admitted_run_id = match outcome {
        PoolAdmissionOutcome::Admitted(run_id) => run_id,
        PoolAdmissionOutcome::Deferred(reason) => {
            return Err(anyhow::anyhow!(
                "expected Admitted, got Deferred({reason:?})"
            ));
        }
    };

    assert_eq!(
        pool.len(),
        1,
        "after admit, pool must hold exactly one entry keyed on the new run_id",
    );

    let running = process_repo.list_running()?;
    assert_eq!(
        running.len(),
        1,
        "exactly one Running ProcessRun row must persist after admit",
    );
    assert_eq!(running[0].id, admitted_run_id);
    assert_eq!(running[0].state, ProcessRunState::Running);

    // `collect_exited` drains the entry whose handle reports exited.
    let exited = pool.collect_exited();
    assert_eq!(exited.len(), 1, "one entry must be drained");
    let (drained_run_id, entry) = exited
        .into_iter()
        .next()
        .ok_or_else(|| anyhow::anyhow!("collect_exited reported len=1 but yielded no entry"))?;
    assert_eq!(drained_run_id, admitted_run_id);
    assert_eq!(
        entry.issue_id, issue_id,
        "drained SpawnEntry must carry the FK Resolve uses for the stale-guard state lookup",
    );
    assert_eq!(
        entry.registered_state,
        State::Idle,
        "drained SpawnEntry must carry the state captured at admission",
    );

    assert_eq!(
        pool.len(),
        0,
        "collect_exited must remove drained entries from the pool",
    );

    // Resolve calls `wait()` on the drained handle in production; the
    // assert below proves the handle is still live (not dropped /
    // double-reaped) right after collect_exited — a regression where
    // the pool consumed `wait()` itself before returning the entry
    // would surface here.
    let exit = entry.handle.wait().await?;
    assert!(matches!(exit.exit_status, AgentExitStatus::Code(0)));

    Ok(())
}

/// Deferred admission must not insert into `entries`. Without this
/// pin, a regression that grew the pool on every defer would silently
/// inflate `pool.len()` past the configured runner cap.
#[tokio::test]
async fn admit_does_not_record_entry_when_deferred() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(702))?);
    }
    let issue_id = issue_id_for(&db_path, 702)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // Always-refusing runner.
    struct AlwaysFullRunner;
    #[async_trait]
    impl AgentRunner for AlwaysFullRunner {
        fn id(&self) -> &str {
            "always-full"
        }

        fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
            Err(RunnerUnavailable::AtConcurrencyLimit)
        }

        async fn spawn(
            &self,
            _slot: Slot,
            _req: AgentRequest,
        ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
            unreachable!("spawn must not be reached when try_acquire_slot refuses");
        }

        async fn probe(&self) -> Result<ProbeReport> {
            Ok(ProbeReport {
                runner_id: "always-full".into(),
                ok: true,
                message: None,
            })
        }
    }

    let mut pool = RunnerPool::new(vec![ConfiguredRunner::new(Arc::new(AlwaysFullRunner), 100)]);
    let action = SpawnAction::Process {
        kind: ProcessRunKind::Impl,
        causes: vec![],
        session: SessionMode::New,
    };

    let outcome = pool
        .admit(&process_repo, sample_context(issue_id), action, State::Idle)
        .await?;
    assert!(
        matches!(outcome, PoolAdmissionOutcome::Deferred(_)),
        "every-runner-refused must surface as Deferred",
    );

    assert_eq!(
        pool.len(),
        0,
        "deferred admission must not record any entry",
    );

    // Mute the unused-fields warning a `Mutex` import would force.
    let _ = Mutex::new(());
    Ok(())
}

/// Pins the conservative `try_wait` error policy in
/// `RunnerPool::collect_exited`: when a handle's probe returns `Err`,
/// the entry must remain in the pool. Draining a possibly-still-live
/// handle would hand it to Resolve, whose `wait()` could then block
/// the cycle indefinitely. The eventual cleanup path is the shutdown
/// SIGTERM → SIGKILL → drain sequence, not a single broken
/// `try_wait` call.
#[tokio::test]
async fn collect_exited_keeps_entry_when_try_wait_errors() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(703))?);
    }
    let issue_id = issue_id_for(&db_path, 703)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let runner = FakeRunner::new("claude-code", fixed_started_at());
    runner.make_handles_err_on_try_wait();
    let runners: Vec<ConfiguredRunner> = vec![ConfiguredRunner::new(Arc::new(runner), 100)];
    let mut pool = RunnerPool::new(runners);

    let action = SpawnAction::Process {
        kind: ProcessRunKind::Design,
        causes: vec![],
        session: SessionMode::New,
    };

    let outcome = pool
        .admit(&process_repo, sample_context(issue_id), action, State::Idle)
        .await?;
    assert!(matches!(outcome, PoolAdmissionOutcome::Admitted(_)));
    assert_eq!(pool.len(), 1);

    let exited = pool.collect_exited();
    assert!(
        exited.is_empty(),
        "try_wait Err must NOT drain the entry — Resolve.wait() could hang on a live child",
    );
    assert_eq!(
        pool.len(),
        1,
        "entry with broken try_wait probe must stay in the pool until shutdown reaps it",
    );

    Ok(())
}
