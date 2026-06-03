//! Integration test for T5.4 — spawn pool admission path.
//!
//! Per `docs/tasks.md` (T5.4): "convert a `SpawnAction::Process` into a
//! live `ProcessRun`." The primary verification is `Integration` with a
//! fake runner and a real DB.
//!
//! T5.1 shipped the `process_runs` schema and the Execute-owned
//! `insert_running` write. T5.2 locked the `AgentRunner` trait surface
//! plus a fake test double. T5.3 layered Drop-based capacity-return on
//! the `Slot` lease. T5.4 wires those three together: given a
//! `SpawnAction::Process` and a runner pool, admit the spawn — call
//! `try_acquire_slot` then `spawn`, and on success INSERT a `Running`
//! `ProcessRun` row whose `kind` and `issue_id` reflect the action.
//!
//! Scope of this slice is intentionally minimal:
//!
//! - The success path is the primary verification: one `Running` row is
//!   inserted, the live `AgentHandle` is returned to the caller, and the
//!   `AgentRequest` carries the skill that maps from the action's
//!   `kind`. The session mode the action requested propagates to the
//!   request unchanged so future `Continue(SessionId)` policy can flow
//!   through without a port change.
//! - The "no runner available" deferral path is also pinned because a
//!   regression that admitted instead of deferring would silently
//!   over-admit when every runner is at capacity.
//!
//! Failure persistence on `SpawnError::Other` (the "INSERT failed
//! ProcessRun" branch in `polling-loop.md`) is deliberately out of
//! scope: that path needs a `mark_failed` write surface that lands with
//! T5.5/T5.6 (Resolve), and folding it in here would couple T5.4 to a
//! repository method whose owner is a later slice.
//!
//! The fake runner inlined here is structurally similar to the one in
//! `tests/agent_runner_port.rs` but is tuned for capacity accounting
//! (the slot-lease release callback decrements an `AtomicUsize`) so this
//! file can also pin the cap-blocks-admission deferral case alongside
//! the primary success-path round trip. Keeping it inline rather than
//! lifting to `tests/common/` matches the convention T5.2/T5.3
//! established: extract only when a third reuse site appears.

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
    ProbeReport, RunnerUnavailable, SkillName, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::spawn_pool::{
    AdmissionContext, AdmissionOutcome, DeferReason, admit_spawn,
};
use cupola::domain::decision::SpawnAction;
use cupola::domain::process_run::{FixingCause, ProcessRunKind, ProcessRunState};
use cupola::domain::session::SessionMode;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

/// Inline fake runner that tracks slot capacity through the lease
/// release callback and records the request handed to `spawn`. The
/// capacity half is what makes the cap-blocks-admission deferral test
/// meaningful; the request-recording half is what lets the third test
/// pin that the AgentRequest the admission code built carries the
/// correct skill / session / inputs.
///
/// Inner state is owned through `Arc<FakeRunnerInner>` so a single
/// shared backing can be observed from the test (for `last_request`
/// inspection) and consumed by `admit_spawn` (which moves the
/// `Arc<dyn AgentRunner>` into its `Vec`). `Clone` on the wrapper hands
/// out a second view of the same backing without splitting the slot
/// counters.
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
            next_pid: AtomicU32::new(7000),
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
        if slot.runner_id() != self.0.id {
            return Err(SpawnError::Other(anyhow::anyhow!(
                "fake runner {} got a slot stamped for {}",
                self.0.id,
                slot.runner_id(),
            )));
        }
        // Hand the lease release to the handle so capacity stays held
        // until the handle is dropped (after `wait()` reaps the spawn,
        // or earlier on shutdown).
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

/// Primary T5.4 verification. A `SpawnAction::Process { Design, [],
/// SessionMode::New }` admitted against a healthy fake runner must:
///
/// 1. acquire a slot and consume it via `spawn`,
/// 2. INSERT one `Running` `ProcessRun` row whose `issue_id` and `kind`
///    mirror the action,
/// 3. return the live `AgentHandle` to the caller (so a future stall
///    detector / Resolve pass can reap it).
///
/// Asserting (3) by calling `wait()` on the handle is what proves the
/// admission code did *not* drop the handle silently — without (3) a
/// regression that returned the run id but lost the handle would still
/// satisfy the DB-row check.
#[tokio::test]
async fn admit_spawn_inserts_running_row_and_returns_live_handle() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(101))?,
            "test setup precondition: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(&db_path, 101)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let runner = FakeRunner::new("claude-code", 1, fixed_started_at());
    let runners: Vec<Arc<dyn AgentRunner>> = vec![Arc::new(runner.clone())];

    let action = SpawnAction::Process {
        kind: ProcessRunKind::Design,
        causes: vec![],
        session: SessionMode::New,
    };

    let outcome = admit_spawn(&process_repo, &runners, sample_context(issue_id), action).await?;
    let admitted = match outcome {
        AdmissionOutcome::Admitted(a) => a,
        AdmissionOutcome::Deferred(reason) => {
            return Err(anyhow::anyhow!(
                "expected Admitted, got Deferred({reason:?})"
            ));
        }
    };
    assert!(
        admitted.run_id > 0,
        "admit_spawn must return the inserted ProcessRun's primary key"
    );

    // (2) DB row has the right shape.
    let running = process_repo.list_running()?;
    assert_eq!(
        running.len(),
        1,
        "exactly one Running row must persist for one admitted action"
    );
    let row = &running[0];
    assert_eq!(row.id, admitted.run_id);
    assert_eq!(row.issue_id, issue_id);
    assert_eq!(row.kind, ProcessRunKind::Design);
    assert_eq!(row.state, ProcessRunState::Running);
    assert!(!row.is_stale);
    assert!(row.causes.is_empty(), "Design action carries no causes");

    // (3) Handle is live and reapable.
    let exit = admitted.handle.wait().await?;
    assert!(matches!(exit.exit_status, AgentExitStatus::Code(0)));

    Ok(())
}

/// When every runner refuses with `AtConcurrencyLimit`, admission must
/// defer rather than insert. A regression that swallowed the refusal
/// and inserted a Running row with no handle would silently over-admit
/// the runner — that's the failure mode this test pins.
#[tokio::test]
async fn admit_spawn_defers_when_every_runner_is_at_concurrency_limit() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(202))?);
    }
    let issue_id = issue_id_for(&db_path, 202)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // cap=1 so a single pre-acquired slot saturates the runner. The
    // returned `Slot` is held for the rest of the test through
    // `_saturating_slot` so its Drop-based capacity return cannot fire
    // before `admit_spawn` runs.
    let runner = FakeRunner::new("claude-code", 1, fixed_started_at());
    let _saturating_slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("pre-saturation acquire failed: {u}"))?;

    let runners: Vec<Arc<dyn AgentRunner>> = vec![Arc::new(runner.clone())];

    let action = SpawnAction::Process {
        kind: ProcessRunKind::Impl,
        causes: vec![],
        session: SessionMode::New,
    };

    let outcome = admit_spawn(&process_repo, &runners, sample_context(issue_id), action).await?;
    match outcome {
        AdmissionOutcome::Deferred(DeferReason::NoRunnerAvailable) => {}
        other => {
            return Err(anyhow::anyhow!(
                "expected Deferred(NoRunnerAvailable), got {other:?}"
            ));
        }
    }

    let running = process_repo.list_running()?;
    assert!(
        running.is_empty(),
        "no ProcessRun row may persist when admission defers; got {} rows",
        running.len()
    );

    Ok(())
}

/// `causes` and the `kind→skill` mapping must reach the runner intact.
/// Pinning these on a `DesignFix` action with non-empty `causes` keeps
/// a regression that hard-coded `SkillName::Design` or dropped the
/// `causes` payload from passing the simpler success-path test above.
/// Likewise, asserting `language` / `model` / `inputs` propagated from
/// the AdmissionContext catches a regression that replaced the context
/// with a hard-coded request.
#[tokio::test]
async fn admit_spawn_propagates_causes_and_skill_for_design_fix() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(303))?);
    }
    let issue_id = issue_id_for(&db_path, 303)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let runner = FakeRunner::new("claude-code", 1, fixed_started_at());
    let runners: Vec<Arc<dyn AgentRunner>> = vec![Arc::new(runner.clone())];

    let causes = vec![FixingCause::ReviewComments, FixingCause::CiFailure];
    let action = SpawnAction::Process {
        kind: ProcessRunKind::DesignFix,
        causes: causes.clone(),
        session: SessionMode::New,
    };

    let outcome = admit_spawn(&process_repo, &runners, sample_context(issue_id), action).await?;
    let admitted = match outcome {
        AdmissionOutcome::Admitted(a) => a,
        AdmissionOutcome::Deferred(reason) => {
            return Err(anyhow::anyhow!(
                "expected Admitted, got Deferred({reason:?})"
            ));
        }
    };

    let running = process_repo.list_running()?;
    let row = running
        .iter()
        .find(|r| r.id == admitted.run_id)
        .ok_or_else(|| anyhow::anyhow!("admitted row not found in list_running"))?;
    assert_eq!(row.kind, ProcessRunKind::DesignFix);
    assert_eq!(row.causes, causes);

    let recorded = runner
        .last_request()?
        .ok_or_else(|| anyhow::anyhow!("fake runner never recorded a request"))?;
    assert_eq!(recorded.skill, SkillName::DesignFix);
    assert!(matches!(recorded.session, SessionMode::New));
    assert_eq!(recorded.language, "en");
    assert_eq!(recorded.model.as_deref(), Some("claude-sonnet-4-6"));
    assert_eq!(recorded.inputs.files, sample_inputs().files);

    drop(admitted);
    Ok(())
}
