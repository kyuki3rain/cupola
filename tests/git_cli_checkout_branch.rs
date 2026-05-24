//! Integration test for `GitCli::checkout_branch` against a real git
//! repository.
//!
//! Issue #219: `LocalAction::CheckoutBranch` is the primary fix for
//! Impl-phase commits landing on the design branch. The decide-side
//! emission is unit-tested in `src/domain/decide.rs`; this test pins
//! the adapter half of the contract:
//!
//! - `checkout_branch` switches the worktree's HEAD to the requested
//!   branch.
//! - The call is idempotent — calling it twice on the same branch
//!   succeeds and leaves HEAD where it was.
//!
//! Without idempotence the action would error every cycle after the
//! first successful checkout, because Decide re-emits the action
//! defensively from every `decide_impl_running` row that drives an
//! Impl spawn.

use std::path::Path;
use std::process::Command;

use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::workspace;
use tempfile::TempDir;

type TestResult = Result<(), Box<dyn std::error::Error>>;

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

fn current_branch(dir: &Path) -> Result<String, Box<dyn std::error::Error>> {
    Ok(git_stdout(dir, &["rev-parse", "--abbrev-ref", "HEAD"])?
        .trim()
        .to_string())
}

/// Set up a fresh repo with `main` as the initial branch and one
/// commit. Issue #230: also wires a bare repo at `remote` as `origin`
/// so `initialize_workspace`'s push of `cupola/{feature}/main` has a
/// target.
fn init_repo_with_main_commit(repo: &Path, remote: &Path) -> TestResult {
    let parent = remote
        .parent()
        .ok_or_else(|| format!("bare path {} has no parent", remote.display()))?;
    git(
        parent,
        &[
            "init",
            "--bare",
            "--initial-branch=main",
            remote
                .to_str()
                .ok_or_else(|| format!("non-UTF-8 bare path {}", remote.display()))?,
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
                .ok_or_else(|| format!("non-UTF-8 remote path {}", remote.display()))?,
        ],
    )?;
    std::fs::write(repo.join("README.md"), "test repo\n")?;
    git(repo, &["add", "README.md"])?;
    git(repo, &["commit", "--quiet", "-m", "initial"])?;
    Ok(())
}

/// Primary issue #219 verification: after `initialize_workspace` the
/// worktree is on `cupola/{feature}/design`. Calling `checkout_branch`
/// with `cupola/{feature}/main` advances HEAD to the impl branch.
#[test]
fn checkout_branch_switches_worktree_head_to_main_branch() -> TestResult {
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    init_repo_with_main_commit(&repo, &remote)?;

    let cli = GitCli::new(&repo);
    let outcome = workspace::initialize_workspace(&cli, &repo, "issue-7", "main")?;

    assert_eq!(
        current_branch(&outcome.worktree_path)?,
        "cupola/issue-7/design",
        "init must leave the worktree on the design branch",
    );

    cli.checkout_branch(&outcome.worktree_path, "cupola/issue-7/main")?;

    assert_eq!(
        current_branch(&outcome.worktree_path)?,
        "cupola/issue-7/main",
        "checkout_branch must switch HEAD to the requested branch",
    );

    Ok(())
}

/// Idempotence guard: Decide re-emits `CheckoutBranch` every cycle
/// that drives an Impl spawn, so a checkout against the already-current
/// branch must succeed rather than error.
#[test]
fn checkout_branch_is_idempotent_on_already_current_branch() -> TestResult {
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    init_repo_with_main_commit(&repo, &remote)?;

    let cli = GitCli::new(&repo);
    let outcome = workspace::initialize_workspace(&cli, &repo, "issue-7", "main")?;

    // First call: design → main.
    cli.checkout_branch(&outcome.worktree_path, "cupola/issue-7/main")?;
    // Second call: already on main. Must succeed.
    cli.checkout_branch(&outcome.worktree_path, "cupola/issue-7/main")?;

    assert_eq!(
        current_branch(&outcome.worktree_path)?,
        "cupola/issue-7/main",
        "HEAD must stay on the requested branch after a redundant checkout",
    );

    Ok(())
}
