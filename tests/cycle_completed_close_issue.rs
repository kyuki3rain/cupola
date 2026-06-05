//! Cycle integration test for issue #124 — a `Completed` issue
//! whose tracker still reports as open and whose `worktree_path` is
//! populated must drive `cycle()` end-to-end through to
//! `TrackerAction::CloseIssue` + `GitAction::CleanupWorktree` Execute,
//! observable as:
//!
//! 1. A recorded `tracker.close_issue` invocation with the right
//!    issue number (per the issue's "cycle integration test"
//!    acceptance criterion).
//! 2. The worktree directory removed from disk, and `Issue.worktree_path`
//!    cleared in the DB so the persistent action stops re-firing on
//!    the next cycle.
//! 3. The persisted state still `Completed` (terminal — Decide must
//!    not change it).

use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::Mutex;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteTrustedReviewSnapshotRepository, bootstrap,
};
use cupola::application::config::{AgentConfig, Config, LogConfig, RunnerConfig, TrackerConfig};
use cupola::application::cycle::{CycleDeps, cycle};
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::port::tracker::Tracker;
use cupola::application::spawn_pool::RunnerPool;
use cupola::domain::process_run::{NewProcessRun, ParsedOutput, ProcessRun};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{CreatePrRequest, LabelActorCtx, OpenIssueRecord, TrustOutcome};

type TestResult = Result<()>;

/// `Tracker` mock recording every `close_issue` invocation. The
/// trust-check / list_open_issues / remove_label methods are exercised
/// by the cycle's Discover and Collect phases; everything else panics
/// so a regression that re-routed a call surfaces here loudly.
struct RecordingTracker {
    issues: Vec<OpenIssueRecord>,
    close_issue_calls: Mutex<Vec<u64>>,
}

impl RecordingTracker {
    fn new(issues: Vec<OpenIssueRecord>) -> Self {
        Self {
            issues,
            close_issue_calls: Mutex::new(Vec::new()),
        }
    }

    fn close_issue_calls(&self) -> Result<Vec<u64>> {
        let guard = self
            .close_issue_calls
            .lock()
            .map_err(|_| anyhow!("close_issue_calls mutex poisoned"))?;
        Ok(guard.clone())
    }
}

#[async_trait]
impl Tracker for RecordingTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(self.issues.clone())
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        // Collect gates the trust check on `prev.state == Idle`, so
        // a Completed issue must NOT trigger this call. Panicking
        // surfaces the regression at the test boundary rather than
        // letting it be silently absorbed.
        panic!(
            "RecordingTracker::check_label_actor must not be called for a Completed issue \
             (issue #{}, label {:?})",
            ctx.issue_number, ctx.label,
        );
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("RecordingTracker::create_or_find_pr must not be called this cycle");
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        panic!("RecordingTracker::remove_label must not be called this cycle");
    }

    async fn close_issue(&self, issue_number: u64) -> Result<()> {
        self.close_issue_calls
            .lock()
            .map_err(|_| anyhow!("close_issue_calls mutex poisoned"))?
            .push(issue_number);
        Ok(())
    }
}

/// Stub `ProcessRunRepository` — Resolve and the spawn-pool path are
/// not exercised by a Completed-state cycle.
struct PanickingProcessRunRepository;

impl ProcessRunRepository for PanickingProcessRunRepository {
    fn insert_running(&self, _new: &NewProcessRun) -> Result<i64> {
        panic!("PanickingProcessRunRepository::insert_running must not be reached");
    }

    fn set_pid(&self, _run_id: i64, _pid: u32) -> Result<()> {
        panic!("PanickingProcessRunRepository::set_pid must not be reached");
    }

    fn list_running(&self) -> Result<Vec<ProcessRun>> {
        panic!("PanickingProcessRunRepository::list_running must not be reached");
    }

    fn mark_succeeded(
        &self,
        _run_id: i64,
        _parsed_output: &ParsedOutput,
        _final_session_id: Option<&str>,
    ) -> Result<()> {
        panic!("PanickingProcessRunRepository::mark_succeeded must not be reached");
    }

    fn mark_failed(
        &self,
        _run_id: i64,
        _error_message: &str,
        _final_session_id: Option<&str>,
    ) -> Result<()> {
        panic!("PanickingProcessRunRepository::mark_failed must not be reached");
    }

    fn mark_stale(
        &self,
        _run_id: i64,
        _error_message: &str,
        _final_session_id: Option<&str>,
    ) -> Result<()> {
        panic!("PanickingProcessRunRepository::mark_stale must not be reached");
    }

    fn mark_pr_created(&self, _run_id: i64, _pr_number: u64) -> Result<()> {
        panic!("PanickingProcessRunRepository::mark_pr_created must not be reached");
    }

    fn append_delivered_thread_id(&self, _run_id: i64, _thread_id: &str) -> Result<()> {
        panic!("PanickingProcessRunRepository::append_delivered_thread_id must not be reached");
    }

    fn consecutive_failures(
        &self,
        _issue_id: i64,
        _kind: cupola::domain::process_run::ProcessRunKind,
        _run_generation: u32,
    ) -> Result<u32> {
        panic!("PanickingProcessRunRepository::consecutive_failures must not be reached");
    }

    fn latest_per_kind_in_generation(
        &self,
        _issue_id: i64,
        _run_generation: u32,
    ) -> Result<Vec<cupola::application::port::process_run_repository::RawProcessRow>> {
        // Collect's per-issue read calls into this surface even for
        // Completed / non-spawning cycles; returning empty matches the
        // SQLite adapter's behaviour for a never-admitted issue, so
        // the snapshot still surfaces every persisted issue without
        // forcing this stub to model spawn state it does not exercise.
        Ok(Vec::new())
    }
}

fn open_record(number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: "body".into(),
        // `agent:ready` is intentionally absent: a Completed issue
        // does not need (and must not be re-routed by) the ready
        // label. The trust check is gated to `Idle` rows anyway.
        labels: Vec::new(),
        weight: Some(TaskWeight::Medium),
        has_ready_label: false,
    }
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
            trusted_associations: vec!["Owner".into(), "Member".into()],
            trusted_reviewers: Vec::new(),
            // The contract under test: Decide must emit `CloseIssue`
            // when this is true and the tracker still reports the
            // issue as open.
            close_issue_on_completed: true,
            strip_close_keywords_from_design_pr: true,
        },
        agent: AgentConfig {
            runners: vec![RunnerConfig {
                id: "primary".into(),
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

fn init_repo_with_main_commit(repo: &Path) -> TestResult {
    git(repo, &["init", "--quiet"])?;
    git(repo, &["symbolic-ref", "HEAD", "refs/heads/main"])?;
    git(repo, &["config", "user.email", "test@example.com"])?;
    git(repo, &["config", "user.name", "Test"])?;
    std::fs::write(repo.join("README.md"), "test repo\n")?;
    git(repo, &["add", "README.md"])?;
    git(repo, &["commit", "--quiet", "-m", "initial"])?;
    Ok(())
}

fn git(dir: &Path, args: &[&str]) -> TestResult {
    let output = Command::new("git").args(args).current_dir(dir).output()?;
    if !output.status.success() {
        anyhow::bail!(
            "git {} failed ({}): {}",
            args.join(" "),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim(),
        );
    }
    Ok(())
}

/// Insert a `Completed` issue row directly into the SQLite DB and
/// create the corresponding worktree on disk so the cycle's Execute
/// has a real directory to remove. Mirrors the seeding pattern in
/// `tests/reset_hard.rs`.
fn seed_completed_issue(
    db_path: &Path,
    repo_root: &Path,
    tracker_issue_number: u64,
) -> Result<String> {
    let issue_number_i64 = i64::try_from(tracker_issue_number)
        .map_err(|_| anyhow!("issue_number {tracker_issue_number} does not fit in i64"))?;
    let feature_name = format!("issue-{tracker_issue_number}");
    let worktree_path = repo_root.join(".cupola/worktrees").join(&feature_name);
    let worktree_path_str = worktree_path
        .to_str()
        .ok_or_else(|| anyhow!("worktree path is not UTF-8"))?
        .to_owned();

    let conn = Connection::open(db_path)?;
    conn.execute(
        "INSERT INTO issues (
            tracker_issue_number, state, feature_name, weight,
            worktree_path, init_failure_count, last_init_error,
            run_generation, ci_fix_count,
            frozen_issue_title, frozen_issue_body, frozen_issue_labels_json,
            created_at, updated_at
         ) VALUES (?1, 'Completed', ?2, 'medium', ?3, 0, NULL,
                   0, 0, '', '', '[]', ?4, ?4)",
        params![
            issue_number_i64,
            feature_name,
            worktree_path_str,
            "2026-05-11T00:00:00Z",
        ],
    )?;

    // Create the worktree on disk so `git worktree remove --force`
    // sees a real worktree to clean up. A `git worktree add` against
    // the test repo's main branch produces the same directory shape
    // a successful Init would leave behind.
    let branch = format!("cupola/{feature_name}/main");
    git(
        repo_root,
        &["worktree", "add", "-b", &branch, &worktree_path_str, "main"],
    )?;

    Ok(worktree_path_str)
}

#[derive(Debug, PartialEq, Eq)]
struct CompletedColumns {
    state: String,
    worktree_path: Option<String>,
}

fn read_completed_columns(db_path: &Path, tracker_issue_number: u64) -> Result<CompletedColumns> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, worktree_path FROM issues WHERE tracker_issue_number = ?1",
        rusqlite::params![i64::try_from(tracker_issue_number)?],
        |row| {
            Ok(CompletedColumns {
                state: row.get(0)?,
                worktree_path: row.get(1)?,
            })
        },
    )?;
    Ok(row)
}

/// Primary acceptance-criteria verification per issue #124:
///
/// > cycle integration test: `Completed` state の issue が cycle 内で
/// > `close_issue` を呼ぶことを確認。
///
/// Setup: seed a `Completed` issue whose `worktree_path` is populated
/// and whose corresponding worktree exists on disk; have the tracker
/// still report the issue as open so `decide_completed` emits both
/// `CloseIssue` and `CleanupWorktree`. After one cycle:
///
/// 1. `tracker.close_issue` was invoked once with the seeded issue
///    number.
/// 2. The worktree directory is gone from disk.
/// 3. The DB row's `worktree_path` column is NULL (so the next cycle
///    will not re-emit `CleanupWorktree`).
/// 4. The persisted `state` is still `Completed`.
#[tokio::test]
async fn cycle_dispatches_close_issue_and_cleanup_for_completed_issue() -> TestResult {
    let tmp = TempDir::new()?;
    let repo_root = tmp.path();
    init_repo_with_main_commit(repo_root)?;

    let db_path = repo_root.join(".cupola").join("cupola.db");
    let issue_repo = Arc::new(SqliteIssueRepository::new(bootstrap(&db_path)?));
    let snapshot_repo = Arc::new(SqliteTrustedReviewSnapshotRepository::new(bootstrap(
        &db_path,
    )?));

    let tracker_issue_number = 333u64;
    let worktree_path_str = seed_completed_issue(&db_path, repo_root, tracker_issue_number)?;

    // Sanity: the worktree exists on disk before the cycle, so the
    // post-cycle "must not exist" assertion has something to compare
    // against.
    assert!(
        Path::new(&worktree_path_str).is_dir(),
        "test seed must create the worktree directory at {worktree_path_str}",
    );

    let tracker = Arc::new(RecordingTracker::new(vec![open_record(
        tracker_issue_number,
    )]));
    let worktree = Arc::new(GitCli::new(repo_root));

    let deps = CycleDeps {
        tracker: tracker.clone(),
        issue_repo: issue_repo.clone(),
        process_run_repo: Arc::new(PanickingProcessRunRepository),
        snapshot_repo,
        worktree,
        config: Arc::new(build_test_config()),
        pool: Arc::new(tokio::sync::Mutex::new(RunnerPool::new(Vec::new()))),
        repo_root: Arc::new(repo_root.to_path_buf()),
    };

    cycle(&deps).await?;

    // === Tracker close was invoked exactly once === — pins the
    // dispatch arm of the new `TrackerAction::CloseIssue` variant.
    assert_eq!(
        tracker.close_issue_calls()?,
        vec![tracker_issue_number],
        "decide_completed must drive Execute through tracker.close_issue exactly once",
    );

    // === Worktree directory is gone === — pins the disk side of
    // the new `GitAction::CleanupWorktree` variant.
    assert!(
        !Path::new(&worktree_path_str).exists(),
        "cycle must have removed the worktree directory at {worktree_path_str}",
    );

    // === DB row's worktree_path is NULL and state stays Completed
    // === — pins the deferred persistence write that follows
    // `CleanupWorktree`. Without the clear, the next cycle would
    // re-emit `CleanupWorktree` against a path that no longer exists,
    // burning best-effort retries on a no-op.
    let after = read_completed_columns(&db_path, tracker_issue_number)?;
    assert_eq!(
        after,
        CompletedColumns {
            state: "Completed".into(),
            worktree_path: None,
        },
        "after the cycle, the Completed row must have its worktree_path cleared and \
         its state unchanged; observed: {after:?}",
    );

    Ok(())
}

/// Tracker idempotency in steady state: when the tracker has already
/// observed the issue closed, Discover sees the issue absent from the
/// open set, Collect emits `IssueSnapshot::Closed`, and
/// `decide_completed` skips the `CloseIssue` emission. The
/// `CleanupWorktree` emission is independent — it still fires while
/// `worktree_path` remains populated. This pins the cell-3 spec row
/// (closed tracker → no `CloseIssue`) end-to-end alongside the
/// happy-path test above.
#[tokio::test]
async fn cycle_skips_close_issue_when_tracker_already_closed() -> TestResult {
    let tmp = TempDir::new()?;
    let repo_root = tmp.path();
    init_repo_with_main_commit(repo_root)?;

    let db_path = repo_root.join(".cupola").join("cupola.db");
    let issue_repo = Arc::new(SqliteIssueRepository::new(bootstrap(&db_path)?));
    let snapshot_repo = Arc::new(SqliteTrustedReviewSnapshotRepository::new(bootstrap(
        &db_path,
    )?));

    let tracker_issue_number = 444u64;
    let worktree_path_str = seed_completed_issue(&db_path, repo_root, tracker_issue_number)?;

    // Tracker reports the issue as closed by returning an empty
    // open-set: Discover skips it, Collect maps the missing entry to
    // `IssueSnapshot::Closed`, and `decide_completed` skips the
    // `CloseIssue` action.
    let tracker = Arc::new(RecordingTracker::new(Vec::new()));
    let worktree = Arc::new(GitCli::new(repo_root));

    let deps = CycleDeps {
        tracker: tracker.clone(),
        issue_repo: issue_repo.clone(),
        process_run_repo: Arc::new(PanickingProcessRunRepository),
        snapshot_repo,
        worktree,
        config: Arc::new(build_test_config()),
        pool: Arc::new(tokio::sync::Mutex::new(RunnerPool::new(Vec::new()))),
        repo_root: Arc::new(repo_root.to_path_buf()),
    };

    cycle(&deps).await?;

    // close_issue must NOT have been called: the tracker already
    // shows the issue as closed.
    assert!(
        tracker.close_issue_calls()?.is_empty(),
        "decide_completed must not emit CloseIssue when the tracker already reports closed",
    );

    // CleanupWorktree must still have run — `worktree_path` was
    // populated, so the persistent action fires regardless of the
    // tracker-side status.
    assert!(
        !Path::new(&worktree_path_str).exists(),
        "CleanupWorktree must run even when CloseIssue is skipped",
    );
    let after = read_completed_columns(&db_path, tracker_issue_number)?;
    assert_eq!(after.worktree_path, None);
    assert_eq!(after.state, "Completed");

    Ok(())
}
