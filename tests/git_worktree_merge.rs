//! Adapter-integration tests for [`GitWorktree::merge`] (issue #254).
//!
//! The ImplFix pre-spawn step relies on `worktree.merge(default_branch)`
//! to either fast-forward the worktree onto the latest `origin/{default}`
//! or leave merge-conflict markers for the fix-skill to resolve. These
//! tests exercise the real `GitCli` adapter against a temp git repo +
//! bare remote pair so a regression in the shell-out (wrong prefix,
//! swallowed exit code, missing context) surfaces here instead of as a
//! silently-stuck `ImplementationReviewWaiting` issue.
//!
//! Three behaviours are pinned:
//!
//! 1. A non-conflicting merge against an already-fetched
//!    `origin/{branch}` returns `Ok(())` and leaves the worktree HEAD
//!    advanced (fast-forward).
//! 2. A merge that genuinely conflicts returns an `Err` whose root
//!    downcasts to [`MergeConflictError`] — the typed sentinel the
//!    cycle dispatcher pattern-matches on to decide "leave markers,
//!    delegate to the agent".
//! 3. The adapter rejects a pre-prefixed `origin/X` branch name with
//!    an error that is **not** a [`MergeConflictError`]. Without this
//!    guard, `git merge origin/origin/main` would fail with exit code
//!    1 — the same code as a real conflict — and the fix-spawn path
//!    would mis-classify the misuse as a conflict (cupola-old issue
//!    #248).

use std::path::Path;
use std::process::Command;

use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::application::port::git_worktree::{GitWorktree, MergeConflictError};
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

/// Build a repo + bare remote pair that mirrors the production layout:
/// `repo` holds the initial commit on `main`, `bare` is wired as
/// `origin` and already has `main` published.
fn init_repo_and_bare_remote(repo: &Path, bare: &Path) -> TestResult {
    let parent = bare
        .parent()
        .ok_or_else(|| format!("bare path {} has no parent", bare.display()))?;
    git(
        parent,
        &[
            "init",
            "--bare",
            "--initial-branch=main",
            bare.to_str()
                .ok_or_else(|| format!("non-UTF-8 bare path {}", bare.display()))?,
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
            bare.to_str()
                .ok_or_else(|| format!("non-UTF-8 bare path {}", bare.display()))?,
        ],
    )?;
    std::fs::write(repo.join("README.md"), "initial\n")?;
    git(repo, &["add", "README.md"])?;
    git(repo, &["commit", "--quiet", "-m", "initial"])?;
    git(repo, &["push", "--quiet", "origin", "main"])?;
    Ok(())
}

/// Happy path: a non-conflicting commit appears on `origin/main` and a
/// `merge("main")` invocation fast-forwards the local feature branch
/// onto it. The worktree's `HEAD` after the call must equal
/// `origin/main`, proving the merge actually applied rather than being
/// silently swallowed.
#[test]
fn merge_fast_forwards_when_origin_advances_without_conflict() -> TestResult {
    let tmp = TempDir::new()?;
    let bare = tmp.path().join("remote.git");
    let repo = tmp.path().join("repo");
    let mover = tmp.path().join("mover");
    std::fs::create_dir(&repo)?;
    std::fs::create_dir(&mover)?;
    init_repo_and_bare_remote(&repo, &bare)?;

    // Cut a feature branch in the primary repo with no further
    // commits — this is what `cupola/{feature}/main` looks like at
    // ImplementationReviewWaiting before the merge.
    git(&repo, &["checkout", "-b", "feature", "--quiet"])?;

    // A second clone pushes an unrelated commit to origin/main so
    // the merge has something to do. Touching a file the feature
    // branch never modified guarantees a clean fast-forward.
    git(
        tmp.path(),
        &[
            "clone",
            "--quiet",
            bare.to_str()
                .ok_or_else(|| format!("non-UTF-8 bare path {}", bare.display()))?,
            mover
                .to_str()
                .ok_or_else(|| format!("non-UTF-8 mover path {}", mover.display()))?,
        ],
    )?;
    git(&mover, &["config", "user.email", "test@example.com"])?;
    git(&mover, &["config", "user.name", "Test"])?;
    std::fs::write(mover.join("CHANGES.md"), "non-conflicting\n")?;
    git(&mover, &["add", "CHANGES.md"])?;
    git(&mover, &["commit", "--quiet", "-m", "non-conflicting"])?;
    git(&mover, &["push", "--quiet", "origin", "main"])?;

    // Bring origin/main current in the primary repo before the
    // adapter runs `merge`.
    git(&repo, &["fetch", "--quiet", "origin"])?;
    let origin_main = git_stdout(&repo, &["rev-parse", "refs/remotes/origin/main"])?
        .trim()
        .to_string();

    let cli = GitCli::new(&repo);
    cli.merge(&repo, "main")?;

    let head_after = git_stdout(&repo, &["rev-parse", "HEAD"])?
        .trim()
        .to_string();
    assert_eq!(
        head_after, origin_main,
        "after merge with no conflicts, HEAD must equal origin/main; \
         got head={head_after} origin/main={origin_main}",
    );
    Ok(())
}

/// Primary conflict guard (mirrors cupola-old's
/// `merge_conflict_returns_err`): when origin/main and the feature
/// branch both modify the same line, `merge` must return an `Err`
/// whose root downcasts to [`MergeConflictError`]. Without this typed
/// sentinel the cycle dispatcher's "expected conflict, delegate to
/// the agent" path would be indistinguishable from a fatal git error.
#[test]
fn merge_returns_typed_conflict_error_when_origin_diverges() -> TestResult {
    let tmp = TempDir::new()?;
    let bare = tmp.path().join("remote.git");
    let repo = tmp.path().join("repo");
    let mover = tmp.path().join("mover");
    std::fs::create_dir(&repo)?;
    std::fs::create_dir(&mover)?;
    init_repo_and_bare_remote(&repo, &bare)?;

    // Commit the feature-side change to `README.md` on a new branch.
    git(&repo, &["checkout", "-b", "feature", "--quiet"])?;
    std::fs::write(repo.join("README.md"), "feature version\n")?;
    git(&repo, &["add", "README.md"])?;
    git(&repo, &["commit", "--quiet", "-m", "feature change"])?;

    // Second clone pushes a *different* version of README.md to
    // origin/main so the next merge cannot fast-forward and cannot
    // auto-resolve.
    git(
        tmp.path(),
        &[
            "clone",
            "--quiet",
            bare.to_str()
                .ok_or_else(|| format!("non-UTF-8 bare path {}", bare.display()))?,
            mover
                .to_str()
                .ok_or_else(|| format!("non-UTF-8 mover path {}", mover.display()))?,
        ],
    )?;
    git(&mover, &["config", "user.email", "test@example.com"])?;
    git(&mover, &["config", "user.name", "Test"])?;
    std::fs::write(mover.join("README.md"), "main version (different)\n")?;
    git(&mover, &["add", "README.md"])?;
    git(&mover, &["commit", "--quiet", "-m", "main change"])?;
    git(&mover, &["push", "--quiet", "origin", "main"])?;

    git(&repo, &["fetch", "--quiet", "origin"])?;

    let cli = GitCli::new(&repo);
    let result = cli.merge(&repo, "main");
    let Err(error) = result else {
        panic!("conflicting merge must return Err, got Ok");
    };
    assert!(
        error.is::<MergeConflictError>() || error.root_cause().is::<MergeConflictError>(),
        "conflicting merge must downcast to MergeConflictError; got {error:?}",
    );

    // And the worktree must carry the merge-in-progress markers the
    // fix-skill needs to resolve. A regression that returned
    // `MergeConflictError` while running `git merge --abort` under
    // the hood would surface here as a clean working tree.
    let status = git_stdout(&repo, &["status", "--porcelain"])?;
    assert!(
        status.contains("UU README.md"),
        "merge-in-progress state must remain in the worktree for the agent to resolve; \
         got status:\n{status}",
    );
    Ok(())
}

/// Regression guard for the cupola-old issue #248 misuse: an
/// `origin/`-prefixed branch name must be rejected with an error
/// that is **not** a [`MergeConflictError`]. Without this up-front
/// check, `git merge origin/origin/main` would fail with exit code 1
/// and the cycle dispatcher would mis-classify the misuse as a real
/// conflict.
#[test]
fn merge_rejects_origin_prefix_with_non_conflict_error() -> TestResult {
    let tmp = TempDir::new()?;
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    git(&repo, &["init", "--quiet"])?;
    git(&repo, &["symbolic-ref", "HEAD", "refs/heads/main"])?;
    git(&repo, &["config", "user.email", "test@example.com"])?;
    git(&repo, &["config", "user.name", "Test"])?;

    let cli = GitCli::new(&repo);
    let result = cli.merge(&repo, "origin/main");
    let Err(error) = result else {
        panic!("origin/-prefixed branch must be rejected, got Ok");
    };
    assert!(
        !error.is::<MergeConflictError>() && !error.root_cause().is::<MergeConflictError>(),
        "misuse must not be reported as a conflict; got {error:?}",
    );
    assert!(
        format!("{error}").contains("plain branch name"),
        "rejection message should mention the plain-branch-name contract, got: {error}",
    );
    Ok(())
}
