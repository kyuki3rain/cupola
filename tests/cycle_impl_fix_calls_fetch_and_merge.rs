//! Cycle wiring tests for issue #254 — ImplFix spawns must refresh the
//! worktree via `fetch + merge(default_branch)` immediately before
//! admission, and DesignFix spawns must not (per
//! `docs/architecture/state-machine.md`'s "Design PR CI/conflict are
//! intentionally ignored" rule).
//!
//! Three behaviours are pinned:
//!
//! 1. `ImplFix` spawn (CI-failure cause) → fetch is called once,
//!    merge is called once with the configured `default_branch`.
//! 2. `ImplFix` spawn (Conflict cause) → fetch+merge run AND the
//!    `InputBundle` carries `conflict_info.txt` with the head/base/
//!    default refs the fix-skill needs.
//! 3. `DesignFix` spawn → fetch and merge are NEVER called. The fake
//!    [`GitWorktree`] panics on those methods so a regression that
//!    accidentally wired pre-merge into every fix spawn surfaces
//!    here as a test failure.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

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
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal,
    ProbeReport, RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::spawn_pool::{ConfiguredRunner, RunnerPool};
use cupola::domain::snapshot::CiStatus;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, READY_LABEL, ReviewComment,
    ReviewThread, TrustOutcome,
};

type TestResult = Result<()>;

const ISSUE_NUMBER: u64 = 254;
const PR_NUMBER: u64 = 8472;
const DESIGN_PR_NUMBER: u64 = 8473;

/// Records every call into `fetch` / `merge` so the wiring assertions
/// can distinguish "was reached" from "passed the right args". Other
/// `GitWorktree` methods are no-op or panic depending on whether the
/// scenario exercises them.
#[derive(Default)]
struct RecordingGitWorktree {
    fetch_calls: AtomicUsize,
    merge_calls: Mutex<Vec<(PathBuf, String)>>,
}

impl RecordingGitWorktree {
    fn fetch_count(&self) -> usize {
        self.fetch_calls.load(Ordering::SeqCst)
    }
    fn merge_calls(&self) -> Vec<(PathBuf, String)> {
        self.merge_calls
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

impl GitWorktree for RecordingGitWorktree {
    fn fetch(&self) -> Result<()> {
        self.fetch_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn merge(&self, worktree_path: &Path, branch: &str) -> Result<()> {
        if let Ok(mut guard) = self.merge_calls.lock() {
            guard.push((worktree_path.to_path_buf(), branch.to_string()));
        }
        Ok(())
    }
    fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
        unreachable!("create_worktree must not be reached this cycle");
    }
    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("create_branch must not be reached this cycle");
    }
    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("checkout_branch must not be reached this cycle");
    }
    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
        Ok(())
    }
    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        Ok(())
    }
    fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
        unreachable!("cleanup_worktree must not be reached this cycle");
    }
    fn delete_local_branch(&self, _branch: &str) -> Result<()> {
        unreachable!("delete_local_branch must not be reached this cycle");
    }
    fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
        unreachable!("delete_remote_branch must not be reached this cycle");
    }
}

struct CycleTracker {
    emit_ci_failure: bool,
    emit_conflict: bool,
    emit_review_thread: bool,
    pr_state: cupola::domain::snapshot::PrState,
}

impl CycleTracker {
    fn impl_review_waiting_with_ci_failure() -> Self {
        Self {
            emit_ci_failure: true,
            emit_conflict: false,
            emit_review_thread: false,
            pr_state: cupola::domain::snapshot::PrState::Open,
        }
    }
    fn impl_review_waiting_with_conflict() -> Self {
        Self {
            emit_ci_failure: false,
            emit_conflict: true,
            emit_review_thread: false,
            pr_state: cupola::domain::snapshot::PrState::Open,
        }
    }
    fn design_review_waiting_with_review_thread() -> Self {
        Self {
            emit_ci_failure: false,
            emit_conflict: false,
            emit_review_thread: true,
            pr_state: cupola::domain::snapshot::PrState::Open,
        }
    }
}

#[async_trait]
impl cupola::application::port::tracker::Tracker for CycleTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(vec![OpenIssueRecord {
            issue_number: ISSUE_NUMBER,
            title: "fixture".into(),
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
        let threads = if self.emit_review_thread {
            vec![ReviewThread::new("T1").with_comments(vec![ReviewComment {
                id: "C1".into(),
                author: "trusted-reviewer".into(),
                association: "OWNER".into(),
                body: "please address".into(),
                created_at: Utc::now(),
            }])]
        } else {
            Vec::new()
        };
        let ci_status = if self.emit_ci_failure {
            CiStatus::Failure
        } else {
            CiStatus::Ok
        };
        Ok(Some(PrObservation::new(
            self.pr_state,
            !self.emit_conflict,
            "deadbeef".to_string(),
            threads,
            ci_status,
        )))
    }

    async fn fetch_ci_failure_details(&self, _pr_number: u64) -> Result<Vec<CiErrorEntry>> {
        Ok(vec![CiErrorEntry {
            check_run_name: "ci/lint".into(),
            conclusion: "failure".into(),
            output_summary: None,
            output_text: Some("error: simulated".into()),
        }])
    }
}

/// Fake runner that captures the [`InputBundle`] passed to `spawn`.
struct CapturingRunner {
    captured: Arc<Mutex<Option<InputBundle>>>,
    next_pid: AtomicU32,
}

impl CapturingRunner {
    fn new(captured: Arc<Mutex<Option<InputBundle>>>) -> Self {
        Self {
            captured,
            next_pid: AtomicU32::new(25400),
        }
    }
}

#[async_trait]
impl AgentRunner for CapturingRunner {
    fn id(&self) -> &str {
        "fake-runner"
    }
    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
        Ok(Slot::for_runner(self))
    }
    async fn spawn(
        &self,
        mut slot: Slot,
        req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
        if let Ok(mut guard) = self.captured.lock() {
            *guard = Some(req.inputs.clone());
        }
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

fn seed_impl_review_waiting_state(
    db_path: &Path,
    tracker_issue_number: u64,
    worktree_path: &str,
    feature_name: &str,
    pr_number: u64,
) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET state = 'ImplementationReviewWaiting', \
         worktree_path = ?2, feature_name = ?3 \
         WHERE tracker_issue_number = ?1",
        params![
            i64::try_from(tracker_issue_number)?,
            worktree_path,
            feature_name,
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

fn seed_design_review_waiting_state(
    db_path: &Path,
    tracker_issue_number: u64,
    worktree_path: &str,
    feature_name: &str,
    pr_number: u64,
) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET state = 'DesignReviewWaiting', \
         worktree_path = ?2, feature_name = ?3 \
         WHERE tracker_issue_number = ?1",
        params![
            i64::try_from(tracker_issue_number)?,
            worktree_path,
            feature_name,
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
         VALUES (?1, 'Design', 1, 0, 'Succeeded', 0, 1, '[]', '[]', ?2, datetime('now'))",
        params![issue_id, i64::try_from(pr_number)?],
    )?;
    Ok(())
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
    tracker: Arc<CycleTracker>,
    worktree: Arc<dyn GitWorktree>,
    captured: Arc<Mutex<Option<InputBundle>>>,
) -> Result<CycleDeps> {
    let db_path = tmp_path.join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo: Arc<dyn IssueRepository> = Arc::new(SqliteIssueRepository::new(conn));

    let conn_runs = bootstrap(&db_path)?;
    let process_run_repo: Arc<dyn ProcessRunRepository> =
        Arc::new(SqliteProcessRunRepository::new(conn_runs));
    let snapshot_conn = bootstrap(&db_path)?;
    let snapshot_repo: Arc<
        dyn cupola::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository,
    > = Arc::new(SqliteTrustedReviewSnapshotRepository::new(snapshot_conn));

    let pool_inner = RunnerPool::new(vec![ConfiguredRunner::new(
        Arc::new(CapturingRunner::new(captured)),
        100,
    )]);
    let pool = Arc::new(tokio::sync::Mutex::new(pool_inner));

    Ok(CycleDeps {
        tracker: tracker as Arc<dyn cupola::application::port::tracker::Tracker>,
        issue_repo,
        process_run_repo,
        snapshot_repo,
        worktree,
        config: Arc::new(build_test_config()),
        pool,
        repo_root: Arc::new(tmp_path.to_path_buf()),
    })
}

fn insert_idle_issue(deps: &CycleDeps) -> Result<()> {
    assert!(deps.issue_repo.insert_idle_if_absent(&OpenIssueRecord {
        issue_number: ISSUE_NUMBER,
        title: "fixture".into(),
        body: "body".into(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    })?);
    Ok(())
}

/// Issue #254 primary acceptance: an ImplFix spawn triggered by a
/// CI-failure cause must fetch + merge `origin/{default}` before the
/// agent runs. The PR is mergeable (no conflict) so the merge would
/// fast-forward in production; the recording fake simply confirms
/// the call shape (worktree path + plain branch name, not
/// `origin/main`).
#[tokio::test]
async fn impl_fix_ci_failure_spawn_calls_fetch_then_merge_with_default_branch() -> TestResult {
    let tmp = TempDir::new()?;
    let worktree_path = tmp.path().join("worktree-254");
    std::fs::create_dir_all(&worktree_path)?;

    let worktree = Arc::new(RecordingGitWorktree::default());
    let tracker = Arc::new(CycleTracker::impl_review_waiting_with_ci_failure());
    let captured = Arc::new(Mutex::new(None));
    let deps = build_deps(
        tmp.path(),
        Arc::clone(&tracker),
        Arc::clone(&worktree) as Arc<dyn GitWorktree>,
        Arc::clone(&captured),
    )?;
    insert_idle_issue(&deps)?;
    seed_impl_review_waiting_state(
        &tmp.path().join(".cupola/cupola.db"),
        ISSUE_NUMBER,
        worktree_path
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("non-utf8 worktree path"))?,
        "issue-254",
        PR_NUMBER,
    )?;

    cycle(&deps).await?;

    assert_eq!(
        worktree.fetch_count(),
        1,
        "ImplFix spawn must call fetch exactly once before admission",
    );
    let merge_calls = worktree.merge_calls();
    assert_eq!(
        merge_calls.len(),
        1,
        "ImplFix spawn must call merge exactly once before admission; got {merge_calls:?}",
    );
    let (path, branch) = &merge_calls[0];
    assert_eq!(
        path, &worktree_path,
        "merge must run against the issue's worktree path",
    );
    assert_eq!(
        branch, "main",
        "merge must receive the plain default branch name; the adapter prepends `origin/` itself \
         (legacy issue #248 regression guard)",
    );
    Ok(())
}

/// Issue #254: when the ImplFix spawn carries `FixingCause::Conflict`,
/// the InputBundle must include `conflict_info.txt` so the fix-skill
/// can describe the merge it is about to resolve.
#[tokio::test]
async fn impl_fix_conflict_spawn_writes_conflict_info_txt_into_input_bundle() -> TestResult {
    let tmp = TempDir::new()?;
    let worktree_path = tmp.path().join("worktree-254-conflict");
    std::fs::create_dir_all(&worktree_path)?;

    let worktree = Arc::new(RecordingGitWorktree::default());
    let tracker = Arc::new(CycleTracker::impl_review_waiting_with_conflict());
    let captured = Arc::new(Mutex::new(None));
    let deps = build_deps(
        tmp.path(),
        Arc::clone(&tracker),
        Arc::clone(&worktree) as Arc<dyn GitWorktree>,
        Arc::clone(&captured),
    )?;
    insert_idle_issue(&deps)?;
    seed_impl_review_waiting_state(
        &tmp.path().join(".cupola/cupola.db"),
        ISSUE_NUMBER,
        worktree_path
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("non-utf8 worktree path"))?,
        "issue-254",
        PR_NUMBER,
    )?;

    cycle(&deps).await?;

    // Both fetch and merge must still run on the conflict path; the
    // merge in production would return MergeConflictError but the
    // recording fake reports Ok — what matters is that the call site
    // was reached. The dedicated adapter test
    // (tests/git_worktree_merge.rs) covers the real conflict
    // classification.
    assert_eq!(worktree.fetch_count(), 1);
    assert_eq!(worktree.merge_calls().len(), 1);

    let bundle = captured
        .lock()
        .map_err(|_| anyhow::anyhow!("captured bundle mutex poisoned"))?
        .clone()
        .ok_or_else(|| anyhow::anyhow!("CapturingRunner must have observed one spawn"))?;
    let conflict_bytes = bundle
        .files
        .get(Path::new("conflict_info.txt"))
        .ok_or_else(|| {
            anyhow::anyhow!(
                "InputBundle must carry conflict_info.txt when the ImplFix spawn's causes \
                 include Conflict; files present were: {:?}",
                bundle.files.keys().collect::<Vec<_>>(),
            )
        })?;
    let content = std::str::from_utf8(conflict_bytes)?;
    assert!(
        content.contains("head_branch: cupola/issue-254/main"),
        "conflict_info.txt must record the feature-side head branch, got:\n{content}",
    );
    assert!(
        content.contains("default_branch: main"),
        "conflict_info.txt must record the configured default branch, got:\n{content}",
    );
    Ok(())
}

/// Issue #254 negative path: an ImplFix spawn whose only cause is
/// `ReviewComments` (no CI / no conflict) must NOT include
/// `conflict_info.txt` in the bundle. The bundle still carries the
/// `review_threads.json` stable shape — the assertion here is only
/// on the conflict-specific file.
#[tokio::test]
async fn impl_fix_review_only_spawn_omits_conflict_info_txt() -> TestResult {
    let tmp = TempDir::new()?;
    let worktree_path = tmp.path().join("worktree-254-review");
    std::fs::create_dir_all(&worktree_path)?;

    // ImplPR open with review thread only (no CI failure, no
    // conflict). Inline construction keeps the negative-path
    // assertion close to the relevant flags without adding another
    // named constructor.
    let tracker = Arc::new(CycleTracker {
        emit_ci_failure: false,
        emit_conflict: false,
        emit_review_thread: true,
        pr_state: cupola::domain::snapshot::PrState::Open,
    });
    let worktree = Arc::new(RecordingGitWorktree::default());
    let captured = Arc::new(Mutex::new(None));
    let deps = build_deps(
        tmp.path(),
        Arc::clone(&tracker),
        Arc::clone(&worktree) as Arc<dyn GitWorktree>,
        Arc::clone(&captured),
    )?;
    insert_idle_issue(&deps)?;
    seed_impl_review_waiting_state(
        &tmp.path().join(".cupola/cupola.db"),
        ISSUE_NUMBER,
        worktree_path
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("non-utf8 worktree path"))?,
        "issue-254",
        PR_NUMBER,
    )?;

    cycle(&deps).await?;

    let bundle = captured
        .lock()
        .map_err(|_| anyhow::anyhow!("captured bundle mutex poisoned"))?
        .clone()
        .ok_or_else(|| anyhow::anyhow!("CapturingRunner must have observed one spawn"))?;
    assert!(
        !bundle.files.contains_key(Path::new("conflict_info.txt")),
        "InputBundle must NOT carry conflict_info.txt when the spawn lacks Conflict; \
         files present were: {:?}",
        bundle.files.keys().collect::<Vec<_>>(),
    );
    // fetch+merge still run for ImplFix regardless of cause — the
    // refresh is cheap and the agent benefits from an up-to-date base
    // even on a pure ReviewComments fix.
    assert_eq!(worktree.fetch_count(), 1);
    assert_eq!(worktree.merge_calls().len(), 1);
    Ok(())
}

/// Issue #254: DesignFix spawns must NOT call fetch/merge per
/// `docs/architecture/state-machine.md`'s "Design PR CI/conflict are
/// intentionally ignored" rule. The fake [`GitWorktree`] panics on
/// fetch/merge in this scenario by way of an alternate harness — we
/// use a [`PanickingFetchMergeWorktree`] that explicitly panics so a
/// regression that wired pre-merge into every fix spawn surfaces
/// here as a test failure rather than as a silent "worked on impl,
/// broke design" drift.
#[tokio::test]
async fn design_fix_spawn_does_not_call_fetch_or_merge() -> TestResult {
    let tmp = TempDir::new()?;
    let worktree_path = tmp.path().join("worktree-254-design");
    std::fs::create_dir_all(&worktree_path)?;

    let worktree = Arc::new(PanickingFetchMergeWorktree);
    let tracker = Arc::new(CycleTracker::design_review_waiting_with_review_thread());
    let captured = Arc::new(Mutex::new(None));
    let deps = build_deps(
        tmp.path(),
        Arc::clone(&tracker),
        Arc::clone(&worktree) as Arc<dyn GitWorktree>,
        Arc::clone(&captured),
    )?;
    insert_idle_issue(&deps)?;
    seed_design_review_waiting_state(
        &tmp.path().join(".cupola/cupola.db"),
        ISSUE_NUMBER,
        worktree_path
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("non-utf8 worktree path"))?,
        "issue-254",
        DESIGN_PR_NUMBER,
    )?;

    cycle(&deps).await?;

    // If we got here without panicking, fetch/merge were never
    // called. The captured bundle is a load-bearing positive: it
    // proves the DesignFix spawn did actually run (so the test is
    // not silently succeeding because no spawn was emitted at all).
    let bundle = captured
        .lock()
        .map_err(|_| anyhow::anyhow!("captured bundle mutex poisoned"))?
        .clone()
        .ok_or_else(|| anyhow::anyhow!("CapturingRunner must have observed one DesignFix spawn"))?;
    assert!(
        !bundle.files.contains_key(Path::new("conflict_info.txt")),
        "DesignFix bundle must not carry conflict_info.txt",
    );
    Ok(())
}

struct PanickingFetchMergeWorktree;

impl GitWorktree for PanickingFetchMergeWorktree {
    fn fetch(&self) -> Result<()> {
        panic!("DesignFix must not call fetch (issue #254 regression)");
    }
    fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("DesignFix must not call merge (issue #254 regression)");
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
