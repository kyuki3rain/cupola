//! Adapter-integration tests for [`GitWorktree::fetch`] (issue #253).
//!
//! The use case anchors the workspace-init `start_point` to
//! `origin/{default_branch}` and relies on a preceding `git fetch origin`
//! to keep the remote-tracking ref current. These tests exercise the real
//! `GitCli` adapter against a temp git repo + bare remote pair so a
//! regression in the shell-out (wrong remote name, missing
//! `with_context`, swallowed error) surfaces here instead of as a
//! daemon-side init failure.
//!
//! Three behaviours are pinned:
//!
//! 1. `fetch` populates `refs/remotes/origin/main` when the bare remote
//!    has been pushed to. This is the precondition the
//!    `workspace::initialize_workspace` step 0 relies on.
//! 2. After a `fetch` + a remote-only commit on the bare side, a second
//!    `fetch` refreshes `origin/main` to the new tip — the exact scenario
//!    issue #253 describes (daemon's local `main` falls behind while
//!    origin moves forward, and the daemon must see the latest tip
//!    before creating a new feature worktree).
//! 3. A `fetch` failure (remote does not exist) propagates as `Err` so
//!    Execute records the init failure rather than silently anchoring
//!    every new worktree at a stale base.

use std::path::Path;
use std::process::Command;

use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::application::port::git_worktree::GitWorktree;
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

/// Build the standard "clone + bare remote already pushed" pair the
/// production flow operates on: `repo` carries an initial commit on
/// `main`, that commit is published to `bare`, and `bare` is wired as
/// `origin`. Mirrors the helper in `tests/initialize_workspace.rs` but
/// adds the explicit `git push origin main` that issue #253's
/// `origin/main` start_point requires.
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

/// Primary behaviour: a freshly cloned `GitCli::fetch` against a remote
/// that has `main` published establishes `refs/remotes/origin/main` —
/// the exact ref the `workspace::initialize_workspace` step 0 / step 1
/// pair relies on.
#[test]
fn fetch_populates_remote_tracking_main_when_bare_has_main() -> TestResult {
    let tmp = TempDir::new()?;
    let bare = tmp.path().join("remote.git");
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    init_repo_and_bare_remote(&repo, &bare)?;

    // Remove the remote-tracking ref the initial `git push` may have
    // implicitly created, so this test exercises `fetch` itself rather
    // than incidentally observing the push side-effect. `--quiet` keeps
    // the test output clean when the ref is already absent on some git
    // versions.
    let _ = git(&repo, &["update-ref", "-d", "refs/remotes/origin/main"]);

    let cli = GitCli::new(&repo);
    cli.fetch()?;

    let resolved = git_stdout(&repo, &["rev-parse", "refs/remotes/origin/main"])?;
    assert!(
        !resolved.trim().is_empty(),
        "fetch must populate refs/remotes/origin/main; got empty output",
    );

    Ok(())
}

/// Issue #253's exact regression target: the daemon's local repo has a
/// stale `origin/main` and origin moves forward; a `fetch` must
/// re-anchor `origin/main` so the subsequent `create_worktree` uses the
/// latest tip. Simulated by committing into a *second* clone, pushing
/// that commit, and then asserting the first clone's `origin/main`
/// advances after `fetch`.
#[test]
fn fetch_advances_remote_tracking_main_after_remote_moves() -> TestResult {
    let tmp = TempDir::new()?;
    let bare = tmp.path().join("remote.git");
    let primary = tmp.path().join("primary");
    let mover = tmp.path().join("mover");
    std::fs::create_dir(&primary)?;
    std::fs::create_dir(&mover)?;
    init_repo_and_bare_remote(&primary, &bare)?;

    // Whether `git push origin main` also writes
    // `refs/remotes/origin/main` is git-version-dependent — newer git
    // does, but older releases leave the remote-tracking ref absent
    // until the next explicit fetch. Run one fetch here so `before` is
    // deterministic across git versions; the later `cli.fetch()` is
    // still the behaviour under test (it must advance this ref after
    // origin moves forward).
    git(&primary, &["fetch", "--quiet", "origin"])?;
    let before = git_stdout(&primary, &["rev-parse", "refs/remotes/origin/main"])?
        .trim()
        .to_string();

    // Second clone whose commit + push is the "remote moved forward"
    // event. Using a real clone (rather than committing directly into
    // the bare repo) keeps the fixture faithful to the production
    // scenario: a different actor publishes a commit while the daemon
    // is asleep.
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
    std::fs::write(mover.join("CHANGES.md"), "advance\n")?;
    git(&mover, &["add", "CHANGES.md"])?;
    git(&mover, &["commit", "--quiet", "-m", "advance"])?;
    git(&mover, &["push", "--quiet", "origin", "main"])?;

    let cli = GitCli::new(&primary);
    cli.fetch()?;

    let after = git_stdout(&primary, &["rev-parse", "refs/remotes/origin/main"])?
        .trim()
        .to_string();
    assert_ne!(
        before, after,
        "fetch must advance refs/remotes/origin/main when origin moved forward; \
         before={before} after={after}",
    );

    // And the new tip must actually resolve as a worktree start_point —
    // the whole point of the issue. A failure here means the daemon
    // would still create the worktree at the stale base.
    let worktree_path = tmp.path().join("worktrees").join("issue-253");
    cli.create_worktree(&worktree_path, "cupola/issue-253/main", "origin/main")?;
    let worktree_head = git_stdout(&worktree_path, &["rev-parse", "HEAD"])?
        .trim()
        .to_string();
    assert_eq!(
        worktree_head, after,
        "worktree HEAD must equal the post-fetch origin/main tip; \
         got worktree={worktree_head} origin/main={after}",
    );

    Ok(())
}

/// Fail-fast: a missing `origin` remote must propagate as `Err` so the
/// caller (workspace init) records the init failure. Silently
/// swallowing this would let every future feature anchor at a local
/// `main` that the operator has no way to detect is stale — the exact
/// failure mode issue #253 exists to prevent.
#[test]
fn fetch_returns_err_when_origin_is_missing() -> TestResult {
    let tmp = TempDir::new()?;
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    // Stand up a repo *without* `origin` so `git fetch origin` rejects
    // it. A bare clone is overkill here — `git init` alone is enough to
    // exercise the "no such remote" code path.
    git(&repo, &["init", "--quiet"])?;
    git(&repo, &["symbolic-ref", "HEAD", "refs/heads/main"])?;
    git(&repo, &["config", "user.email", "test@example.com"])?;
    git(&repo, &["config", "user.name", "Test"])?;

    let cli = GitCli::new(&repo);
    let result = cli.fetch();
    assert!(
        result.is_err(),
        "missing origin must surface as Err, got: {result:?}",
    );

    Ok(())
}
