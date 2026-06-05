//! Integration test for issue #157 — full-cycle path-3 contract.
//!
//! Cycle N: a pre-admitted entry's `wait()` surfaces
//! `AgentExit.rate_limit = Some(...)`. The pool reap inside Phase 1
//! Resolve calls `AgentRunner::record_rate_limit` on the entry's
//! runner, persisting the cooldown.
//!
//! Cycle N+1: the same Idle issue is still ready-labelled, so Decide
//! emits `SpawnAction::Process(Design)` again. Execute calls
//! `RunnerPool::admit`, but `try_acquire_slot` now refuses with
//! `RunnerUnavailable::RateLimited`, so admit drains through to
//! `PoolAdmissionOutcome::Deferred(NoRunnerAvailable)` without
//! inserting a new `process_runs` row.
//!
//! A regression that dropped `record_rate_limit` from Resolve's
//! rate-limit branch would let cycle N+1's admission succeed and
//! immediately hit the same 429.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, SqliteTrustedReviewSnapshotRepository,
    bootstrap,
};
use cupola::application::config::{AgentConfig, Config, LogConfig, RunnerConfig, TrackerConfig};
use cupola::application::cycle::{CycleDeps, cycle};
use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal,
    ProbeReport, RateLimitHit, RateLimitKind, RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::port::tracker::Tracker;
use cupola::application::spawn_pool::{
    AdmissionContext, ConfiguredRunner, PoolAdmissionOutcome, RunnerPool,
};
use cupola::domain::decision::SpawnAction;
use cupola::domain::process_run::{ProcessRunKind, ProcessRunState};
use cupola::domain::session::SessionMode;
use cupola::domain::state::State;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome,
};

type TestResult = Result<()>;

const ISSUE_NUMBER: u64 = 9157;

struct ReadyTracker;

#[async_trait]
impl Tracker for ReadyTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(vec![OpenIssueRecord {
            issue_number: ISSUE_NUMBER,
            title: "rate-limited issue".to_string(),
            body: String::new(),
            labels: vec![READY_LABEL.to_string(), "weight:medium".to_string()],
            weight: Some(TaskWeight::Medium),
            has_ready_label: true,
        }])
    }

    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        Ok(TrustOutcome::Untrusted)
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        unreachable!("create_or_find_pr must not fire this cycle");
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        // Decide may emit RemoveLabel as part of the admit flow. Accept
        // the call without asserting on it — the rate-limit cooldown
        // behaviour is the assertion under test, not label management.
        Ok(())
    }
}

struct PanickingGitWorktree;

impl GitWorktree for PanickingGitWorktree {
    fn fetch(&self) -> Result<()> {
        unreachable!("fetch must not fire this test");
    }
    fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("merge must not fire this test");
    }
    fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
        unreachable!("create_worktree must not fire this test");
    }
    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("create_branch must not fire this test");
    }
    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("checkout_branch must not fire this test");
    }
    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
        unreachable!("commit_all_if_dirty must not fire this test");
    }
    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("push must not fire this test");
    }
    fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
        unreachable!("cleanup_worktree must not fire this test");
    }
    fn delete_local_branch(&self, _branch: &str) -> Result<()> {
        unreachable!("delete_local_branch must not fire this test");
    }
    fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
        unreachable!("delete_remote_branch must not fire this test");
    }
}

struct FakeRunnerInner {
    id: String,
    cap: usize,
    active: AtomicUsize,
    next_pid: AtomicU32,
    cooldown: Mutex<Option<(RateLimitKind, Option<DateTime<Utc>>)>>,
    rate_limit_until: DateTime<Utc>,
}

#[derive(Clone)]
struct RateLimitedRunner(Arc<FakeRunnerInner>);

impl RateLimitedRunner {
    fn new(id: &str, cap: usize, rate_limit_until: DateTime<Utc>) -> Self {
        Self(Arc::new(FakeRunnerInner {
            id: id.to_string(),
            cap,
            active: AtomicUsize::new(0),
            next_pid: AtomicU32::new(14000),
            cooldown: Mutex::new(None),
            rate_limit_until,
        }))
    }
}

#[async_trait]
impl AgentRunner for RateLimitedRunner {
    fn id(&self) -> &str {
        &self.0.id
    }

    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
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
        Ok(Box::new(RateLimitedHandle {
            pid,
            started_at: Utc::now(),
            release,
            rate_limit_until: self.0.rate_limit_until,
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

struct RateLimitedHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    release: Option<SlotRelease>,
    rate_limit_until: DateTime<Utc>,
}

impl Drop for RateLimitedHandle {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            release();
        }
    }
}

#[async_trait]
impl AgentHandle for RateLimitedHandle {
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
            rate_limit: Some(RateLimitHit {
                kind: RateLimitKind::FiveHourWindow,
                until: Some(self.rate_limit_until),
            }),
            parsed_output: None,
        })
    }
}

fn issue_id_for(db_path: &Path, tracker_issue_number: u64) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

fn build_test_config() -> Config {
    Config {
        language: "ja".into(),
        polling_interval_secs: 60,
        max_retries: 3,
        max_ci_fix_cycles: 3,
        // Generous stall window so the pre-admitted entry is not
        // misclassified as stalled this cycle.
        stall_timeout_secs: 1800,
        tracker: TrackerConfig {
            kind: "github".into(),
            owner: "alice".into(),
            repo: "demo".into(),
            default_branch: "main".into(),
            trusted_associations: vec!["Owner".into()],
            trusted_reviewers: vec![],
            close_issue_on_completed: true,
            strip_close_keywords_from_design_pr: true,
        },
        agent: AgentConfig {
            runners: vec![RunnerConfig {
                id: "rate-limited-runner".into(),
                kind: "claude-code".into(),
                priority: 100,
                max_concurrent: 2,
            }],
            permissions: Default::default(),
        },
        log: LogConfig {
            level: "info".into(),
        },
    }
}

fn admission_context(issue_id: i64) -> AdmissionContext {
    let mut files = BTreeMap::new();
    files.insert(PathBuf::from("issue.md"), b"# body".to_vec());
    AdmissionContext {
        issue_id,
        worktree: PathBuf::from("/tmp/cupola-fake-worktree"),
        language: "ja".to_string(),
        model: Some("claude-sonnet-4-6".to_string()),
        inputs: InputBundle { files },
        feature_name: None,
    }
}

#[allow(clippy::expect_used, clippy::unwrap_used)]
fn rate_limit_until() -> DateTime<Utc> {
    match Utc.with_ymd_and_hms(2026, 5, 13, 17, 0, 0) {
        chrono::offset::LocalResult::Single(ts) => ts,
        _ => panic!("static rate_limit_until must round-trip"),
    }
}

#[tokio::test]
async fn rate_limit_in_cycle_n_defers_admit_in_cycle_n_plus_one() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn_issues = bootstrap(&db_path)?;
    let issue_repo: Arc<dyn IssueRepository> = Arc::new(SqliteIssueRepository::new(conn_issues));
    assert!(issue_repo.insert_idle_if_absent(&OpenIssueRecord {
        issue_number: ISSUE_NUMBER,
        title: "rate-limited issue".to_string(),
        body: String::new(),
        labels: vec![READY_LABEL.to_string(), "weight:medium".to_string()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    })?);
    let issue_id = issue_id_for(&db_path, ISSUE_NUMBER)?;

    let conn_runs = bootstrap(&db_path)?;
    let process_run_repo: Arc<dyn ProcessRunRepository> =
        Arc::new(SqliteProcessRunRepository::new(conn_runs));

    let snapshot_conn = bootstrap(&db_path)?;
    let snapshot_repo: Arc<dyn cupola::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository> =
        Arc::new(SqliteTrustedReviewSnapshotRepository::new(snapshot_conn));

    let runner = RateLimitedRunner::new("rate-limited-runner", 2, rate_limit_until());
    let pool_inner = RunnerPool::new(vec![ConfiguredRunner::new(Arc::new(runner.clone()), 100)]);
    let pool = Arc::new(tokio::sync::Mutex::new(pool_inner));

    // Pre-admit one spawn so Cycle N's Phase 1 (Resolve) reaps it.
    let admitted_run_id = {
        let mut pool_guard = pool.lock().await;
        match pool_guard
            .admit(
                process_run_repo.as_ref(),
                admission_context(issue_id),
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
                return Err(anyhow!("test setup: pool admit deferred ({r:?})"));
            }
        }
    };

    let deps = CycleDeps {
        tracker: Arc::new(ReadyTracker) as Arc<dyn cupola::application::port::tracker::Tracker>,
        issue_repo: Arc::clone(&issue_repo),
        process_run_repo: Arc::clone(&process_run_repo),
        snapshot_repo,
        worktree: Arc::new(PanickingGitWorktree),
        config: Arc::new(build_test_config()),
        pool: Arc::clone(&pool),
        repo_root: Arc::new(tmp.path().to_path_buf()),
    };

    // Cycle N: reaps the pre-admitted entry, records the runner's
    // cooldown via the rate-limit branch in `resolve_exited_run`.
    cycle(&deps).await?;

    // The pre-admitted row must have flipped Running -> Failed with
    // is_stale=true; the cooldown is now recorded.
    let pre_admit_row = read_terminal(&db_path, admitted_run_id)?;
    assert_eq!(
        pre_admit_row.state,
        ProcessRunState::Failed,
        "rate-limit must persist Failed for the pre-admitted entry",
    );
    assert!(
        pre_admit_row.is_stale,
        "rate-limit must persist is_stale=true so retry counters do not move",
    );

    // Cycle N+1: same Idle issue is still ready-labelled. Decide should
    // emit SpawnAction::Process(Design) again, Execute should attempt
    // admit, and admit must hit the recorded cooldown and defer without
    // inserting another row.
    cycle(&deps).await?;

    // Primary assertion: no new Running row exists for this issue after
    // cycle N+1. The Failed/is_stale row from cycle N is the only one.
    let conn = Connection::open(&db_path)?;
    let rows: Vec<(i64, String, i64)> = conn
        .prepare("SELECT id, state, is_stale FROM process_runs WHERE issue_id = ?1 ORDER BY id")?
        .query_map(params![issue_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    assert_eq!(
        rows.len(),
        1,
        "cooldown must block cycle N+1 admit; expected only the stale row, got {rows:?}",
    );
    assert_eq!(rows[0].0, admitted_run_id);
    assert_eq!(rows[0].1, "Failed");
    assert_eq!(rows[0].2, 1);

    assert_eq!(
        pool.lock().await.len(),
        0,
        "cycle N+1 admit must defer, leaving the pool empty",
    );

    // Sanity: the runner reports rate-limited on direct probes, too.
    match runner.try_acquire_slot() {
        Err(RunnerUnavailable::RateLimited { kind, until }) => {
            assert_eq!(kind, RateLimitKind::FiveHourWindow);
            assert_eq!(until, Some(rate_limit_until()));
        }
        other => {
            return Err(anyhow!(
                "expected RateLimited from runner after reap, got {other:?}"
            ));
        }
    }

    Ok(())
}

struct TerminalRow {
    state: ProcessRunState,
    is_stale: bool,
}

fn read_terminal(db_path: &Path, run_id: i64) -> Result<TerminalRow> {
    let conn = Connection::open(db_path)?;
    let (state, is_stale): (String, i64) = conn.query_row(
        "SELECT state, is_stale FROM process_runs WHERE id = ?1",
        params![run_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let state = match state.as_str() {
        "Running" => ProcessRunState::Running,
        "Failed" => ProcessRunState::Failed,
        "Succeeded" => ProcessRunState::Succeeded,
        other => return Err(anyhow!("unrecognised state {other}")),
    };
    Ok(TerminalRow {
        state,
        is_stale: is_stale != 0,
    })
}
