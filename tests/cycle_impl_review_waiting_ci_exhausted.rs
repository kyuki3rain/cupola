//! Cycle integration test for issue #173 — R-SM.12 (CI fix budget).
//!
//! `decide_impl_review_waiting` rows 7-8 say that once the per-issue
//! CI/conflict fix budget is spent (`Issue.ci_fix_count >=
//! max_ci_fix_cycles`), the state machine MUST stay in
//! `ImplementationReviewWaiting` rather than emit another
//! `ImplementationFixing` transition — otherwise the daemon would
//! grind through fix attempts forever for a PR whose CI is wedged.
//!
//! Before #173 `build_world_snapshots` hard-coded
//! `WorldSnapshot.ci_fix_exhausted = false`, which silently
//! short-circuited the predicate `decide_impl_review_waiting` gates
//! on. The fix wires `Config.max_ci_fix_cycles` into Collect and
//! derives the flag from `Issue.ci_fix_count >= max_ci_fix_cycles`;
//! this test drives the full Collect → Decide → Persist path through
//! one `cycle()` call and asserts the state machine respects the
//! budget exactly as the spec describes.
//!
//! The test pins two complementary outcomes against the same fixture:
//! - With `ci_fix_count = max_ci_fix_cycles`, the cycle must NOT
//!   admit any `ImplFix` Running row and must leave the persisted
//!   `state` at `ImplementationReviewWaiting`. The `ci_fix_count`
//!   must NOT be incremented further (Rows 7-8 leave it unchanged).
//! - With `ci_fix_count = max_ci_fix_cycles - 1`, the same fixture
//!   admits one `ImplFix` Running row and bumps the persisted
//!   `state` to `ImplementationFixing` (rows 5-6, budget remains).
//!   This complement keeps a regression that *always* stayed in
//!   `ImplementationReviewWaiting` from passing the exhaustion test
//!   by accident.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, SqliteTrustedReviewSnapshotRepository,
    bootstrap,
};
use cupola::application::ci_errors_input::CiErrorEntry;
use cupola::application::config::{AgentConfig, Config, LogConfig, RunnerConfig, TrackerConfig};
use cupola::application::cycle::{CycleDeps, cycle};
use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, KillSignal, ProbeReport,
    RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::spawn_pool::{ConfiguredRunner, RunnerPool};
use cupola::domain::process_run::ProcessRunKind;
use cupola::domain::snapshot::CiStatus;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, READY_LABEL, TrustOutcome,
};

type TestResult = Result<()>;

const ISSUE_NUMBER: u64 = 173;
const PR_NUMBER: u64 = 4242;
const MAX_CI_FIX_CYCLES: u32 = 3;

/// Tracker fake that drives `decide_impl_review_waiting` rows 5 / 7
/// — open impl PR with `ci_status = Failure`, no review comments, no
/// conflict. With the budget unspent this lands on row 5
/// (`ImplementationFixing`); with the budget spent the row collapses
/// to row 7 (stay).
///
/// `fetch_ci_failure_details` returns one canned entry so the
/// happy-path negative test (budget remaining) still produces a
/// well-formed `InputBundle` for the spawn pool.
struct CiFailureTracker;

#[async_trait]
impl cupola::application::port::tracker::Tracker for CiFailureTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(vec![OpenIssueRecord {
            issue_number: ISSUE_NUMBER,
            title: "ci fix exhaustion fixture".into(),
            body: "body".into(),
            labels: vec![READY_LABEL.into()],
            weight: Some(TaskWeight::Medium),
            has_ready_label: true,
        }])
    }

    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        Ok(TrustOutcome::Trusted)
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        unreachable!("create_or_find_pr must not be reached in this test");
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        unreachable!("remove_label must not be reached in this test");
    }

    async fn observe_pr(&self, _pr_number: u64) -> Result<Option<PrObservation>> {
        Ok(Some(PrObservation::new(
            cupola::domain::snapshot::PrState::Open,
            true,
            "deadbeef".to_string(),
            Vec::new(),
            CiStatus::Failure,
        )))
    }

    async fn fetch_ci_failure_details(&self, _pr_number: u64) -> Result<Vec<CiErrorEntry>> {
        Ok(vec![CiErrorEntry {
            check_run_name: "ci/lint".into(),
            conclusion: "failure".into(),
            output_summary: Some("clippy reported errors".into()),
            output_text: Some("error: unused variable `x`".into()),
        }])
    }
}

struct PermissiveGitWorktree;

impl GitWorktree for PermissiveGitWorktree {
    fn fetch(&self) -> Result<()> {
        // Issue #254: ImplFix spawns refresh `origin/{default}`
        // before admission. The "budget remains" assertion below
        // drives row 5 of `decide_impl_review_waiting`, so the
        // dispatcher reaches this fake. Permissive so the
        // assertion surface (the admitted ImplFix row) is what
        // gets exercised.
        Ok(())
    }
    fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        // Issue #254: see the `fetch` arm above. The dedicated
        // adapter test (tests/git_worktree_merge.rs) covers the
        // real `git merge` semantics; this stub only needs to
        // not block the spawn path.
        Ok(())
    }
    fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
        unreachable!();
    }
    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!();
    }
    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!();
    }
    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
        Ok(())
    }
    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        Ok(())
    }
    fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
        unreachable!();
    }
    fn delete_local_branch(&self, _branch: &str) -> Result<()> {
        unreachable!();
    }
    fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
        unreachable!();
    }
}

/// Fake runner whose handles never report exited so the post-admit
/// row state survives the cycle's Phase 1 Resolve when budget is
/// remaining. The exhaustion test never reaches spawn admission, so
/// the runner is never invoked there; keeping it permissive lets
/// both tests share the same dep wiring.
struct FakeRunner {
    next_pid: AtomicU32,
}

impl FakeRunner {
    fn new() -> Self {
        Self {
            next_pid: AtomicU32::new(17300),
        }
    }
}

#[async_trait]
impl AgentRunner for FakeRunner {
    fn id(&self) -> &str {
        "fake-runner"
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
        let pid = self.next_pid.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(SleepingHandle {
            pid,
            started_at: Utc::now(),
            release,
        }))
    }

    async fn probe(&self) -> Result<ProbeReport> {
        Ok(ProbeReport {
            runner_id: "fake-runner".into(),
            ok: true,
            message: None,
        })
    }
}

struct SleepingHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    release: Option<SlotRelease>,
}

impl Drop for SleepingHandle {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            release();
        }
    }
}

#[async_trait]
impl AgentHandle for SleepingHandle {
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

/// Promote the seeded `Idle` issue to `ImplementationReviewWaiting`
/// with a persisted `Impl` PR (so `find_latest_pr_numbers` reports
/// the impl PR into `PrSnapshot.pr_number`) and the chosen
/// `ci_fix_count` value. The same fixture is reused by both tests;
/// the only knob that differs is `ci_fix_count`.
fn seed_impl_review_waiting_state(
    db_path: &Path,
    tracker_issue_number: u64,
    worktree_path: &str,
    feature_name: &str,
    pr_number: u64,
    ci_fix_count: u32,
) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET state = 'ImplementationReviewWaiting', \
         worktree_path = ?2, \
         feature_name = ?3, \
         ci_fix_count = ?4 \
         WHERE tracker_issue_number = ?1",
        params![
            i64::try_from(tracker_issue_number)?,
            worktree_path,
            feature_name,
            i64::from(ci_fix_count),
        ],
    )?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get(0),
    )?;
    conn.execute(
        "INSERT INTO process_runs (issue_id, kind, idx, run_generation, state, \
                                   is_stale, acted_on_output, causes, delivered_thread_ids, \
                                   pr_number, started_at) \
         VALUES (?1, 'Impl', 1, 0, 'Succeeded', 0, 1, '[]', '[]', ?2, datetime('now'))",
        params![issue_id, i64::try_from(pr_number)?],
    )?;
    Ok(())
}

/// Read the persisted `(state, ci_fix_count)` pair for one issue.
fn read_state_and_ci_fix_count(db_path: &Path, tracker_issue_number: u64) -> Result<(String, i64)> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, ci_fix_count FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
    )?;
    Ok(row)
}

fn build_test_config() -> Config {
    Config {
        language: "ja".into(),
        polling_interval_secs: 60,
        max_retries: 3,
        max_ci_fix_cycles: MAX_CI_FIX_CYCLES,
        stall_timeout_secs: 1800,
        tracker: TrackerConfig {
            kind: "github".into(),
            owner: "alice".into(),
            repo: "demo".into(),
            default_branch: "main".into(),
            trusted_associations: vec!["OWNER".into()],
            trusted_reviewers: vec!["trusted-reviewer".into()],
            close_issue_on_completed: false,
            strip_close_keywords_from_design_pr: true,
        },
        agent: AgentConfig {
            runners: vec![RunnerConfig {
                id: "fake-runner".into(),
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

fn build_deps(
    tmp_path: &Path,
    db_path: &Path,
    tracker: Arc<CiFailureTracker>,
) -> Result<CycleDeps> {
    let conn = bootstrap(db_path)?;
    let issue_repo: Arc<dyn IssueRepository> = Arc::new(SqliteIssueRepository::new(conn));
    let conn_runs = bootstrap(db_path)?;
    let process_run_repo: Arc<dyn ProcessRunRepository> =
        Arc::new(SqliteProcessRunRepository::new(conn_runs));
    let snapshot_conn = bootstrap(db_path)?;
    let snapshot_repo: Arc<
        dyn cupola::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository,
    > = Arc::new(SqliteTrustedReviewSnapshotRepository::new(snapshot_conn));

    let pool_inner = RunnerPool::new(vec![ConfiguredRunner::new(
        Arc::new(FakeRunner::new()),
        100,
    )]);
    let pool = Arc::new(tokio::sync::Mutex::new(pool_inner));

    Ok(CycleDeps {
        tracker: tracker as Arc<dyn cupola::application::port::tracker::Tracker>,
        issue_repo,
        process_run_repo,
        snapshot_repo,
        worktree: Arc::new(PermissiveGitWorktree),
        config: Arc::new(build_test_config()),
        pool,
        repo_root: Arc::new(tmp_path.to_path_buf()),
    })
}

/// Primary verification of R-SM.12: with `ci_fix_count =
/// max_ci_fix_cycles`, one `cycle()` call against the
/// `ImplementationReviewWaiting` fixture must NOT spawn an ImplFix
/// and must leave the persisted state at `ImplementationReviewWaiting`.
/// The `ci_fix_count` column must also stay at the threshold (rows
/// 7-8 leave it unchanged) — a regression that kept incrementing it
/// would surface here as a strictly-greater value.
#[tokio::test]
async fn cycle_impl_review_waiting_stays_when_ci_fix_count_at_threshold() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo_setup = SqliteIssueRepository::new(conn);
    assert!(issue_repo_setup.insert_idle_if_absent(&OpenIssueRecord {
        issue_number: ISSUE_NUMBER,
        title: "fixture".into(),
        body: "body".into(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    })?);
    seed_impl_review_waiting_state(
        &db_path,
        ISSUE_NUMBER,
        "/tmp/wt-173-spent",
        "issue-173-spent",
        PR_NUMBER,
        MAX_CI_FIX_CYCLES,
    )?;

    let tracker = Arc::new(CiFailureTracker);
    let deps = build_deps(tmp.path(), &db_path, Arc::clone(&tracker))?;
    cycle(&deps).await?;

    let running = deps.process_run_repo.list_running()?;
    assert!(
        running.iter().all(|r| r.kind != ProcessRunKind::ImplFix),
        "no ImplFix row may be admitted once the CI fix budget is spent; \
         running rows were: {:?}",
        running.iter().map(|r| r.kind).collect::<Vec<_>>(),
    );

    let (state, ci_fix_count) = read_state_and_ci_fix_count(&db_path, ISSUE_NUMBER)?;
    assert_eq!(
        state, "ImplementationReviewWaiting",
        "state must stay at ImplementationReviewWaiting when the CI fix budget is spent",
    );
    assert_eq!(
        ci_fix_count,
        i64::from(MAX_CI_FIX_CYCLES),
        "ci_fix_count must NOT be incremented when the budget is already at the threshold \
         (rows 7-8 leave it unchanged)",
    );

    Ok(())
}

/// Complementary verification: with `ci_fix_count = max_ci_fix_cycles
/// - 1` the same fixture must drive row 5 — Decide emits an
/// `ImplementationFixing` transition AND a `SpawnAction::Process {
/// ImplFix, [CiFailure], New }`. This pins that the exhaustion test
/// above is not passing because of an unrelated routing failure
/// (e.g. Collect dropping the issue from snapshots) and that the
/// `>=` comparison is at the correct boundary: when `ci_fix_count`
/// is strictly less than `max_ci_fix_cycles` the fix loop must keep
/// firing.
#[tokio::test]
async fn cycle_impl_review_waiting_admits_implfix_when_budget_remains() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo_setup = SqliteIssueRepository::new(conn);
    assert!(issue_repo_setup.insert_idle_if_absent(&OpenIssueRecord {
        issue_number: ISSUE_NUMBER,
        title: "fixture".into(),
        body: "body".into(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    })?);
    seed_impl_review_waiting_state(
        &db_path,
        ISSUE_NUMBER,
        "/tmp/wt-173-remaining",
        "issue-173-remaining",
        PR_NUMBER,
        MAX_CI_FIX_CYCLES - 1,
    )?;

    let tracker = Arc::new(CiFailureTracker);
    let deps = build_deps(tmp.path(), &db_path, Arc::clone(&tracker))?;
    cycle(&deps).await?;

    let running = deps.process_run_repo.list_running()?;
    let fix_row = running
        .iter()
        .find(|r| r.kind == ProcessRunKind::ImplFix)
        .ok_or_else(|| anyhow::anyhow!("budget-remaining cycle must admit one ImplFix row"))?;
    assert!(
        fix_row
            .causes
            .iter()
            .any(|c| matches!(c, cupola::domain::process_run::FixingCause::CiFailure)),
        "the ImplFix row's causes must carry CiFailure when CI is failing",
    );

    let (state, ci_fix_count) = read_state_and_ci_fix_count(&db_path, ISSUE_NUMBER)?;
    assert_eq!(
        state, "ImplementationFixing",
        "row 5 must advance the state to ImplementationFixing when the budget is remaining",
    );
    assert_eq!(
        ci_fix_count,
        i64::from(MAX_CI_FIX_CYCLES),
        "row 5 must increment ci_fix_count by 1 (prev was max_ci_fix_cycles - 1)",
    );

    Ok(())
}
