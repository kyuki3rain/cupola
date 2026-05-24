//! Integration test for issue #123 — `execute_local_actions` success
//! path through the public `application::execute` surface.
//!
//! Pins the contract that
//! `execute::execute_local_actions(LocalAction::InitializeWorkspace)` runs
//! `application::workspace::initialize_workspace` end-to-end against a real
//! `GitCli` adapter and then drives `IssueRepository::record_init_success`
//! with the resulting worktree path. The two side effects are observed
//! directly:
//!
//! 1. `initialize_workspace` actually created the worktree directory and
//!    the per-feature spec scaffold on disk.
//! 2. `record_init_success` was called for the seeded `Idle` row, with a
//!    worktree path equal to `{repo_root}/.cupola/worktrees/{feature_name}`.
//!
//! `tests/init_success_persistence.rs` already pins the SQLite write set
//! `record_init_success` produces; this file owns the *Execute dispatch*
//! contract — that the new `execute_local_actions` actually reaches both
//! the use case and the persistence write, in that order, with no stub
//! adapters in between.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use anyhow::Result;
use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::application::execute;
use cupola::application::port::issue_repository::{
    IssueListingRow, IssueRepository, LatestPrNumbers,
};
use cupola::domain::decision::{LocalAction, MetadataUpdates};
use cupola::domain::issue::Issue;
use cupola::domain::state::State;
use cupola::domain::tracker::OpenIssueRecord;
use tempfile::TempDir;

type TestResult = Result<()>;

/// Recording `IssueRepository` over the surfaces
/// `execute_local_actions` reaches today (`record_init_success` on the
/// happy path). Every other method panics so a future regression that
/// re-routed Execute through, say, `apply_persist_writes` would surface
/// here rather than be silently observed.
struct RecordingIssueRepo {
    record_init_success_calls: Mutex<Vec<(u64, PathBuf)>>,
    record_init_failure_calls: Mutex<Vec<(u64, String)>>,
}

impl RecordingIssueRepo {
    fn new() -> Self {
        Self {
            record_init_success_calls: Mutex::new(Vec::new()),
            record_init_failure_calls: Mutex::new(Vec::new()),
        }
    }

    fn success_calls(&self) -> Vec<(u64, PathBuf)> {
        self.record_init_success_calls
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    fn failure_calls(&self) -> Vec<(u64, String)> {
        self.record_init_failure_calls
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

impl IssueRepository for RecordingIssueRepo {
    fn insert_idle_if_absent(&self, _record: &OpenIssueRecord) -> Result<bool> {
        panic!("RecordingIssueRepo::insert_idle_if_absent must not be reached");
    }

    fn list_active_issues(&self) -> Result<Vec<IssueListingRow>> {
        panic!("RecordingIssueRepo::list_active_issues must not be reached");
    }

    fn list_all_issue_rows(&self) -> Result<Vec<IssueListingRow>> {
        panic!("RecordingIssueRepo::list_all_issue_rows must not be reached");
    }

    fn list_issues_for_decide(&self) -> Result<Vec<Issue>> {
        panic!("RecordingIssueRepo::list_issues_for_decide must not be reached");
    }

    fn read_issue_for_decide(&self, _tracker_issue_number: u64) -> Result<Option<Issue>> {
        panic!("RecordingIssueRepo::read_issue_for_decide must not be reached");
    }

    fn record_init_success(&self, tracker_issue_number: u64, worktree_path: &Path) -> Result<()> {
        if let Ok(mut guard) = self.record_init_success_calls.lock() {
            guard.push((tracker_issue_number, worktree_path.to_path_buf()));
        }
        Ok(())
    }

    fn record_init_failure(&self, tracker_issue_number: u64, error_message: &str) -> Result<()> {
        if let Ok(mut guard) = self.record_init_failure_calls.lock() {
            guard.push((tracker_issue_number, error_message.to_string()));
        }
        Ok(())
    }

    fn apply_persist_writes(
        &self,
        _tracker_issue_number: u64,
        _state: State,
        _metadata_updates: &MetadataUpdates,
    ) -> Result<()> {
        panic!("RecordingIssueRepo::apply_persist_writes must not be reached");
    }

    fn find_state_by_tracker_issue_number(
        &self,
        _tracker_issue_number: u64,
    ) -> Result<Option<State>> {
        panic!("RecordingIssueRepo::find_state_by_tracker_issue_number must not be reached");
    }

    fn find_state_by_issue_id(&self, _issue_id: i64) -> Result<Option<State>> {
        panic!("RecordingIssueRepo::find_state_by_issue_id must not be reached");
    }

    fn soft_reset_to_idle(&self, _tracker_issue_number: u64) -> Result<bool> {
        panic!("RecordingIssueRepo::soft_reset_to_idle must not be reached");
    }

    fn find_worktree_path(&self, _tracker_issue_number: u64) -> Result<Option<PathBuf>> {
        panic!("RecordingIssueRepo::find_worktree_path must not be reached");
    }

    fn find_feature_name(&self, _tracker_issue_number: u64) -> Result<Option<String>> {
        panic!("RecordingIssueRepo::find_feature_name must not be reached");
    }

    fn find_pr_numbers_for_issue(&self, _tracker_issue_number: u64) -> Result<Vec<u64>> {
        panic!("RecordingIssueRepo::find_pr_numbers_for_issue must not be reached");
    }

    fn find_latest_pr_numbers(&self, _tracker_issue_number: u64) -> Result<LatestPrNumbers> {
        panic!("RecordingIssueRepo::find_latest_pr_numbers must not be reached");
    }

    fn clear_hard_reset_artifacts(&self, _tracker_issue_number: u64) -> Result<()> {
        panic!("RecordingIssueRepo::clear_hard_reset_artifacts must not be reached");
    }

    fn clear_worktree_path(&self, _tracker_issue_number: u64) -> Result<()> {
        panic!("RecordingIssueRepo::clear_worktree_path must not be reached");
    }
}

/// Set up a fresh repo whose initial branch is `main` and whose first
/// commit gives `main` a real ref to point at. Mirrors the helper in
/// `tests/initialize_workspace.rs` so a future regression in
/// `git init` defaults does not make this test environment-dependent.
///
/// Also creates a bare repo at `remote` and wires it as `origin` so
/// `initialize_workspace`'s push of `cupola/{feature}/main` (issue
/// #230) has a target.
fn init_repo_with_main_commit(repo: &Path, remote: &Path) -> TestResult {
    let parent = remote
        .parent()
        .ok_or_else(|| anyhow::anyhow!("bare path {} has no parent", remote.display()))?;
    git(
        parent,
        &[
            "init",
            "--bare",
            "--initial-branch=main",
            remote
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("non-UTF-8 bare path {}", remote.display()))?,
        ],
    )?;

    git(repo, &["init", "--quiet"])?;
    git(repo, &["symbolic-ref", "HEAD", "refs/heads/main"])?;
    git(repo, &["config", "user.email", "test@example.com"])?;
    git(repo, &["config", "user.name", "Test"])?;
    git(
        repo,
        &[
            "remote",
            "add",
            "origin",
            remote
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("non-UTF-8 remote path {}", remote.display()))?,
        ],
    )?;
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

fn idle_uninitialized_issue(tracker_issue_number: u64) -> Issue {
    Issue::new(
        State::Idle,
        None,
        0,
        format!("issue-{tracker_issue_number}"),
    )
    .with_tracker_issue_number(tracker_issue_number)
}

/// Primary verification: dispatching
/// `LocalAction::InitializeWorkspace` through `execute_local_actions`
/// runs the workspace use case end-to-end against a real `GitCli`
/// adapter and then drives `record_init_success` with the resulting
/// worktree path.
#[tokio::test]
async fn execute_local_actions_runs_initialize_workspace_then_records_success() -> TestResult {
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    let repo_root_buf = tmp.path().join("repo");
    std::fs::create_dir(&repo_root_buf)?;
    init_repo_with_main_commit(&repo_root_buf, &remote)?;
    let repo_root = repo_root_buf.as_path();

    let cli = GitCli::new(repo_root);
    let issue_repo = RecordingIssueRepo::new();
    let tracker_issue_number = 7u64;
    let issue = idle_uninitialized_issue(tracker_issue_number);
    let actions = vec![LocalAction::InitializeWorkspace];

    execute::execute_local_actions(&cli, &issue_repo, repo_root, "main", &issue, &actions).await?;

    // === Workspace use case ran end-to-end === — the worktree
    // directory and its in-worktree spec scaffold both exist on disk.
    // Asserting on the directory layout (rather than on a mock) is the
    // contract `execute_local_actions` actually owns — the use case's
    // own integration test
    // (`tests/initialize_workspace.rs::initialize_workspace_succeeds`)
    // already pins the deeper structural expectations; here we only
    // need to prove that Execute reached the use case.
    let expected_worktree = repo_root.join(".cupola/worktrees/issue-7");
    assert!(
        expected_worktree.is_dir(),
        "execute_local_actions must have created the worktree directory at {}",
        expected_worktree.display(),
    );
    assert!(
        expected_worktree
            .join(".cupola/specs/issue-7/spec.json")
            .is_file(),
        "execute_local_actions must have scaffolded the per-feature spec.json",
    );

    // === Persistence write reached === — `record_init_success` was
    // called exactly once with the freshly created worktree path. The
    // path round-trip is what proves the dispatch hand-off (Decide
    // pure-output → use-case outcome → persistence write) lined up,
    // which would silently break if someone re-routed the call
    // through `apply_persist_writes` or skipped the write entirely.
    let success_calls = issue_repo.success_calls();
    assert_eq!(
        success_calls,
        vec![(tracker_issue_number, expected_worktree.clone())],
        "record_init_success must run exactly once on the success path with the \
         freshly created worktree path",
    );
    assert!(
        issue_repo.failure_calls().is_empty(),
        "record_init_failure must NOT run on the success path",
    );

    Ok(())
}

/// Boundary: an empty `local_actions` slice must be a no-op against
/// both the use case and the persistence write. Without this guard a
/// future regression that called `record_init_success` unconditionally
/// (e.g. as a "default success" fallback) would silently fire writes
/// for every issue per cycle.
#[tokio::test]
async fn execute_local_actions_with_empty_actions_is_a_no_op() -> TestResult {
    let tmp = TempDir::new()?;
    let repo_root = tmp.path();
    // No `git init` here — if the function reached the worktree
    // adapter at all, `git worktree add` would fail and surface as
    // `Err`. The empty-actions path must short-circuit before any
    // real work.

    let cli = GitCli::new(repo_root);
    let issue_repo = RecordingIssueRepo::new();
    let issue = idle_uninitialized_issue(99);

    execute::execute_local_actions(&cli, &issue_repo, repo_root, "main", &issue, &[]).await?;

    assert!(
        issue_repo.success_calls().is_empty(),
        "record_init_success must NOT run when no LocalAction is emitted",
    );
    assert!(
        issue_repo.failure_calls().is_empty(),
        "record_init_failure must NOT run when no LocalAction is emitted",
    );
    assert!(
        !repo_root.join(".cupola/worktrees/issue-99").exists(),
        "no worktree directory must be created for an empty-actions dispatch",
    );

    Ok(())
}
