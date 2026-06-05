//! Integration test for issue #157 — full-cycle path-3 resolve write.
//!
//! Sister test of
//! `tests/cycle_post_spawn_rate_limit_blocks_next_admit.rs`: same
//! scenario (a pre-admitted entry whose `wait()` surfaces
//! `AgentExit.rate_limit = Some(...)` runs through one `cycle()`),
//! but the assertion focuses on the persisted row rather than the
//! next-cycle admission gate.
//!
//! Pins the Resolve write surface of path 3 in
//! `docs/architecture/agent-runner.md` "Three paths, one outcome":
//! the row must land `Failed + is_stale=true` with an
//! `error_message` carrying the `rate limited:` substring downstream
//! log scans route on. `parsed_output` must not survive into the row
//! (mark_stale clears the column), `final_session_id` must still
//! propagate so a future `Continue` retry can resume the same
//! session.
//!
//! A regression that flipped the row to `Failed + is_stale=false` (or
//! to `Succeeded`) would corrupt the `consecutive_failures` accounting
//! and consume retry budget on a quota event, contradicting
//! `polling-loop.md` "Rate-limit handling".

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
use cupola::domain::process_run::ProcessRunKind;
use cupola::domain::session::SessionMode;
use cupola::domain::state::State;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome,
};

type TestResult = Result<()>;

const ISSUE_NUMBER: u64 = 9158;
const SESSION_ID: &str = "session-from-rate-limited-run";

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
            next_pid: AtomicU32::new(15000),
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
            final_session_id: Some(SESSION_ID.to_string()),
            rate_limit: Some(RateLimitHit {
                kind: RateLimitKind::WeeklyQuota,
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
async fn cycle_resolve_persists_rate_limit_as_failed_plus_is_stale() -> TestResult {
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
    let pool_inner = RunnerPool::new(vec![ConfiguredRunner::new(Arc::new(runner), 100)]);
    let pool = Arc::new(tokio::sync::Mutex::new(pool_inner));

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
    cycle(&deps).await?;

    // Read the resolved row directly via raw SQL to keep the assertion
    // independent of any list-style repository surface.
    let conn = Connection::open(&db_path)?;
    let (state, is_stale, error_message, session_id, parsed_output_json): (
        String,
        i64,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = conn.query_row(
        "SELECT state, is_stale, error_message, session_id, parsed_output \
         FROM process_runs WHERE id = ?1",
        params![admitted_run_id],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        },
    )?;

    assert_eq!(
        state, "Failed",
        "post-spawn rate-limit must flip Running -> Failed",
    );
    assert_eq!(
        is_stale, 1,
        "rate-limit must persist is_stale=true so the row is excluded \
         from consecutive_failures accounting",
    );
    let msg = error_message.unwrap_or_default();
    assert!(
        msg.contains("rate limited:"),
        "Failed row must carry a `rate limited:` error_message; got {msg:?}",
    );
    assert!(
        msg.contains("weekly_quota"),
        "error_message must surface the RateLimitKind wire form; got {msg:?}",
    );
    assert_eq!(
        session_id.as_deref(),
        Some(SESSION_ID),
        "final_session_id must be persisted so a future Continue retry can resume",
    );
    assert!(
        parsed_output_json.is_none(),
        "rate-limited rows must not carry parsed_output (mark_stale clears the column)",
    );

    assert_eq!(
        pool.lock().await.len(),
        0,
        "Phase 1 must drain the entry from the pool",
    );

    Ok(())
}
