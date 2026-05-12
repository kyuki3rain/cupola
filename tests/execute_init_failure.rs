//! Integration test for issue #123 — `execute_local_actions` failure
//! path through the public `application::execute` surface.
//!
//! Pins two contracts that
//! `tests/init_failure_persistence.rs` does not own:
//!
//! 1. The Execute dispatch must call `record_init_failure` for the seeded
//!    `Idle` row when `initialize_workspace` errors. The persistence
//!    semantics (`init_failure_count += 1`, `last_init_error` SET) are
//!    already pinned by `tests/init_failure_persistence.rs`; here we only
//!    care that Execute reached the failure-side write at all and that
//!    the captured error message rode through.
//!
//! 2. The chain is **fail-fast** per `docs/architecture/decision.md`'s
//!    "Fail-fast vs best-effort" table: a second action sequenced after
//!    the failed `InitializeWorkspace` in the same `local_actions` slice
//!    must NOT run, and the function must propagate `Err`. Without this
//!    boundary an Execute regression that swallowed the failure (or
//!    short-circuited only the in-failure action while running the next
//!    one) would let downstream `tracker_actions` / `spawn` /
//!    `post_processing` chains run against a half-initialized issue.
//!
//! The git failure is induced by passing a `start_point` that does not
//! resolve to any ref in the freshly-initialised repository — same
//! technique `tests/init_failure_persistence.rs` uses, so the captured
//! error here is the same shape Execute will route into the persistence
//! path in production.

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
/// `execute_local_actions` reaches today (`record_init_failure` on the
/// failure path). Every other method panics so a future regression that
/// re-routed Execute through, say, `apply_persist_writes` or
/// `update_state` would surface here loudly.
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

    fn update_state(&self, _tracker_issue_number: u64, _state: State) -> Result<()> {
        panic!("RecordingIssueRepo::update_state must not be reached");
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
/// commit gives `main` a real ref to point at — enough for `git
/// worktree add` to fail at *ref resolution* rather than at "this is
/// not a git repo at all" parsing, which is the failure mode the
/// production path will encounter.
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

fn idle_uninitialized_issue(tracker_issue_number: u64) -> Issue {
    Issue::new(
        State::Idle,
        None,
        0,
        format!("issue-{tracker_issue_number}"),
    )
    .with_tracker_issue_number(tracker_issue_number)
}

/// Primary verification: a failed `InitializeWorkspace` records the
/// failure-side write through `record_init_failure` and propagates the
/// error so the dispatcher can stop the rest of this issue's chains.
#[tokio::test]
async fn execute_local_actions_records_failure_and_propagates_err() -> TestResult {
    let tmp = TempDir::new()?;
    let repo_root = tmp.path();
    init_repo_with_main_commit(repo_root)?;

    let cli = GitCli::new(repo_root);
    let issue_repo = RecordingIssueRepo::new();
    let tracker_issue_number = 11u64;
    let issue = idle_uninitialized_issue(tracker_issue_number);
    let actions = vec![LocalAction::InitializeWorkspace];

    // Force git failure by aiming the worktree at a `start_point` that
    // does not resolve to any ref in this fresh repo — same technique
    // `tests/init_failure_persistence.rs` uses, so the captured error
    // is the shape Execute will see in production.
    let bogus_start_point = "this-ref-does-not-exist";

    let result = execute::execute_local_actions(
        &cli,
        &issue_repo,
        repo_root,
        bogus_start_point,
        &issue,
        &actions,
    )
    .await;

    let Err(error) = result else {
        panic!(
            "fail-fast contract: a failed InitializeWorkspace must propagate as Err \
             so the per-issue dispatcher can stop the remaining chains; got Ok",
        );
    };

    // === record_init_failure was called === — exactly once for this
    // issue, with a non-empty error message that mentions the
    // tracker-side issue number context. The persistence semantics
    // (the `+= 1` increment, the `last_init_error` SET) are pinned by
    // `tests/init_failure_persistence.rs`; here we only care that
    // Execute reached the write surface with the captured error
    // string.
    let failure_calls = issue_repo.failure_calls();
    assert_eq!(
        failure_calls.len(),
        1,
        "record_init_failure must run exactly once on the failure path; \
         observed: {failure_calls:?}",
    );
    let (recorded_issue_number, recorded_error) = &failure_calls[0];
    assert_eq!(*recorded_issue_number, tracker_issue_number);
    assert!(
        !recorded_error.is_empty(),
        "the persisted error message must not be empty; observed: {recorded_error:?}",
    );

    // === record_init_success must NOT run === — without this guard a
    // future regression that wrote *both* sides on a failed init
    // would silently flip the row's `worktree_path` to a partial
    // worktree directory.
    assert!(
        issue_repo.success_calls().is_empty(),
        "record_init_success must NOT run on the failure path; observed: {:?}",
        issue_repo.success_calls(),
    );

    // === The propagated Err carries enough context to debug ===  the
    // top-level message names the issue number so the cycle's
    // per-issue isolation log line surfaces a meaningful root cause.
    let error_message = format!("{error:#}");
    assert!(
        error_message.contains(&tracker_issue_number.to_string()),
        "propagated Err must mention the tracker issue number for log triage; \
         got: {error_message}",
    );

    Ok(())
}

/// Boundary: a second action sequenced after the failed
/// `InitializeWorkspace` in the same `local_actions` slice must NOT
/// run. Without this guard a future regression that short-circuited
/// only the failed action — but kept iterating — would let downstream
/// local actions run against a half-initialized issue.
///
/// Today `LocalAction` only has the one variant, so the test
/// constructs the boundary by sequencing two `InitializeWorkspace`
/// actions: the first errors, and the second must not be attempted.
/// If a second `InitializeWorkspace` *had* run, it would error too
/// and surface as a *second* `record_init_failure` call — which is
/// precisely the regression mode this assertion rules out.
#[tokio::test]
async fn execute_local_actions_skips_remaining_actions_after_init_failure() -> TestResult {
    let tmp = TempDir::new()?;
    let repo_root = tmp.path();
    init_repo_with_main_commit(repo_root)?;

    let cli = GitCli::new(repo_root);
    let issue_repo = RecordingIssueRepo::new();
    let tracker_issue_number = 13u64;
    let issue = idle_uninitialized_issue(tracker_issue_number);
    let actions = vec![
        LocalAction::InitializeWorkspace,
        LocalAction::InitializeWorkspace,
    ];

    let result = execute::execute_local_actions(
        &cli,
        &issue_repo,
        repo_root,
        "this-ref-does-not-exist",
        &issue,
        &actions,
    )
    .await;
    assert!(
        result.is_err(),
        "fail-fast contract: a failed InitializeWorkspace must propagate as Err",
    );

    let failure_calls = issue_repo.failure_calls();
    assert_eq!(
        failure_calls.len(),
        1,
        "fail-fast contract: only the first action's failure must be recorded; \
         the second action must NOT run. Observed {} calls: {failure_calls:?}",
        failure_calls.len(),
    );

    Ok(())
}
