//! Integration test for T6.1 — `Push` post-processing.
//!
//! Primary verification per `docs/tasks.md`:
//!
//! - T6.1 (`Integration` against temp git repo / fake remote): one
//!   `Push { run_id, branch }` post-processing action causes the configured
//!   `origin` remote to receive the branch tip from the worktree directory.
//!   Fail-fast semantics are exercised via a second test that asserts a
//!   pushless remote configuration surfaces as `Err`, halting the chain
//!   before any subsequent action would run.
//!
//! The use case is exercised through the public `execute_post_processing`
//! entry point with a real `GitCli` adapter, mirroring the pattern used in
//! `tests/initialize_workspace.rs`. A bare repository on the local
//! filesystem stands in for the GitHub remote so the test stays
//! self-contained and offline.

use std::path::Path;
use std::process::Command;

use anyhow::Result;
use async_trait::async_trait;

use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::application::execute::execute_post_processing;
use cupola::application::port::tracker::Tracker;
use cupola::domain::decision::PostProcessingAction;
use cupola::domain::tracker::{CreatePrRequest, LabelActorCtx, OpenIssueRecord, TrustOutcome};
use tempfile::TempDir;

#[path = "common/mod.rs"]
mod common;
use common::PanickingProcessRunRepo;

type TestResult = Result<(), Box<dyn std::error::Error>>;

/// `Tracker` stub for tests that exercise only the `Push` arm of
/// `execute_post_processing`. Every method panics so an unintended call
/// (e.g. a regression that tries to run `CreatePr` from a list that
/// should have been Push-only) surfaces loudly rather than as a silently
/// swallowed Ok.
struct UnusedTracker;

#[async_trait]
impl Tracker for UnusedTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        panic!("UnusedTracker::list_open_issues must not be called from a Push-only test");
    }
    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        panic!("UnusedTracker::check_label_actor must not be called from a Push-only test");
    }
    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("UnusedTracker::create_or_find_pr must not be called from a Push-only test");
    }
    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        panic!("UnusedTracker::remove_label must not be called from a Push-only test");
    }
}

/// Convert a path argument to `&str` or fail the surrounding test cleanly.
/// Centralised because the temp-dir paths used here are guaranteed to be
/// UTF-8 on the systems CI runs on, but `.expect()` on `Option` trips the
/// `clippy::expect_used` lint enabled for `--all-targets`.
fn path_str(path: &Path) -> Result<&str, Box<dyn std::error::Error>> {
    path.to_str()
        .ok_or_else(|| format!("test setup: non-UTF-8 path {}", path.display()).into())
}

/// Initialize a bare repo at `path` with `main` as the default branch so the
/// test does not depend on the developer's `init.defaultBranch` config.
fn init_bare_remote(path: &Path) -> TestResult {
    let parent = path
        .parent()
        .ok_or_else(|| format!("test setup: bare path {} has no parent", path.display()))?;
    git(
        parent,
        &["init", "--bare", "--initial-branch=main", path_str(path)?],
    )?;
    Ok(())
}

/// Initialize a working repo, point `origin` at `remote`, and commit one
/// file on `main` so subsequent worktree branches have history to share.
fn init_repo_with_origin(repo: &Path, remote: &Path) -> TestResult {
    git(repo, &["init", "--quiet"])?;
    git(repo, &["symbolic-ref", "HEAD", "refs/heads/main"])?;
    git(repo, &["config", "user.email", "test@example.com"])?;
    git(repo, &["config", "user.name", "Test"])?;
    git(repo, &["remote", "add", "origin", path_str(remote)?])?;
    std::fs::write(repo.join("README.md"), "test repo\n")?;
    git(repo, &["add", "README.md"])?;
    git(repo, &["commit", "--quiet", "-m", "initial"])?;
    Ok(())
}

fn git(dir: &Path, args: &[&str]) -> TestResult {
    let output = Command::new("git").args(args).current_dir(dir).output()?;
    if !output.status.success() {
        return Err(format!(
            "git {} failed ({}): {}",
            args.join(" "),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        )
        .into());
    }
    Ok(())
}

fn git_stdout(dir: &Path, args: &[&str]) -> Result<String, Box<dyn std::error::Error>> {
    let output = Command::new("git").args(args).current_dir(dir).output()?;
    if !output.status.success() {
        return Err(format!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        )
        .into());
    }
    Ok(String::from_utf8(output.stdout)?)
}

/// Primary T6.1 verification: a single `Push` post-processing action against
/// a worktree branch with one fresh commit must leave that branch present on
/// the configured `origin` remote, pointing at the same commit the worktree
/// HEAD does.
#[tokio::test]
async fn push_post_processing_publishes_worktree_branch_to_origin() -> TestResult {
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    init_bare_remote(&remote)?;

    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    init_repo_with_origin(&repo, &remote)?;

    // Use the same worktree+branch shape as the design phase will at
    // runtime (`cupola/{feature}/design`). The branch must carry a real
    // commit that does not yet exist on `origin` so the assertion below
    // can compare local vs remote SHAs.
    let wt_path = repo.join(".cupola").join("worktrees").join("issue-7");
    let branch = "cupola/issue-7/design";
    git(
        &repo,
        &["worktree", "add", "-b", branch, path_str(&wt_path)?, "main"],
    )?;
    std::fs::write(wt_path.join("design.md"), "# Design\n\nfirst draft\n")?;
    git(&wt_path, &["add", "design.md"])?;
    git(&wt_path, &["commit", "--quiet", "-m", "first draft"])?;
    let local_sha = git_stdout(&wt_path, &["rev-parse", "HEAD"])?
        .trim()
        .to_string();

    let cli = GitCli::new(&repo);
    let actions = [PostProcessingAction::Push {
        run_id: 1,
        branch: branch.to_string(),
    }];

    let tracker = UnusedTracker;
    execute_post_processing(&cli, &tracker, &PanickingProcessRunRepo, &wt_path, &actions).await?;

    // The bare remote must now resolve the pushed branch to the same SHA
    // the worktree's HEAD points at. Comparing the SHA (rather than just
    // asserting the ref exists) guards against a regression that pushes an
    // empty ref or a stale tip.
    let remote_sha = git_stdout(&remote, &["rev-parse", &format!("refs/heads/{branch}")])?
        .trim()
        .to_string();
    assert_eq!(
        remote_sha, local_sha,
        "remote {branch} must point at the worktree HEAD after push",
    );

    Ok(())
}

/// Fail-fast semantics: a `Push` whose remote is unreachable must surface as
/// `Err` so the per-issue Execute path stops the chain before any
/// subsequent action (e.g. `CreatePr`) runs. Per
/// `docs/architecture/polling-loop.md`'s "Failure isolation" table:
/// "Execute fail-fast post-processing fails | Stop that chain;
/// `acted_on_output` stays false; retry next cycle".
#[tokio::test]
async fn push_post_processing_returns_err_when_push_fails() -> TestResult {
    let tmp = TempDir::new()?;

    // Point `origin` at a path that does not exist so `git push` cannot
    // possibly succeed. This is the simplest way to provoke a fail-fast
    // scenario without depending on network state.
    let bogus_remote = tmp.path().join("does-not-exist.git");

    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    init_repo_with_origin(&repo, &bogus_remote)?;

    let wt_path = repo.join(".cupola").join("worktrees").join("issue-7");
    let branch = "cupola/issue-7/design";
    git(
        &repo,
        &["worktree", "add", "-b", branch, path_str(&wt_path)?, "main"],
    )?;
    std::fs::write(wt_path.join("design.md"), "# Design\n")?;
    git(&wt_path, &["add", "design.md"])?;
    git(&wt_path, &["commit", "--quiet", "-m", "draft"])?;

    let cli = GitCli::new(&repo);
    let actions = [PostProcessingAction::Push {
        run_id: 1,
        branch: branch.to_string(),
    }];

    let tracker = UnusedTracker;
    let result =
        execute_post_processing(&cli, &tracker, &PanickingProcessRunRepo, &wt_path, &actions).await;

    assert!(
        result.is_err(),
        "fail-fast contract: push against an unreachable remote must \
         return Err so Execute stops the post_processing chain",
    );

    Ok(())
}

/// Issue #228 regression guard. The `Push` arm must auto-commit any
/// uncommitted worktree changes before pushing — real-`claude` Design
/// runs leave their `.cupola/specs/...` output untracked, and without
/// the auto-commit the published branch is identical to its base, so
/// the follow-on `gh pr create` fails with "no commits between base
/// and head" and the issue stalls in `DesignRunning` until the polling
/// assertion times out (the original S05 failure post #227).
///
/// The fixture writes an untracked file to a worktree whose branch is
/// at the same commit as `main`, runs `Push` via
/// `execute_post_processing`, and asserts the remote tip advanced
/// past `main` (i.e. a real commit landed) and that the bare repo
/// holds the staged file's content.
#[tokio::test]
async fn push_post_processing_auto_commits_uncommitted_worktree_changes() -> TestResult {
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    init_bare_remote(&remote)?;

    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    init_repo_with_origin(&repo, &remote)?;
    let main_sha = git_stdout(&repo, &["rev-parse", "HEAD"])?
        .trim()
        .to_string();

    let wt_path = repo.join(".cupola").join("worktrees").join("issue-9");
    let branch = "cupola/issue-9/design";
    git(
        &repo,
        &["worktree", "add", "-b", branch, path_str(&wt_path)?, "main"],
    )?;
    // Simulate the agent's behaviour: writes a spec file but never
    // commits it. `requirements.md` stands in for the real
    // `.cupola/specs/issue-N/...` payload.
    std::fs::create_dir_all(wt_path.join(".cupola").join("specs").join("issue-9"))?;
    std::fs::write(
        wt_path
            .join(".cupola")
            .join("specs")
            .join("issue-9")
            .join("requirements.md"),
        "# Requirements\n\nGenerated by agent, not committed.\n",
    )?;
    // Sanity check: branch tip is still at main, nothing is committed.
    let pre_sha = git_stdout(&wt_path, &["rev-parse", "HEAD"])?
        .trim()
        .to_string();
    assert_eq!(
        pre_sha, main_sha,
        "test setup: branch should still point at main before Push runs",
    );

    let cli = GitCli::new(&repo);
    let actions = [PostProcessingAction::Push {
        run_id: 9,
        branch: branch.to_string(),
    }];
    let tracker = UnusedTracker;
    execute_post_processing(&cli, &tracker, &PanickingProcessRunRepo, &wt_path, &actions).await?;

    // The auto-commit must have produced a new commit on the branch.
    let local_sha = git_stdout(&wt_path, &["rev-parse", "HEAD"])?
        .trim()
        .to_string();
    assert_ne!(
        local_sha, main_sha,
        "auto-commit must produce a new commit on the design branch \
         so `gh pr create` has a non-empty diff against base",
    );

    // And the bare remote must have received that commit.
    let remote_sha = git_stdout(&remote, &["rev-parse", &format!("refs/heads/{branch}")])?
        .trim()
        .to_string();
    assert_eq!(
        remote_sha, local_sha,
        "remote {branch} must point at the worktree HEAD after the \
         commit-then-push pair",
    );

    // The staged file must be reachable via the remote ref so a
    // future `gh pr create` would see real content in the diff.
    let listed = git_stdout(
        &remote,
        &[
            "ls-tree",
            "-r",
            &format!("refs/heads/{branch}"),
            "--name-only",
        ],
    )?;
    assert!(
        listed
            .lines()
            .any(|l| l == ".cupola/specs/issue-9/requirements.md"),
        "remote ref must carry the auto-committed file; got:\n{listed}",
    );

    Ok(())
}

/// Idempotency guard for issue #228. When the agent (or a prior cycle)
/// already committed every change, the auto-commit step must be a
/// no-op — running it must not add an empty commit on top of the
/// agent's work because that would muddy the design PR's changelog
/// and re-fire every retry the polling loop schedules.
#[tokio::test]
async fn push_post_processing_is_a_noop_when_worktree_is_clean() -> TestResult {
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    init_bare_remote(&remote)?;

    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    init_repo_with_origin(&repo, &remote)?;

    let wt_path = repo.join(".cupola").join("worktrees").join("issue-11");
    let branch = "cupola/issue-11/design";
    git(
        &repo,
        &["worktree", "add", "-b", branch, path_str(&wt_path)?, "main"],
    )?;
    // Agent path: writes + commits its own work. Mirrors the
    // fake_claude_success.sh contract.
    std::fs::write(wt_path.join("design.md"), "# Design\n\nagent committed\n")?;
    git(&wt_path, &["add", "design.md"])?;
    git(&wt_path, &["commit", "--quiet", "-m", "agent commit"])?;
    let agent_sha = git_stdout(&wt_path, &["rev-parse", "HEAD"])?
        .trim()
        .to_string();

    let cli = GitCli::new(&repo);
    let actions = [PostProcessingAction::Push {
        run_id: 11,
        branch: branch.to_string(),
    }];
    let tracker = UnusedTracker;
    execute_post_processing(&cli, &tracker, &PanickingProcessRunRepo, &wt_path, &actions).await?;

    // HEAD must still point at the agent's commit — no Cupola-side
    // empty commit was layered on.
    let after_sha = git_stdout(&wt_path, &["rev-parse", "HEAD"])?
        .trim()
        .to_string();
    assert_eq!(
        after_sha, agent_sha,
        "auto-commit must be a no-op when the worktree is already clean; \
         creating an empty Cupola commit on top would pollute the PR \
         changelog and re-fire on every retry",
    );

    Ok(())
}
