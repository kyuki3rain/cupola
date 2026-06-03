//! Integration test for issue #174 — `RunnerPool` admits by `priority`
//! descending, with declaration order as the stable tie-break.
//!
//! Verifies R-PL.7 / R-AR.13: the spawn pool walks runners in priority
//! order (higher value = higher priority) and admits to the first one
//! whose `try_acquire_slot()` succeeds. The runner trait itself stays
//! priority-agnostic; sorting is `RunnerPool::new`'s responsibility.
//!
//! Failure modes this file pins:
//!
//! - A regression that walked runners in `RunnerPool::new`'s slice
//!   order would admit to the *lower*-priority runner when the caller
//!   declares them out of priority order. The first test catches that
//!   by passing runners in `[priority=100, priority=200]` and
//!   asserting the priority=200 runner ran the spawn.
//! - A regression to an unstable sort would shuffle same-priority
//!   runners on each construction. The second test pins the stable
//!   tie-break: two runners at `priority=150` admit in declaration
//!   order.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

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

/// Shared spawn-log across runners so the test can assert *which*
/// runner's `spawn()` fired without poking at each runner's state.
type SpawnLog = Arc<Mutex<Vec<String>>>;

/// Fake runner that always grants a slot, instantly exits, and records
/// its `id` into a shared log on every `spawn()` call.
struct LoggingRunner {
    id: String,
    started_at: DateTime<Utc>,
    next_pid: AtomicU32,
    spawn_log: SpawnLog,
}

impl LoggingRunner {
    fn new(id: &str, spawn_log: SpawnLog) -> Self {
        Self {
            id: id.to_string(),
            started_at: fixed_started_at(),
            next_pid: AtomicU32::new(9000),
            spawn_log,
        }
    }
}

#[async_trait]
impl AgentRunner for LoggingRunner {
    fn id(&self) -> &str {
        &self.id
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
        let mut guard = self
            .spawn_log
            .lock()
            .map_err(|_| SpawnError::Other(anyhow::anyhow!("spawn_log mutex poisoned")))?;
        guard.push(self.id.clone());
        drop(guard);
        let pid = self.next_pid.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(LoggingHandle {
            pid,
            started_at: self.started_at,
            release,
        }))
    }

    async fn probe(&self) -> Result<ProbeReport> {
        Ok(ProbeReport {
            runner_id: self.id.clone(),
            ok: true,
            message: None,
        })
    }
}

struct LoggingHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    release: Option<SlotRelease>,
}

impl Drop for LoggingHandle {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            release();
        }
    }
}

#[async_trait]
impl AgentHandle for LoggingHandle {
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
            rate_limit: None,
            parsed_output: None,
        })
    }
}

fn fixed_started_at() -> DateTime<Utc> {
    match Utc.with_ymd_and_hms(2026, 5, 14, 0, 0, 0) {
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

/// R-PL.7 / R-AR.13: when a higher-priority runner is declared *after*
/// a lower-priority one in `cupola.toml`, the pool must still admit to
/// the higher-priority one first. Passing `[A=100, B=200]` is the
/// regression-catching shape — slice-order admission would pick A and
/// silently violate the priority contract.
#[tokio::test]
async fn admits_higher_priority_runner_first() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(801))?,
            "test setup: seed an Idle issue row",
        );
    }
    let issue_id = issue_id_for(&db_path, 801)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let spawn_log: SpawnLog = Arc::new(Mutex::new(Vec::new()));
    // Declaration order is [low-priority, high-priority]. The pool
    // must reorder so admission walks the high-priority one first.
    let configured = vec![
        ConfiguredRunner::new(
            Arc::new(LoggingRunner::new("low", Arc::clone(&spawn_log))) as Arc<dyn AgentRunner>,
            100,
        ),
        ConfiguredRunner::new(
            Arc::new(LoggingRunner::new("high", Arc::clone(&spawn_log))) as Arc<dyn AgentRunner>,
            200,
        ),
    ];
    let mut pool = RunnerPool::new(configured);

    let action = SpawnAction::Process {
        kind: ProcessRunKind::Design,
        causes: vec![],
        session: SessionMode::New,
    };
    let outcome = pool
        .admit(&process_repo, sample_context(issue_id), action, State::Idle)
        .await?;
    assert!(
        matches!(outcome, PoolAdmissionOutcome::Admitted(_)),
        "two healthy runners must admit; got {outcome:?}",
    );

    let log = spawn_log
        .lock()
        .map_err(|_| anyhow::anyhow!("spawn_log mutex poisoned"))?
        .clone();
    assert_eq!(
        log,
        vec!["high".to_string()],
        "admission must reach the higher-priority runner (priority=200) first, \
         not the slice-order leader (priority=100)",
    );

    Ok(())
}

/// Stable tie-break: when two runners share the same `priority`, the
/// pool keeps the caller's declaration order. Without `sort_by_key`
/// being stable, repeated `RunnerPool::new` constructions over the same
/// pair could admit to either runner — a regression to an unstable
/// sort would surface as flaky admission order in production.
#[tokio::test]
async fn same_priority_keeps_declaration_order() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(802))?);
    }
    let issue_id = issue_id_for(&db_path, 802)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let spawn_log: SpawnLog = Arc::new(Mutex::new(Vec::new()));
    // Same priority — declaration order is the tie-break.
    let configured = vec![
        ConfiguredRunner::new(
            Arc::new(LoggingRunner::new("first", Arc::clone(&spawn_log))) as Arc<dyn AgentRunner>,
            150,
        ),
        ConfiguredRunner::new(
            Arc::new(LoggingRunner::new("second", Arc::clone(&spawn_log))) as Arc<dyn AgentRunner>,
            150,
        ),
    ];
    let mut pool = RunnerPool::new(configured);

    let action = SpawnAction::Process {
        kind: ProcessRunKind::Impl,
        causes: vec![],
        session: SessionMode::New,
    };
    let outcome = pool
        .admit(&process_repo, sample_context(issue_id), action, State::Idle)
        .await?;
    assert!(matches!(outcome, PoolAdmissionOutcome::Admitted(_)));

    let log = spawn_log
        .lock()
        .map_err(|_| anyhow::anyhow!("spawn_log mutex poisoned"))?
        .clone();
    assert_eq!(
        log,
        vec!["first".to_string()],
        "same-priority runners must preserve declaration order (stable sort)",
    );

    Ok(())
}
