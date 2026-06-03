//! Integration test for issue #122 — `RunnerPool::shutdown` SIGTERM →
//! wait → SIGKILL → drain sequence.
//!
//! Verifies the graceful-shutdown contract from
//! `docs/architecture/polling-loop.md` "Graceful shutdown":
//!
//! 1. Every still-live entry receives `KillSignal::Terminate`.
//! 2. The pool waits up to the configured grace window for processes
//!    to exit. Honourable exits (handles whose `try_wait` returns
//!    true after Terminate) are observed and the SIGKILL escalation
//!    is skipped for them.
//! 3. Any handle still alive after the grace window is sent
//!    `KillSignal::Kill`.
//! 4. The pool returns every drained entry sorted by `run_id` so the
//!    caller's final Resolve pass is deterministic.
//!
//! The fake handle is configurable: an "honourable" handle flips to
//! exited after `request_kill(Terminate)` is observed once; a
//! "stubborn" handle stays running through Terminate and is forced
//! exited only by `request_kill(Kill)`. Pinning both halves in the
//! same test body proves the SIGKILL escalation is gated on the
//! per-entry try_wait observation and not blanket-applied.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, Instant};

use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, Utc};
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

type KillLog = Arc<Mutex<Vec<(u32, KillSignal)>>>;

/// Configuration knob the runner reads when constructing each handle.
/// `Honourable` exits on the first `Terminate`; `Stubborn` keeps
/// running until `Kill` is delivered.
#[derive(Clone, Copy)]
enum HandleBehaviour {
    Honourable,
    Stubborn,
}

struct FakeRunnerInner {
    id: String,
    next_pid: AtomicU32,
    behaviour: Mutex<HandleBehaviour>,
    kill_log: KillLog,
}

#[derive(Clone)]
struct FakeRunner(Arc<FakeRunnerInner>);

impl FakeRunner {
    fn new(id: &str, kill_log: KillLog) -> Self {
        Self(Arc::new(FakeRunnerInner {
            id: id.to_string(),
            next_pid: AtomicU32::new(10000),
            behaviour: Mutex::new(HandleBehaviour::Honourable),
            kill_log,
        }))
    }

    fn set_next_behaviour(&self, b: HandleBehaviour) {
        // Test-only setter: a poisoned mutex would mean a panic
        // happened in another test thread, so surface it loudly here
        // too rather than silently swallowing.
        let Ok(mut guard) = self.0.behaviour.lock() else {
            panic!("behaviour mutex poisoned");
        };
        *guard = b;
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
        let behaviour = *self
            .0
            .behaviour
            .lock()
            .map_err(|_| SpawnError::Other(anyhow::anyhow!("behaviour mutex poisoned")))?;
        Ok(Box::new(FakeHandle {
            pid,
            started_at: Utc::now(),
            release,
            kill_log: Arc::clone(&self.0.kill_log),
            behaviour,
            terminated: AtomicBool::new(false),
            killed: AtomicBool::new(false),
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
    behaviour: HandleBehaviour,
    terminated: AtomicBool,
    killed: AtomicBool,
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
        // Exit semantics depend on prior kill calls and behaviour:
        // - Honourable: exits once `Terminate` has been delivered.
        // - Stubborn: only exits once `Kill` has been delivered.
        let exited = match self.behaviour {
            HandleBehaviour::Honourable => self.terminated.load(Ordering::SeqCst),
            HandleBehaviour::Stubborn => self.killed.load(Ordering::SeqCst),
        };
        Ok(exited)
    }

    async fn request_kill(&mut self, signal: KillSignal) -> Result<()> {
        self.kill_log
            .lock()
            .map_err(|_| anyhow::anyhow!("kill_log mutex poisoned"))?
            .push((self.pid, signal));
        match signal {
            KillSignal::Terminate => self.terminated.store(true, Ordering::SeqCst),
            KillSignal::Kill => self.killed.store(true, Ordering::SeqCst),
        }
        Ok(())
    }

    async fn wait(self: Box<Self>) -> Result<AgentExit> {
        Ok(AgentExit {
            // Killed handles surface a non-zero exit; honourable
            // SIGTERM-honoured exits surface code=0. The shutdown test
            // does not assert on exit_status, but a future
            // resolve-after-shutdown test would key off this.
            exit_status: if self.killed.load(Ordering::SeqCst) {
                AgentExitStatus::Signal(9)
            } else {
                AgentExitStatus::Code(0)
            },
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

/// Mixed shutdown: one honourable handle (exits on SIGTERM) plus one
/// stubborn handle (only exits on SIGKILL). After `shutdown(timeout)`:
///
/// - Both handles received SIGTERM exactly once.
/// - Only the stubborn handle received SIGKILL.
/// - Both entries are returned drained, sorted ascending by run_id.
/// - The pool is empty afterwards.
#[tokio::test]
async fn shutdown_sigterms_all_then_sigkills_only_stragglers() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(901))?);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(902))?);
    }
    let issue_a = issue_id_for(&db_path, 901)?;
    let issue_b = issue_id_for(&db_path, 902)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let kill_log: KillLog = Arc::new(Mutex::new(Vec::new()));
    let runner = FakeRunner::new("claude-code", Arc::clone(&kill_log));
    let mut pool = RunnerPool::new(vec![ConfiguredRunner::new(Arc::new(runner.clone()), 100)]);

    runner.set_next_behaviour(HandleBehaviour::Honourable);
    let honourable_run_id = match pool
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
        PoolAdmissionOutcome::Deferred(r) => {
            return Err(anyhow::anyhow!("honourable admit deferred: {r:?}"));
        }
    };

    runner.set_next_behaviour(HandleBehaviour::Stubborn);
    let stubborn_run_id = match pool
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
        PoolAdmissionOutcome::Deferred(r) => {
            return Err(anyhow::anyhow!("stubborn admit deferred: {r:?}"));
        }
    };

    assert_eq!(pool.len(), 2);

    // 500 ms grace — long enough for the honourable handle's
    // try_wait observation to land between the SIGTERM pass and the
    // SIGKILL escalation, short enough to keep the test snappy.
    let started = Instant::now();
    let drained = pool.shutdown(Duration::from_millis(500)).await;
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(2),
        "shutdown took {elapsed:?}; should complete near the grace window",
    );

    assert_eq!(drained.len(), 2, "shutdown must drain every tracked entry",);
    assert_eq!(
        drained[0].0,
        honourable_run_id.min(stubborn_run_id),
        "drained entries must be sorted by run_id ascending",
    );
    assert_eq!(drained[1].0, honourable_run_id.max(stubborn_run_id));

    assert_eq!(pool.len(), 0, "pool must be empty after shutdown");

    let recorded = kill_log
        .lock()
        .map_err(|_| anyhow::anyhow!("kill_log mutex poisoned"))?
        .clone();

    // Each handle must have received exactly one Terminate.
    let terminate_count = recorded
        .iter()
        .filter(|(_, sig)| matches!(sig, KillSignal::Terminate))
        .count();
    assert_eq!(
        terminate_count, 2,
        "every entry must receive exactly one Terminate; got {recorded:?}",
    );

    // Only the stubborn handle should receive Kill. Identifying it
    // by PID: PIDs are minted sequentially starting at 10000, so the
    // honourable handle is 10000 and the stubborn one is 10001.
    let kill_targets: Vec<u32> = recorded
        .iter()
        .filter_map(|(pid, sig)| matches!(sig, KillSignal::Kill).then_some(*pid))
        .collect();
    assert_eq!(
        kill_targets,
        vec![10001u32],
        "Kill must reach exactly the stubborn handle (pid 10001), got {kill_targets:?}",
    );

    Ok(())
}

/// Empty-pool shutdown is a no-op that returns an empty Vec without
/// blocking on the timeout. A regression that always slept the full
/// grace window even when there is nothing to shut down would slow
/// daemon exit perceptibly under normal operation.
#[tokio::test]
async fn shutdown_on_empty_pool_returns_immediately() -> TestResult {
    let mut pool = RunnerPool::new(vec![]);
    let started = Instant::now();
    let drained = pool.shutdown(Duration::from_secs(60)).await;
    let elapsed = started.elapsed();
    assert!(drained.is_empty());
    assert!(
        elapsed < Duration::from_secs(1),
        "empty-pool shutdown must short-circuit; took {elapsed:?}",
    );
    Ok(())
}
