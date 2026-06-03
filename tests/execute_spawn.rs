//! Acceptance test for issue #125: `decision.spawn` must reach
//! `RunnerPool::admit` through the new `execute::execute_spawn`
//! dispatcher and produce a `Running` `ProcessRun` row whose `kind`
//! and `causes` mirror the action.
//!
//! Per the issue body's primary acceptance criterion:
//! > `decision.spawn` が `pool.admit` を呼ぶことを確認。
//!
//! The fake runner inlined here is structurally close to the one in
//! `tests/spawn_admission.rs` — both pin the success path of the
//! admit pipeline. The new bit this test pins is the
//! `execute_spawn(...)` -> `pool.admit(...)` plumbing on top of the
//! pool, including the `registered_state` capture used by Resolve's
//! stale guard.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, TimeZone, Utc};
use tempfile::TempDir;
use tokio::sync::Mutex as AsyncMutex;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::execute::execute_spawn;
use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal,
    ProbeReport, RunnerUnavailable, SkillName, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::spawn_pool::{
    AdmissionContext, ConfiguredRunner, PoolAdmissionOutcome, RunnerPool,
};
use cupola::domain::decision::SpawnAction;
use cupola::domain::process_run::{FixingCause, ProcessRunKind, ProcessRunState};
use cupola::domain::session::SessionMode;
use cupola::domain::state::State;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

struct FakeRunnerInner {
    id: String,
    cap: usize,
    active: AtomicUsize,
    started_at: DateTime<Utc>,
    next_pid: AtomicU32,
    last_request: Mutex<Option<AgentRequest>>,
}

#[derive(Clone)]
struct FakeRunner(Arc<FakeRunnerInner>);

impl FakeRunner {
    fn new(id: &str, cap: usize, started_at: DateTime<Utc>) -> Self {
        Self(Arc::new(FakeRunnerInner {
            id: id.to_string(),
            cap,
            active: AtomicUsize::new(0),
            started_at,
            next_pid: AtomicU32::new(8000),
            last_request: Mutex::new(None),
        }))
    }

    fn last_request(&self) -> Result<Option<AgentRequest>> {
        Ok(self
            .0
            .last_request
            .lock()
            .map_err(|_| anyhow::anyhow!("fake last_request mutex poisoned"))?
            .clone())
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
        req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
        let release = slot.take_release();
        {
            let mut guard = self.0.last_request.lock().map_err(|_| {
                SpawnError::Other(anyhow::anyhow!("fake last_request mutex poisoned"))
            })?;
            *guard = Some(req);
        }
        let pid = self.0.next_pid.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(FakeHandle {
            pid,
            started_at: self.0.started_at,
            release,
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
    match Utc.with_ymd_and_hms(2026, 5, 11, 0, 0, 0) {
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
    let conn = rusqlite::Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        rusqlite::params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

fn sample_inputs() -> InputBundle {
    let mut files = BTreeMap::new();
    files.insert(PathBuf::from("review_threads.json"), b"[]".to_vec());
    InputBundle { files }
}

fn sample_context(issue_id: i64) -> AdmissionContext {
    AdmissionContext {
        issue_id,
        worktree: PathBuf::from("/tmp/cupola-execute-spawn-test"),
        language: "en".to_string(),
        model: Some("claude-sonnet-4-6".to_string()),
        inputs: sample_inputs(),
        // Issue #266: the admission context carries the feature name so
        // it reaches the runner via `AgentRequest.feature_name`.
        feature_name: Some("issue-266".to_string()),
    }
}

/// Primary acceptance: `execute_spawn` admits one `SpawnAction::Process`
/// against a healthy fake runner, the runner observes the request the
/// admission code built, and the DB ends with one `Running`
/// `ProcessRun` row carrying the same `kind` and `causes` the action
/// emitted. The pool's `len()` jumps from 0 to 1, mirroring the live
/// entry the `RunnerPool` tracks per admission.
#[tokio::test]
async fn execute_spawn_admits_design_fix_through_pool() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(125))?,
            "test setup: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(&db_path, 125)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let runner = FakeRunner::new("claude-code", 1, fixed_started_at());
    let runners: Vec<ConfiguredRunner> = vec![ConfiguredRunner::new(Arc::new(runner.clone()), 100)];
    let pool = AsyncMutex::new(RunnerPool::new(runners));
    assert_eq!(pool.lock().await.len(), 0, "pool starts empty");

    let causes = vec![FixingCause::ReviewComments];
    let action = SpawnAction::Process {
        kind: ProcessRunKind::DesignFix,
        causes: causes.clone(),
        session: SessionMode::New,
    };

    let outcome = execute_spawn(
        &pool,
        &process_repo,
        sample_context(issue_id),
        action,
        State::DesignReviewWaiting,
    )
    .await?;

    let admitted_run_id = match outcome {
        PoolAdmissionOutcome::Admitted(run_id) => run_id,
        PoolAdmissionOutcome::Deferred(reason) => {
            return Err(anyhow::anyhow!(
                "expected Admitted, got Deferred({reason:?})"
            ));
        }
    };

    // Pool side: one live entry tracked under the returned run_id.
    assert_eq!(
        pool.lock().await.len(),
        1,
        "pool must track the live entry after a successful admission",
    );

    // DB side: one Running ProcessRun row whose kind / causes mirror
    // the action.
    let running = process_repo.list_running()?;
    assert_eq!(running.len(), 1);
    let row = &running[0];
    assert_eq!(row.id, admitted_run_id);
    assert_eq!(row.issue_id, issue_id);
    assert_eq!(row.kind, ProcessRunKind::DesignFix);
    assert_eq!(row.state, ProcessRunState::Running);
    assert_eq!(row.causes, causes);

    // Runner side: the request the admission built carries the right
    // skill (kind→skill mapping) and inputs.
    let recorded = runner
        .last_request()?
        .ok_or_else(|| anyhow::anyhow!("fake runner never recorded a request"))?;
    assert_eq!(recorded.skill, SkillName::DesignFix);
    assert!(matches!(recorded.session, SessionMode::New));
    assert_eq!(recorded.inputs.files.len(), 1);
    // Issue #266: the feature name set on the AdmissionContext must reach
    // the runner so spec skills can pass it as their `$1` argument.
    assert_eq!(recorded.feature_name.as_deref(), Some("issue-266"));

    Ok(())
}

/// When every runner is at capacity, `execute_spawn` returns
/// `Deferred(NoRunnerAvailable)` and does NOT insert a row. Pinning
/// the deferred path here keeps the slot-block contract intact: a
/// regression that admitted into an over-capacity pool would silently
/// over-spawn the runner.
#[tokio::test]
async fn execute_spawn_defers_when_pool_at_capacity() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(126))?);
    }
    let issue_id = issue_id_for(&db_path, 126)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let runner = FakeRunner::new("claude-code", 1, fixed_started_at());
    // Pre-saturate the runner so the pool's only runner refuses with
    // `AtConcurrencyLimit` for the entire test.
    let _saturating = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("pre-saturation acquire failed: {u}"))?;
    let runners: Vec<ConfiguredRunner> = vec![ConfiguredRunner::new(Arc::new(runner.clone()), 100)];
    let pool = AsyncMutex::new(RunnerPool::new(runners));

    let action = SpawnAction::Process {
        kind: ProcessRunKind::Design,
        causes: vec![],
        session: SessionMode::New,
    };

    let outcome = execute_spawn(
        &pool,
        &process_repo,
        sample_context(issue_id),
        action,
        State::DesignRunning,
    )
    .await?;

    assert!(matches!(outcome, PoolAdmissionOutcome::Deferred(_)));
    assert_eq!(
        pool.lock().await.len(),
        0,
        "deferred admission must NOT track an entry",
    );
    assert!(
        process_repo.list_running()?.is_empty(),
        "deferred admission must NOT insert a ProcessRun row",
    );
    Ok(())
}
