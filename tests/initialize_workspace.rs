//! Integration tests for T4.2 + T4.3 — worktree, design/main branches, and
//! spec scaffold creation.
//!
//! Primary verification per `docs/tasks.md`:
//!
//! - T4.2 (`Integration` on a temp git repo): one
//!   `initialize_workspace` call leaves the worktree directory and both
//!   `cupola/{feature}/{main,design}` branches in place, with `design`
//!   checked out inside the new worktree.
//! - T4.3 (`Integration` asserting files exist after one Execute path):
//!   the same call also scaffolds `.cupola/specs/{feature_name}/` inside
//!   the worktree with the four files named by `docs/architecture/data-model.md`
//!   (`spec.json`, `requirements.md`, `design.md`, `tasks.md`). Scaffolding
//!   must be idempotent so a second call against the same worktree path
//!   does not re-fail or stomp pre-existing user content.
//!
//! The use case is exercised through the public `initialize_workspace`
//! entry point with a real `GitCli` adapter rather than through a mock so
//! that a regression in either the use-case orchestration or the adapter's
//! shell invocations surfaces here. The test deliberately stays out of
//! scope for `Issue.worktree_path` persistence (T4.4): only the artifacts
//! above are asserted.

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
///
/// The repo is wired to a bare repo at `remote` as `origin` so
/// `initialize_workspace`'s push of `cupola/{feature}/main` (issue #230)
/// has a target. The production flow always operates on a cloned repo with
/// `origin` set; the bare-remote fixture mirrors that without network
/// access. The bare remote itself is initialized by the caller via
/// [`init_bare_remote`].
fn init_repo_with_main_commit(repo: &Path, remote: &Path) -> TestResult {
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

/// Initialize a bare repo at `path` with `main` as the default branch so
/// the tests do not depend on the developer's `init.defaultBranch`
/// config. Mirrors the helper in `tests/push_post_processing.rs`.
fn init_bare_remote(path: &Path) -> TestResult {
    let parent = path
        .parent()
        .ok_or_else(|| format!("bare path {} has no parent", path.display()))?;
    git(
        parent,
        &[
            "init",
            "--bare",
            "--initial-branch=main",
            path.to_str()
                .ok_or_else(|| format!("non-UTF-8 bare path {}", path.display()))?,
        ],
    )?;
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
    let remote = tmp.path().join("remote.git");
    init_bare_remote(&remote)?;
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    init_repo_with_main_commit(&repo, &remote)?;

    let cli = GitCli::new(&repo);
    let outcome = workspace::initialize_workspace(&cli, &repo, "issue-7", "main")?;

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

    let branches = local_branches(&repo)?;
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

/// Issue #230 regression guard: `initialize_workspace` must publish the
/// integration branch `cupola/{feature}/main` to `origin` so the S05 spec
/// assertion that both feature branches exist on the GitHub remote at
/// `DesignReviewWaiting` can hold. The design branch is intentionally NOT
/// pushed here — its publication is owned by the post-processing chain
/// after the design agent commits.
#[test]
fn initialize_workspace_pushes_main_branch_to_remote() -> TestResult {
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    init_bare_remote(&remote)?;
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    init_repo_with_main_commit(&repo, &remote)?;

    let cli = GitCli::new(&repo);
    workspace::initialize_workspace(&cli, &repo, "issue-7", "main")?;

    // The bare remote must now resolve `cupola/issue-7/main` to the
    // worktree's HEAD (i.e. the same commit as `main`, since no
    // additional commits exist yet). Comparing the resolved SHA — not
    // just asserting the ref exists — guards against a regression that
    // pushes a stale or empty ref.
    let remote_main_sha = git_stdout(&remote, &["rev-parse", "refs/heads/cupola/issue-7/main"])?
        .trim()
        .to_string();
    let local_main_sha = git_stdout(&repo, &["rev-parse", "cupola/issue-7/main"])?
        .trim()
        .to_string();
    assert_eq!(
        remote_main_sha, local_main_sha,
        "remote cupola/issue-7/main must point at the local main branch tip after init",
    );

    // The design branch must remain unpublished here — its push is the
    // post-processing chain's responsibility, after the agent commits.
    // Asserting absence catches an accidental "push everything" change.
    let design_probe = Command::new("git")
        .args(["rev-parse", "--verify", "refs/heads/cupola/issue-7/design"])
        .current_dir(&remote)
        .output()?;
    assert!(
        !design_probe.status.success(),
        "design branch must NOT be pushed by initialize_workspace; \
         post-processing owns that publication",
    );

    Ok(())
}

/// Primary T4.3 verification: a single `initialize_workspace` call must
/// scaffold `.cupola/specs/{feature_name}/` inside the new worktree with
/// the four files named by `docs/architecture/data-model.md`. The four
/// files are asserted by name so a future rename surfaces here, not just
/// downstream when the design agent fails to find an expected input.
#[test]
fn initialize_workspace_scaffolds_spec_directory_inside_worktree() -> TestResult {
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    init_bare_remote(&remote)?;
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    init_repo_with_main_commit(&repo, &remote)?;

    let cli = GitCli::new(&repo);
    let outcome = workspace::initialize_workspace(&cli, &repo, "issue-7", "main")?;

    // The scaffold lives inside the worktree (not at the parent repo root)
    // so that the design agent can commit it on `cupola/issue-7/design`
    // and propagate it via the design PR. This mirrors the cupola-old
    // layout under `.cupola/worktrees/{feature}/.cupola/specs/{feature}/`.
    let expected_spec_dir = outcome
        .worktree_path
        .join(".cupola")
        .join("specs")
        .join("issue-7");
    assert_eq!(
        outcome.spec_dir, expected_spec_dir,
        "outcome must report the canonical worktree-internal spec dir",
    );
    assert!(
        expected_spec_dir.is_dir(),
        "expected spec scaffold directory at {}",
        expected_spec_dir.display(),
    );

    for file_name in ["spec.json", "requirements.md", "design.md", "tasks.md"] {
        let path = expected_spec_dir.join(file_name);
        assert!(
            path.is_file(),
            "expected spec scaffold file at {}",
            path.display(),
        );
    }

    Ok(())
}

/// T4.3 idempotency contract: re-invoking the scaffold step against an
/// already-populated worktree must not stomp user-edited content. The
/// worktree creation itself is single-shot per `tests/initialize_workspace.rs`
/// (T4.2 docs), so this test invokes the scaffolding helper twice on the
/// same worktree, simulating a partial-success retry where the worktree
/// and branches were already created.
#[test]
fn scaffold_specs_is_idempotent_and_preserves_existing_files() -> TestResult {
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    init_bare_remote(&remote)?;
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo)?;
    init_repo_with_main_commit(&repo, &remote)?;

    let cli = GitCli::new(&repo);
    let outcome = workspace::initialize_workspace(&cli, &repo, "issue-7", "main")?;

    // Simulate the design agent (or a manual edit) populating the
    // requirements file. A naive "always overwrite" implementation would
    // wipe this on the next scaffold pass.
    let req_path = outcome.spec_dir.join("requirements.md");
    let user_content = "# Custom requirements\n\nDo not stomp me.\n";
    std::fs::write(&req_path, user_content)?;

    // Re-run scaffolding only. The full `initialize_workspace` is not
    // idempotent today (see T4.2 docs), but the spec-scaffold step must
    // be, so a future Execute retry that reaches step 3 with a partial
    // worktree does not destroy user content.
    workspace::scaffold_specs(&outcome.worktree_path, "issue-7")?;

    let after = std::fs::read_to_string(&req_path)?;
    assert_eq!(
        after, user_content,
        "existing spec files must be preserved across re-scaffolding",
    );

    Ok(())
}
