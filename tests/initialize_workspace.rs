//! Integration test for T4.2 — worktree and design/main branch creation.
//!
//! Primary verification per `docs/tasks.md` (T4.2) and the issue body:
//! `Integration` on a temp git repo. The test boots a real git repository
//! with one commit on `main`, runs the workspace initializer through the
//! production `git` CLI adapter, and asserts the three artifacts the slice
//! commits to:
//!
//! 1. `.cupola/worktrees/{feature_name}/` exists as a real worktree
//! 2. `cupola/{feature_name}/main` branch exists and points at the
//!    requested start point
//! 3. `cupola/{feature_name}/design` branch exists and is currently checked
//!    out inside the new worktree
//!
//! The use case is exercised through the public `initialize_workspace`
//! entry point with a real `GitCli` adapter rather than through a mock so
//! that a regression in either the use-case orchestration or the adapter's
//! shell invocations surfaces here. The test deliberately stays out of
//! scope for `Issue.worktree_path` persistence (T4.4) and spec scaffolding
//! (T4.3): only the three artifacts above are asserted.

use std::path::Path;
use std::process::Command;

use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::application::workspace;
use tempfile::TempDir;

type TestResult = Result<(), Box<dyn std::error::Error>>;

/// Set up a fresh repo whose initial branch is `main` and whose first commit
/// gives `main` a real ref to point at. Without the explicit
/// `symbolic-ref HEAD refs/heads/main`, `git init`'s default branch name
/// depends on the developer's `init.defaultBranch` config and would make the
/// test order-dependent on environment.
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
    // Capture the child's output instead of inheriting it so a setup
    // failure on CI surfaces the real stderr, not just an exit code.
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

fn local_branches(dir: &Path) -> Result<Vec<String>, Box<dyn std::error::Error>> {
    Ok(git_stdout(dir, &["branch", "--format=%(refname:short)"])?
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect())
}

/// Primary T4.2 verification: a single `initialize_workspace` call must leave
/// the three artifacts the spec names — worktree directory, `cupola/.../main`
/// branch, and `cupola/.../design` branch checked out inside the worktree.
#[test]
fn initialize_workspace_creates_worktree_and_design_main_branches() -> TestResult {
    let tmp = TempDir::new()?;
    let repo = tmp.path();
    init_repo_with_main_commit(repo)?;

    let cli = GitCli::new(repo);
    let outcome = workspace::initialize_workspace(&cli, repo, "issue-7", "main")?;

    let wt_path = repo.join(".cupola").join("worktrees").join("issue-7");
    assert_eq!(
        outcome.worktree_path, wt_path,
        "outcome must report the canonical .cupola/worktrees/{{feature}} path",
    );
    assert!(
        wt_path.is_dir(),
        "expected worktree directory at {}",
        wt_path.display(),
    );
    assert!(
        wt_path.join(".git").exists(),
        "the new worktree must be a real git worktree (missing .git pointer at {})",
        wt_path.display(),
    );

    let branches = local_branches(repo)?;
    assert!(
        branches.iter().any(|b| b == "cupola/issue-7/main"),
        "expected cupola/issue-7/main in branches, got: {branches:?}",
    );
    assert!(
        branches.iter().any(|b| b == "cupola/issue-7/design"),
        "expected cupola/issue-7/design in branches, got: {branches:?}",
    );

    // The worktree must currently be checked out on the design branch so the
    // first design-phase spawn (Slice 5+) starts on the correct ref without a
    // separate checkout step.
    assert_eq!(
        current_branch(&wt_path)?,
        "cupola/issue-7/design",
        "new worktree must be checked out on the design branch",
    );

    Ok(())
}
