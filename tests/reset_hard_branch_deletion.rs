//! Integration tests for `cupola reset --hard` local-branch deletion (#132).
//!
//! T7.8 deferred deletion of the
//! `cupola/{feature_name}/{main,design}` branches: the worktree
//! directory was removed but the branches were left behind, which
//! `docs/commands/reset.md`'s "Branches" step explicitly calls out as
//! a follow-up. Without the deletion, smart-routing on the next
//! `cupola init` for the same feature could pick up the stale tip
//! and resume from it.
//!
//! These tests exercise the real `GitCli` adapter against a temp
//! git repo so the contract is pinned end-to-end:
//!
//! 1. After `reset::run_hard`, both
//!    `cupola/{feature_name}/main` and `cupola/{feature_name}/design`
//!    branches no longer resolve in the parent repo.
//! 2. A missing branch (e.g. the operator already ran
//!    `git branch -D` out-of-band, or only the design branch was ever
//!    created) is a warning, not an error — `run_hard` still returns
//!    `Ok` and the row still lands back on `Idle`.
//!
//! Zero recorded PRs keeps the test independent of GitHub auth: the
//! `close_pr` loop never iterates, and a panicking `Tracker` is the
//! regression guard against an accidental call.

mod common;

use std::path::Path;
use std::process::Command;

use anyhow::Result;
use async_trait::async_trait;
use common::{TestResult, init_repo};
use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::adapter::outbound::process_alive::NixProcessAlive;
use cupola::application::reset::{self, BranchAction, WorktreeAction};
use cupola::domain::state::State;
use cupola::domain::tracker::{CreatePrRequest, LabelActorCtx, OpenIssueRecord, TrustOutcome};
use rusqlite::{Connection, params};

/// Seed one `Paused`/`Closed` row with a recorded `worktree_path` and a
/// chosen `feature_name`. Mirrors the helper used by the other
/// `reset_hard*` tests but keeps the `feature_name` parameter explicit
/// so the branch-name assertions read naturally from a single seed
/// call.
#[allow(clippy::too_many_arguments)]
fn seed_issue(
    db_path: &Path,
    issue_number: u64,
    state: &str,
    feature_name: &str,
    worktree_path: Option<&Path>,
) -> TestResult {
    let issue_number_i64 = i64::try_from(issue_number)
        .map_err(|_| format!("issue_number {issue_number} does not fit in i64"))?;
    let conn = Connection::open(db_path)?;
    let worktree_path_str = worktree_path
        .map(|p| {
            p.to_str()
                .ok_or_else(|| format!("worktree_path {} is not UTF-8", p.display()))
                .map(str::to_owned)
        })
        .transpose()?;
    conn.execute(
        "INSERT INTO issues (
            tracker_issue_number, state, feature_name, weight,
            worktree_path, init_failure_count, last_init_error,
            run_generation, ci_fix_count,
            frozen_issue_title, frozen_issue_body, frozen_issue_labels_json,
            created_at, updated_at
         ) VALUES (?1, ?2, ?3, 'medium', ?4, 0, NULL,
                   0, 0,
                   '', '', '[]', ?5, ?5)",
        params![
            issue_number_i64,
            state,
            feature_name,
            worktree_path_str,
            "2026-05-12T00:00:00Z",
        ],
    )?;
    Ok(())
}

/// Configure a fresh git identity so `git commit` succeeds inside the
/// temp repo without leaning on the host's global git config (which a
/// CI runner may not have set). The values are local to the temp repo;
/// nothing outside the test ever sees them.
fn configure_git_identity(repo: &Path) -> TestResult {
    let outputs = [
        ("user.email", "test@example.com"),
        ("user.name", "Test User"),
    ];
    for (key, value) in outputs {
        let status = Command::new("git")
            .current_dir(repo)
            .args(["config", key, value])
            .status()?;
        if !status.success() {
            return Err(format!("git config {key} {value} failed: {status}").into());
        }
    }
    Ok(())
}

/// Create one initial commit on `main` so the repo has a non-empty
/// HEAD that branches can point at. `git branch <name>` against an
/// unborn HEAD fails with "Not a valid object name" — the operator
/// flow always has commits by the time the workspace-init runs, so the
/// test fixture mirrors that.
fn make_initial_commit(repo: &Path) -> TestResult {
    std::fs::write(repo.join("README.md"), "test repo\n")?;
    let add = Command::new("git")
        .current_dir(repo)
        .args(["add", "README.md"])
        .status()?;
    if !add.success() {
        return Err(format!("git add README.md failed: {add}").into());
    }
    let commit = Command::new("git")
        .current_dir(repo)
        .args(["commit", "-m", "initial"])
        .status()?;
    if !commit.success() {
        return Err(format!("git commit failed: {commit}").into());
    }
    Ok(())
}

/// `git branch <name>` against the seeded HEAD. Used to stage the
/// `cupola/{feature_name}/{main,design}` branches the workspace-init
/// flow would have created so `reset --hard`'s branch-deletion step
/// has something to delete.
fn create_branch(repo: &Path, branch: &str) -> TestResult {
    let status = Command::new("git")
        .current_dir(repo)
        .args(["branch", branch])
        .status()?;
    if !status.success() {
        return Err(format!("git branch {branch} failed: {status}").into());
    }
    Ok(())
}

/// Materialise a real git worktree at `path` checked out at `branch`.
///
/// Issue #205 made `reset --hard` route worktree removal through
/// `git.cleanup_worktree` (= `git worktree remove --force <path>`)
/// instead of a raw `std::fs::remove_dir_all`. The branch-deletion
/// test's earlier "just mkdir the worktree dir" fixture no longer
/// survives that change because `git worktree remove` refuses to
/// operate on paths git does not recognise as worktrees. Use
/// `git worktree add` so the fixture sets up the same on-disk +
/// `.git/worktrees/<name>` shape the workspace-init flow would have.
fn create_worktree(repo: &Path, path: &Path, branch: &str) -> TestResult {
    // The fixture's `create_branch` calls already produced these
    // branches against HEAD; `git worktree add` rejects a pre-existing
    // branch unless we use `--force`. Use it so re-running the test
    // body (e.g. inside `cargo test --test reset_hard_branch_deletion`
    // under `--nocapture` reruns) stays idempotent.
    //
    // Capture stderr (not just exit status) so a regression in git's
    // worktree handling — across git versions, repo states, or sandboxed
    // CI environments — produces a diagnosable failure instead of a
    // bare "exited with status 1".
    let out = Command::new("git")
        .current_dir(repo)
        .args(["worktree", "add", "--force"])
        .arg(path)
        .arg(branch)
        .output()?;
    if !out.status.success() {
        return Err(format!(
            "git worktree add --force {} {} failed: {}; stderr=`{}`",
            path.display(),
            branch,
            out.status,
            String::from_utf8_lossy(&out.stderr).trim(),
        )
        .into());
    }
    Ok(())
}

/// Whether `git branch --list <name>` returns at least one line — i.e.
/// the branch resolves locally. A non-zero exit (rare for `branch --list`)
/// is treated as "branch missing" so a flaky harness does not flip the
/// outcome silently; in that case the surrounding assertion would still
/// catch a regression because the test repo is otherwise quiescent.
fn branch_exists(repo: &Path, branch: &str) -> bool {
    let output = Command::new("git")
        .current_dir(repo)
        .args(["branch", "--list", branch])
        .output();
    match output {
        Ok(out) => out.status.success() && !out.stdout.is_empty(),
        Err(_) => false,
    }
}

/// `Tracker` stub whose every method panics. Reset --hard with zero
/// recorded PRs must not touch the tracker; a regression that calls
/// (e.g.) `close_pr` despite an empty `find_pr_numbers_for_issue`
/// result surfaces as a panic here, not a silent network call.
struct PanickingTracker;

#[async_trait]
impl cupola::application::port::tracker::Tracker for PanickingTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        panic!("PanickingTracker::list_open_issues must not be called from reset --hard");
    }
    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        panic!("PanickingTracker::check_label_actor must not be called from reset --hard");
    }
    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("PanickingTracker::create_or_find_pr must not be called from reset --hard");
    }
    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        panic!("PanickingTracker::remove_label must not be called from reset --hard");
    }
    async fn close_pr(&self, _pr_number: u64) -> Result<()> {
        panic!(
            "PanickingTracker::close_pr must not be called when the issue has zero recorded PRs"
        );
    }
}

/// Primary verification of the branch-deletion contract.
///
/// One `Paused` issue with both
/// `cupola/issue-42/main` and `cupola/issue-42/design` branches present
/// in the parent repo is hard-reset. `reset::run_hard` must:
///
/// - return `BranchAction::Removed` for both branches in
///   `HardResetOutcome`;
/// - leave neither branch resolvable via `git branch --list` in the
///   parent repo;
/// - still land the row back on `Idle` after the cleanup completes.
#[tokio::test]
async fn reset_hard_deletes_both_local_branches() -> TestResult {
    let tmp = init_repo()?;
    let repo = tmp.path().canonicalize()?;
    configure_git_identity(&repo)?;
    make_initial_commit(&repo)?;

    // Stage the two branches the workspace-init flow would have
    // created. They point at HEAD; `git branch -D` does not care about
    // the tip's merge status when `-D` is used (the documented
    // semantics for hard reset).
    let feature_name = "issue-42";
    let main_branch = format!("cupola/{feature_name}/main");
    let design_branch = format!("cupola/{feature_name}/design");
    create_branch(&repo, &main_branch)?;
    create_branch(&repo, &design_branch)?;
    assert!(
        branch_exists(&repo, &main_branch),
        "fixture: main branch must exist before the reset",
    );
    assert!(
        branch_exists(&repo, &design_branch),
        "fixture: design branch must exist before the reset",
    );

    // Seed a Paused row with a real git worktree so the worktree
    // cleanup step still has something to do — pins that branch
    // deletion runs after the worktree removal, not in place of it.
    // The worktree is checked out at the design branch so
    // `git worktree remove --force` has a valid target (the older
    // fixture's `mkdir` was enough for raw fs cleanup but no longer
    // satisfies the cleanup_worktree-driven path).
    let db_path = repo.join(".cupola/cupola.db");
    let worktree_path = repo.join(".cupola/worktrees").join(feature_name);
    create_worktree(&repo, &worktree_path, &design_branch)?;
    seed_issue(&db_path, 42, "Paused", feature_name, Some(&worktree_path))?;

    let tracker = PanickingTracker;
    let git = GitCli::new(&repo);
    let outcome = reset::run_hard(&repo, 42, &tracker, &git, &NixProcessAlive::new()).await?;

    assert_eq!(
        outcome.previous_state,
        State::Paused,
        "previous_state must be the row's state before reset",
    );
    assert_eq!(
        outcome.worktree,
        WorktreeAction::Removed,
        "worktree must be removed alongside the branches",
    );
    assert_eq!(
        outcome.main_branch,
        BranchAction::Removed,
        "main branch must report Removed when `git branch -D` succeeded",
    );
    assert_eq!(
        outcome.design_branch,
        BranchAction::Removed,
        "design branch must report Removed when `git branch -D` succeeded",
    );

    assert!(
        !branch_exists(&repo, &main_branch),
        "main branch {main_branch} must no longer resolve after reset --hard",
    );
    assert!(
        !branch_exists(&repo, &design_branch),
        "design branch {design_branch} must no longer resolve after reset --hard",
    );

    // The state-reset transaction must still have run end-to-end: a
    // regression where the branch-deletion step short-circuited the
    // `soft_reset_to_idle` call would pass every `BranchAction` check
    // above but leave the row stuck on `Paused`.
    let conn = Connection::open(&db_path)?;
    let state: String = conn.query_row(
        "SELECT state FROM issues WHERE tracker_issue_number = 42",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(
        state, "Idle",
        "row must end in Idle after reset --hard deletes both branches",
    );

    Ok(())
}

/// A missing branch (the operator already ran `git branch -D`
/// out-of-band, or only the design branch was ever created) is benign
/// per `docs/commands/reset.md`'s "Branches" step: `run_hard` returns
/// `Ok`, the per-branch action is `NotPresent`, and the rest of the
/// hard-reset pipeline still commits.
///
/// This is the exact case the acceptance criteria call out — "ブランチ
/// が存在しない場合は warning log のみで成功する". A regression that
/// promoted `git branch -D <missing>` from a benign warning to an
/// abort would surface as `Err` here.
#[tokio::test]
async fn reset_hard_succeeds_when_branches_do_not_exist() -> TestResult {
    let tmp = init_repo()?;
    let repo = tmp.path().canonicalize()?;
    configure_git_identity(&repo)?;
    make_initial_commit(&repo)?;

    // No `create_branch` calls — both
    // `cupola/issue-7/{main,design}` are intentionally absent from
    // the repo so the branch-deletion step has nothing to delete.
    let feature_name = "issue-7";

    let db_path = repo.join(".cupola/cupola.db");
    seed_issue(&db_path, 7, "Closed", feature_name, None)?;

    let tracker = PanickingTracker;
    let git = GitCli::new(&repo);
    let outcome = reset::run_hard(&repo, 7, &tracker, &git, &NixProcessAlive::new()).await?;

    assert_eq!(
        outcome.previous_state,
        State::Closed,
        "previous_state must be the row's state before reset",
    );
    assert_eq!(
        outcome.main_branch,
        BranchAction::NotPresent,
        "main branch must report NotPresent when `git branch -D` reported `not found`",
    );
    assert_eq!(
        outcome.design_branch,
        BranchAction::NotPresent,
        "design branch must report NotPresent when `git branch -D` reported `not found`",
    );

    // The hard-reset pipeline must still have committed: the row
    // lands back on `Idle`. Without this assertion a regression that
    // surfaced the missing-branch error as `Err` could pass the
    // per-branch BranchAction check above by accident.
    let conn = Connection::open(&db_path)?;
    let state: String = conn.query_row(
        "SELECT state FROM issues WHERE tracker_issue_number = 7",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(
        state, "Idle",
        "row must end in Idle even when branch deletion had nothing to do",
    );

    Ok(())
}

/// Mixed outcome: only the `main` branch exists; the `design` branch
/// does not. The use case must independently classify each branch —
/// one `Removed`, one `NotPresent` — so the renderer can show the
/// per-branch breakdown documented in `docs/commands/reset.md`.
#[tokio::test]
async fn reset_hard_classifies_each_branch_independently() -> TestResult {
    let tmp = init_repo()?;
    let repo = tmp.path().canonicalize()?;
    configure_git_identity(&repo)?;
    make_initial_commit(&repo)?;

    let feature_name = "issue-99";
    let main_branch = format!("cupola/{feature_name}/main");
    let design_branch = format!("cupola/{feature_name}/design");
    create_branch(&repo, &main_branch)?;
    // design branch deliberately not created

    let db_path = repo.join(".cupola/cupola.db");
    seed_issue(&db_path, 99, "Paused", feature_name, None)?;

    let tracker = PanickingTracker;
    let git = GitCli::new(&repo);
    let outcome = reset::run_hard(&repo, 99, &tracker, &git, &NixProcessAlive::new()).await?;

    assert_eq!(outcome.main_branch, BranchAction::Removed);
    assert_eq!(outcome.design_branch, BranchAction::NotPresent);
    assert!(
        !branch_exists(&repo, &main_branch),
        "the only existing branch must be removed",
    );
    assert!(
        !branch_exists(&repo, &design_branch),
        "the missing branch must remain missing — sanity check the fixture",
    );

    // Pins the best-effort semantics end-to-end: even with a mixed
    // outcome (one `Removed`, one `NotPresent`) the hard-reset pipeline
    // must still commit the state-reset transaction.
    let conn = Connection::open(&db_path)?;
    let state: String = conn.query_row(
        "SELECT state FROM issues WHERE tracker_issue_number = 99",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(
        state, "Idle",
        "row must end in Idle even when only one of the two branches existed",
    );

    Ok(())
}
