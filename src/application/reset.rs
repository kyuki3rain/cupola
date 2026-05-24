//! `cupola reset` soft- and hard-reset use cases (T7.7 / T7.8).
//!
//! Authoritative for: R-CMD.7 / R-CMD.8. T7.7 landed the soft half;
//! T7.8 layers the `--hard` path that runs the cleanup primitive
//! described in `docs/commands/reset.md` before reusing the soft
//! transaction. Multi-issue per-row reporting and the
//! `Closed`-on-tracker reopen precondition remain scoped to later
//! slices and are intentionally not modelled here.
//!
//! See `docs/commands/reset.md`. The "State reset (always done, even
//! without `--hard`)" section is the contract this use case implements:
//!
//! 1. Validate the row exists and is in `Paused` or `Closed`.
//! 2. Apply the five-column reset transaction
//!    ([`IssueRepository::soft_reset_to_idle`]).
//! 3. Surface the prev → next state pair so the CLI can render the
//!    documented `reset issue #N: <prev> → Idle` line.
//!
//! Daemon liveness (`Daemon stopped … else exit 3`) is enforced here via
//! the same PID-file check the `cupola init` use case uses, so a user
//! who forgot `cupola stop` cannot soft-reset rows out from under a
//! running daemon. A real "stale PID, daemon dead" probe is deferred to
//! the operational-polish slice that grows daemon lifecycle support.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use thiserror::Error;

use crate::adapter::outbound::sqlite::{self, SqliteBootstrapError, SqliteIssueRepository};
use crate::application::daemon_gate::{self, DaemonGateError};
use crate::application::init::{CONFIG_FILE, CUPOLA_DIR, DATABASE_FILE, PID_FILE};
use crate::application::port::git_worktree::GitWorktree;
use crate::application::port::issue_repository::IssueRepository;
use crate::application::port::process_alive::ProcessAlivePort;
use crate::application::port::tracker::Tracker;
use crate::application::workspace::WORKTREES_SUBDIR;
use crate::domain::state::State;

/// Failure modes surfaced by [`run`]. Each variant maps to one of the
/// documented error conditions in `docs/commands/reset.md`.
#[derive(Debug, Error)]
pub enum ResetError {
    #[error("config file not found: {} (run `cupola init` first)", path.display())]
    ConfigMissing { path: PathBuf },
    #[error(
        "database not found: {} — run `cupola init` to create it",
        path.display()
    )]
    DatabaseMissing { path: PathBuf },
    #[error("failed to inspect {}: {source}", path.display())]
    Inspect {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error(
        "cupola is running (pid={pid}, file at {}). Run `cupola stop` first.",
        pid_path.display()
    )]
    DaemonRunning { pid_path: PathBuf, pid: u32 },
    #[error("failed to inspect daemon PID file: {source}")]
    PidFileInspect {
        #[source]
        source: DaemonGateError,
    },
    #[error("failed to open the control-plane database: {source}")]
    Database {
        #[source]
        source: SqliteBootstrapError,
    },
    #[error("unknown issue #{tracker_issue_number}")]
    UnknownIssue { tracker_issue_number: u64 },
    #[error("cannot reset issue #{tracker_issue_number} in state {state}")]
    WrongState {
        tracker_issue_number: u64,
        state: State,
    },
    #[error("failed to read state for issue #{tracker_issue_number}: {source}")]
    ReadState {
        tracker_issue_number: u64,
        #[source]
        source: anyhow::Error,
    },
    #[error("failed to soft-reset issue #{tracker_issue_number}: {source}")]
    Persist {
        tracker_issue_number: u64,
        #[source]
        source: anyhow::Error,
    },
    #[error("failed to read PR numbers for issue #{tracker_issue_number}: {source}")]
    ReadPrNumbers {
        tracker_issue_number: u64,
        #[source]
        source: anyhow::Error,
    },
    #[error("failed to read worktree path for issue #{tracker_issue_number}: {source}")]
    ReadWorktreePath {
        tracker_issue_number: u64,
        #[source]
        source: anyhow::Error,
    },
    #[error("failed to read feature name for issue #{tracker_issue_number}: {source}")]
    ReadFeatureName {
        tracker_issue_number: u64,
        #[source]
        source: anyhow::Error,
    },
    #[error("failed to close PR #{pr_number} for issue #{tracker_issue_number}: {source}")]
    ClosePr {
        tracker_issue_number: u64,
        pr_number: u64,
        #[source]
        source: anyhow::Error,
    },
    #[error("failed to clear hard-reset artifacts for issue #{tracker_issue_number}: {source}")]
    ClearArtifacts {
        tracker_issue_number: u64,
        #[source]
        source: anyhow::Error,
    },
}

/// Outcome for one successfully reset issue. The CLI renders the
/// per-issue line documented in `docs/commands/reset.md` straight from
/// these fields, so the use case never has to format strings itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResetOutcome {
    pub tracker_issue_number: u64,
    pub previous_state: State,
}

/// What the hard-reset filesystem step did with the worktree directory.
/// Surfaced so the CLI can render the documented `worktree:` per-step
/// line accurately rather than always claiming `removed`.
///
/// The two non-success branches (`UnsafePath`, `RemoveFailed`) are kept
/// distinct rather than collapsed into a single `Skipped` so the CLI
/// can render an actionable per-step line: an `UnsafePath` row points
/// at a DB-corruption follow-up, while `RemoveFailed` points at a
/// transient IO problem to retry. Conflating them would force the
/// operator to read the warn-level log just to learn which class of
/// failure they are looking at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorktreeAction {
    /// `Issue.worktree_path` was non-NULL, the path lay inside
    /// `{repo_root}/.cupola/worktrees/`, and `remove_dir_all` succeeded.
    Removed,
    /// Either `Issue.worktree_path` was NULL or the path existed in the
    /// row but no longer existed on disk by the time cleanup ran. Per
    /// `docs/commands/reset.md`, both branches are benign — the row
    /// already forgot the path in the DB-clear step.
    NotPresent,
    /// `Issue.worktree_path` pointed outside `{repo_root}/.cupola/worktrees/`.
    /// Defense-in-depth refused to recursively delete an unrelated
    /// directory. Surfacing this lets the operator notice the row was
    /// corrupted and follow up manually.
    UnsafePath,
    /// The path lay inside the worktrees dir but `remove_dir_all`
    /// failed with a non-`NotFound` IO error (permissions, busy
    /// handle, EIO, etc.). The DB-clear and state-reset steps still
    /// committed; the operator should consult the warn-level log and
    /// remove the leftover directory manually.
    RemoveFailed,
}

/// What the hard-reset branch-deletion step did with each of the two
/// `cupola/{feature_name}/{main,design}` local branches. Surfaced so
/// the CLI can render an accurate `branches:` per-step line per
/// `docs/commands/reset.md` ("Output" → "Hard reset").
///
/// Branch deletion is best-effort per the spec: a non-existent branch
/// is *not* an error the caller must abort on. Both non-success
/// variants are kept distinct so the renderer can distinguish "there
/// was nothing to delete because the branch was already gone"
/// (`NotPresent`) from "the delete attempt itself raised an error"
/// (`Failed`). Collapsing them would force the operator to read the
/// warn-level log just to learn which class of outcome they are
/// looking at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BranchAction {
    /// `git branch -D {branch}` returned success.
    Removed,
    /// The branch did not exist when the delete was attempted. Treated
    /// as benign per the spec.
    NotPresent,
    /// The delete attempt raised a non-"branch missing" error. The
    /// rest of the hard-reset path still committed; the operator
    /// should consult the warn-level log and remove the leftover
    /// branch manually.
    Failed,
}

/// Outcome for one successfully hard-reset issue. Layered on top of
/// [`ResetOutcome`] with the per-step bookkeeping the CLI needs to
/// render the documented `worktree:` / `branches:` / `prs:` lines
/// from `docs/commands/reset.md` ("Output" → "Hard reset"). The `db`
/// line carries no per-issue variability — the DB clear runs
/// unconditionally on the success path — so it lives in the renderer
/// rather than this struct.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HardResetOutcome {
    pub tracker_issue_number: u64,
    pub previous_state: State,
    pub worktree: WorktreeAction,
    pub main_branch: BranchAction,
    pub design_branch: BranchAction,
    pub closed_pr_count: usize,
}

/// Soft-reset one issue back to `Idle`.
///
/// `repo_root` must be the directory that owns `.git/`; the CLI adapter
/// walks up from the user's cwd to locate it, mirroring the pattern in
/// `application::init::run` and `application::status::run`.
pub fn run<A>(
    repo_root: impl AsRef<Path>,
    tracker_issue_number: u64,
    alive: &A,
) -> Result<ResetOutcome, ResetError>
where
    A: ProcessAlivePort + ?Sized,
{
    let repo_root = repo_root.as_ref();
    let cupola_dir = repo_root.join(CUPOLA_DIR);

    require_regular_file(&cupola_dir.join(CONFIG_FILE), |path| {
        ResetError::ConfigMissing { path }
    })?;
    let db_path = cupola_dir.join(DATABASE_FILE);
    require_regular_file(&db_path, |path| ResetError::DatabaseMissing { path })?;
    refuse_if_daemon_running(&cupola_dir, alive)?;

    // `cupola reset` writes (UPDATE), so the read-only connection used
    // by `cupola status` is not appropriate here. Bootstrap reapplies
    // the WAL pragma and runs the idempotent schema migration so a
    // partially-initialised database from an older version is upgraded
    // before the precondition reads run.
    let conn = sqlite::bootstrap(&db_path).map_err(|source| ResetError::Database { source })?;
    let repo = SqliteIssueRepository::new(conn);

    let state = repo
        .find_state_by_tracker_issue_number(tracker_issue_number)
        .map_err(|source| ResetError::ReadState {
            tracker_issue_number,
            source,
        })?
        .ok_or(ResetError::UnknownIssue {
            tracker_issue_number,
        })?;

    if !is_resettable(state) {
        return Err(ResetError::WrongState {
            tracker_issue_number,
            state,
        });
    }

    let updated = repo
        .soft_reset_to_idle(tracker_issue_number)
        .map_err(|source| ResetError::Persist {
            tracker_issue_number,
            source,
        })?;

    if !updated {
        // The precondition read found a `Paused`/`Closed` row but the
        // gated UPDATE matched zero rows. The only way to reach this
        // branch in the current single-writer daemon model is a
        // concurrent transition between the two queries — surface it
        // as a wrong-state error rather than silently succeeding so
        // the regression is observable.
        return Err(ResetError::WrongState {
            tracker_issue_number,
            state,
        });
    }

    Ok(ResetOutcome {
        tracker_issue_number,
        previous_state: state,
    })
}

/// Hard-reset one issue per `docs/commands/reset.md`'s "What `--hard`
/// does" section, then run the same state-reset transaction the soft
/// path applies.
///
/// The strict ordering is owned here so each step's failure mode lands
/// in its own [`ResetError`] variant:
///
/// 1. Run the same preconditions as the soft path (config / db /
///    daemon / row-exists / `is_resettable`).
/// 2. Enumerate every distinct PR number recorded against the issue's
///    ProcessRun rows.
/// 3. Call [`Tracker::close_pr`] for each. The first failure aborts
///    before any DB clear or state reset, so a re-run sees the same
///    world.
/// 4. After every required `close_pr` succeeded, clear DB PR refs and
///    `worktree_path` in one transaction
///    ([`IssueRepository::clear_hard_reset_artifacts`]).
/// 5. Best-effort remove the worktree directory. Per the spec, a
///    missing path is a warning, not an error — the directory has
///    already been forgotten by the row.
/// 6. Best-effort delete the local *and* remote
///    `cupola/{feature_name}/{main,design}` branches via
///    [`GitWorktree::delete_local_branch`] and
///    [`GitWorktree::delete_remote_branch`]. A missing local branch
///    (the row's `cleanup_worktree` already ran in a prior cycle, an
///    operator `git branch -D` ran out-of-band, …) collapses silently
///    to `BranchAction::NotPresent`; only non-benign adapter errors
///    are logged at warn level and surfaced as `BranchAction::Failed`.
///    Remote deletion is attempted unconditionally after the local
///    delete (a missing local branch does not imply a missing remote
///    ref) and runs the same idempotent best-effort contract — issue
///    #232 added this after PR #231 made `initialize_workspace` push
///    `cupola/{feature}/main` on init, so without remote cleanup the
///    S10 spec assertion that hard reset leaves no trace would fail.
///    In both cases the cleanup continues so the row still lands on
///    `Idle`.
/// 7. Apply the same five-column state-reset transaction the soft
///    path uses.
pub async fn run_hard<A>(
    repo_root: impl AsRef<Path>,
    tracker_issue_number: u64,
    tracker: &dyn Tracker,
    git: &dyn GitWorktree,
    alive: &A,
) -> Result<HardResetOutcome, ResetError>
where
    A: ProcessAlivePort + ?Sized,
{
    let repo_root = repo_root.as_ref();
    let cupola_dir = repo_root.join(CUPOLA_DIR);

    require_regular_file(&cupola_dir.join(CONFIG_FILE), |path| {
        ResetError::ConfigMissing { path }
    })?;
    let db_path = cupola_dir.join(DATABASE_FILE);
    require_regular_file(&db_path, |path| ResetError::DatabaseMissing { path })?;
    refuse_if_daemon_running(&cupola_dir, alive)?;

    let conn = sqlite::bootstrap(&db_path).map_err(|source| ResetError::Database { source })?;
    let repo = SqliteIssueRepository::new(conn);

    let state = repo
        .find_state_by_tracker_issue_number(tracker_issue_number)
        .map_err(|source| ResetError::ReadState {
            tracker_issue_number,
            source,
        })?
        .ok_or(ResetError::UnknownIssue {
            tracker_issue_number,
        })?;

    if !is_resettable(state) {
        return Err(ResetError::WrongState {
            tracker_issue_number,
            state,
        });
    }

    // Step 1 — close every recorded PR before any DB write. The strict
    // ordering documented in `docs/commands/reset.md` lives here: a
    // `close_pr` failure must abort the whole hard-reset for this issue
    // so the next attempt sees the same world. The PR list is read
    // before any tracker call, in ascending order, so the per-call
    // sequence is stable across cycles and tests.
    let pr_numbers = repo
        .find_pr_numbers_for_issue(tracker_issue_number)
        .map_err(|source| ResetError::ReadPrNumbers {
            tracker_issue_number,
            source,
        })?;
    for pr_number in &pr_numbers {
        tracker
            .close_pr(*pr_number)
            .await
            .map_err(|source| ResetError::ClosePr {
                tracker_issue_number,
                pr_number: *pr_number,
                source,
            })?;
    }

    // Step 2 — read the worktree path *before* clearing it from the DB
    // so the filesystem cleanup that follows knows where to look. The
    // read can happen after the close_pr loop because nothing in the
    // ordering constraint depends on the value: it is consumed only to
    // remove the directory after the DB clear.
    let worktree_path = repo
        .find_worktree_path(tracker_issue_number)
        .map_err(|source| ResetError::ReadWorktreePath {
            tracker_issue_number,
            source,
        })?;

    // Step 3 — clear DB PR refs + worktree_path in one transaction.
    // Reaching this point means every required `close_pr` succeeded;
    // running both writes atomically prevents a partial cleanup where
    // the row forgets the worktree but the next cycle still sees PRs
    // it would treat as authoritative.
    repo.clear_hard_reset_artifacts(tracker_issue_number)
        .map_err(|source| ResetError::ClearArtifacts {
            tracker_issue_number,
            source,
        })?;

    // Step 4 — best-effort filesystem cleanup. The spec is explicit
    // that a missing path is a warning, not an error: at this point
    // the row no longer points at `worktree_path`, and the next cycle
    // would re-create a fresh worktree on a successful Init. The
    // logging on failure surfaces the regression at the boundary
    // without unwinding the DB writes that have already committed.
    //
    // Defense-in-depth: validate the stored path lies strictly inside
    // `{repo_root}/.cupola/worktrees/` before the cleanup. A corrupted
    // or hand-edited DB row pointing elsewhere would otherwise turn
    // this best-effort cleanup into a `git worktree remove` against
    // an arbitrary path (which git itself would refuse, but the
    // defense-in-depth check makes the refusal explicit and lets the
    // renderer surface `UnsafePath` to the operator).
    //
    // The cleanup MUST route through `git.cleanup_worktree` rather
    // than a raw `std::fs::remove_dir_all`. The adapter calls
    // `git worktree remove --force` when the path exists (which
    // atomically deletes the directory AND prunes `.git/worktrees/`
    // metadata) and `git worktree prune` when it does not (which
    // sweeps stale metadata left by an out-of-band rm). The previous
    // raw-fs path left stale `.git/worktrees/<feature>` entries
    // behind so `git branch -D` in step 5 hit
    // `error: Cannot delete branch '...' checked out at '<deleted-path>'`
    // and the branch deletion silently failed (issue #205).
    //
    // The `path.exists()` pre-check is used solely to render
    // `WorktreeAction::Removed` vs `WorktreeAction::NotPresent`
    // accurately. Both arms call `cleanup_worktree`; the TOCTOU
    // window (a concurrent rm between exists() and cleanup_worktree)
    // is benign here because both git operations handle the
    // observed-then-missing case gracefully.
    let worktree_action = if let Some(path) = worktree_path {
        let worktrees_root = repo_root.join(CUPOLA_DIR).join(WORKTREES_SUBDIR);
        if is_safe_worktree_path(&path, &worktrees_root) {
            let was_present = path.exists();
            match git.cleanup_worktree(&path) {
                Ok(()) if was_present => WorktreeAction::Removed,
                Ok(()) => {
                    // The adapter ran `git worktree prune` to clean
                    // stale metadata for a directory that had already
                    // been removed out-of-band. Render this the same
                    // as "no worktree was recorded" since both mean
                    // there is nothing left on disk to clean up.
                    WorktreeAction::NotPresent
                }
                Err(err) => {
                    tracing::warn!(
                        tracker_issue_number,
                        path = %path.display(),
                        error = %err,
                        "best-effort cleanup_worktree failed during reset --hard",
                    );
                    // Distinct from `UnsafePath`: the path was
                    // in-bounds but the git invocation itself failed
                    // (permissions, busy handle, EIO, dirty index,
                    // etc.). The operator gets both the warn-level
                    // log and a `failed` CLI line so they can retry
                    // rather than chase a phantom DB-corruption
                    // follow-up.
                    WorktreeAction::RemoveFailed
                }
            }
        } else {
            tracing::warn!(
                tracker_issue_number,
                path = %path.display(),
                worktrees_root = %worktrees_root.display(),
                "stored worktree_path is outside the expected worktrees directory; skipping filesystem cleanup to avoid recursively deleting unrelated files",
            );
            WorktreeAction::UnsafePath
        }
    } else {
        WorktreeAction::NotPresent
    };

    // Step 5 — best-effort delete the local
    // `cupola/{feature_name}/{main,design}` branches. Per
    // `docs/commands/reset.md`'s "Branches" step, the cleanup must not
    // abort on a missing branch (e.g. a prior cycle's
    // `cleanup_worktree` already pruned it, or the operator ran
    // `git branch -D` out-of-band). `try_delete_branch` absorbs that
    // case silently as `NotPresent`; only non-benign adapter errors
    // are logged at warn level and surfaced as `Failed`.
    //
    // The feature name is read from the row rather than reconstructed
    // from the issue number so the branch names stay tied to whatever
    // the workspace-init flow actually persisted, even if a future
    // change to `feature_name_for` regresses the convention. A missing
    // row collapses both branch actions to `NotPresent` and skips the
    // delete calls entirely — the wrong-state / unknown-issue
    // preconditions handled earlier already gate that branch on the
    // soft-reset side, so reaching it here would mean a concurrent
    // delete between steps and the safest answer is "nothing to do".
    let feature_name = repo
        .find_feature_name(tracker_issue_number)
        .map_err(|source| ResetError::ReadFeatureName {
            tracker_issue_number,
            source,
        })?;
    let (main_branch_action, design_branch_action) = if let Some(feature_name) = feature_name {
        let main = format!("cupola/{feature_name}/main");
        let design = format!("cupola/{feature_name}/design");
        (
            try_delete_branch(git, tracker_issue_number, &main),
            try_delete_branch(git, tracker_issue_number, &design),
        )
    } else {
        (BranchAction::NotPresent, BranchAction::NotPresent)
    };

    // Step 6 — apply the same five-column state-reset transaction the
    // soft path uses. Sharing `soft_reset_to_idle` keeps the documented
    // "State reset (always done, even without `--hard`)" invariant in
    // one place, so a future change to the column set lands in both
    // paths automatically.
    let updated = repo
        .soft_reset_to_idle(tracker_issue_number)
        .map_err(|source| ResetError::Persist {
            tracker_issue_number,
            source,
        })?;
    if !updated {
        return Err(ResetError::WrongState {
            tracker_issue_number,
            state,
        });
    }

    Ok(HardResetOutcome {
        tracker_issue_number,
        previous_state: state,
        worktree: worktree_action,
        main_branch: main_branch_action,
        design_branch: design_branch_action,
        closed_pr_count: pr_numbers.len(),
    })
}

/// Best-effort wrapper around [`GitWorktree::delete_local_branch`]
/// (and, after issue #232, [`GitWorktree::delete_remote_branch`])
/// used by [`run_hard`].
///
/// **Local outcome** is what the returned `BranchAction` reports — the
/// three values the renderer can distinguish: `Removed` (success),
/// `NotPresent` (the branch did not exist), and `Failed` (any other
/// error from the adapter). The "not present" branch inspects the
/// underlying error string for git's stable "not found"-style markers
/// — `git` prints either `not found` or `Cannot delete branch ... not
/// found` depending on the version, and both must collapse to the
/// benign branch so a re-run of `cupola reset --hard` does not flip
/// from `removed` to `failed` once the branch is gone. Any other
/// error is logged at warn level so the operator sees the diagnostic
/// without unwinding the DB writes that have already committed.
///
/// **Remote outcome** (issue #232) is attempted after the local
/// delete and runs the same best-effort + idempotent contract — a
/// missing remote ref (the branch was never pushed, or was already
/// cleaned out-of-band) collapses to a silent success, anything
/// else is logged at warn level. The remote outcome is *not* lifted
/// into `BranchAction` to keep the CLI rendering unchanged; an
/// operator who needs to inspect remote state can re-run
/// `git ls-remote origin` after the reset. The remote-delete attempt
/// is unconditional on the local outcome because the two states are
/// independent: a missing local branch does not imply a missing
/// remote ref (and vice-versa).
fn try_delete_branch(
    git: &dyn GitWorktree,
    tracker_issue_number: u64,
    branch: &str,
) -> BranchAction {
    let local = match git.delete_local_branch(branch) {
        Ok(()) => BranchAction::Removed,
        Err(err) => {
            // Render the full error chain so we can inspect both the
            // adapter's `with_context` wrapper and the underlying git
            // stderr in one string. `{err:#}` walks the chain in the
            // same order `tracing` prints `error = %err` for an
            // `anyhow::Error`, so the log and the classifier read the
            // same text.
            let rendered = format!("{err:#}");
            if is_branch_not_found(&rendered) {
                BranchAction::NotPresent
            } else {
                tracing::warn!(
                    tracker_issue_number,
                    branch,
                    error = %rendered,
                    "best-effort local branch deletion failed during reset --hard",
                );
                BranchAction::Failed
            }
        }
    };

    if let Err(err) = git.delete_remote_branch(branch) {
        let rendered = format!("{err:#}");
        if !is_remote_branch_not_found(&rendered) {
            tracing::warn!(
                tracker_issue_number,
                branch,
                error = %rendered,
                "best-effort remote branch deletion failed during reset --hard",
            );
        }
    }

    local
}

/// Whether `rendered` is a `git branch -D` failure that should be
/// treated as benign by the hard-reset path.
///
/// Matches the substrings `git` is documented to emit when a branch
/// argument does not resolve to a local ref:
///
/// - `branch '<name>' not found` (modern git, post-2.30)
/// - `Cannot delete branch '<name>' which is not a branch` (rare
///   diagnostic when the ref exists but is not under `refs/heads/`)
///
/// The check is case-insensitive on the substrings rather than
/// anchored on the full error string so a future minor wording change
/// in `git` does not silently flip the outcome from `NotPresent` to
/// `Failed`. The cost of a false positive here is purely cosmetic — a
/// real delete failure would still be observable via the empty repo
/// state on the next run.
fn is_branch_not_found(rendered: &str) -> bool {
    let lower = rendered.to_ascii_lowercase();
    lower.contains("not found") || lower.contains("which is not a branch")
}

/// Whether `rendered` is a `git push origin --delete` failure that
/// should be treated as benign by the hard-reset path.
///
/// Matches the *ref-scoped* diagnostics `git push --delete` emits
/// when the remote has no ref at the requested name:
///
/// - `error: unable to delete '<name>': remote ref does not exist`
///   (most common in modern git)
/// - the `! [remote rejected] <branch> (refs/heads/<branch>: not found)`
///   line that older / GitHub-side rejection paths print — this one
///   always carries both `refs/heads/` and `: not found` together,
///   so the conjunction below catches it without sweeping in
///   unrelated "not found" wordings
/// - `unmatched refspec` (fallback wording on older git)
///
/// The bare `not found` substring is intentionally NOT matched on
/// its own. GitHub's auth/URL failures emit `Repository not found`
/// (an HTTP 404 wording) which would otherwise be silently absorbed
/// here and leave a stale remote branch on `origin` — defeating
/// the whole point of the hard-reset cleanup. Requiring the
/// `refs/heads/` prefix to co-occur with `: not found` keeps the
/// classifier scoped to the ref-rejected case.
///
/// Same case-insensitive substring strategy as
/// [`is_branch_not_found`]; the cost of a residual false positive
/// here is purely cosmetic since a real failure to delete a remote
/// ref still leaves it visible via `git ls-remote origin` on the
/// next run, but a false *positive* on an auth failure would let
/// stale branches accumulate silently and is worth guarding
/// against explicitly.
fn is_remote_branch_not_found(rendered: &str) -> bool {
    let lower = rendered.to_ascii_lowercase();
    lower.contains("remote ref does not exist")
        || lower.contains("unmatched refspec")
        || (lower.contains("refs/heads/") && lower.contains(": not found"))
}

/// Whether `state` qualifies for soft reset per
/// `docs/commands/reset.md`'s preconditions table. Hard reset (T7.8)
/// shares the same gate.
const fn is_resettable(state: State) -> bool {
    matches!(state, State::Paused | State::Closed)
}

/// Whether `path` is safe to recursively delete as a hard-reset
/// worktree-cleanup target. The check is a defense-in-depth gate around
/// the value the row carries: a corrupted or hand-edited
/// `issues.worktree_path` pointing outside `worktrees_root` must never
/// turn the best-effort cleanup into an arbitrary-path
/// `remove_dir_all`.
///
/// Rejects:
///
/// - relative paths — their resolution depends on the process cwd;
/// - paths containing any `.` or `..` component — `Path::starts_with`
///   is component-wise but lexical, so a value like
///   `{worktrees_root}/../../etc` would otherwise slip past the prefix
///   check and let `remove_dir_all` walk outside the intended subtree;
/// - paths that do not start with `worktrees_root`;
/// - `worktrees_root` itself — every cleanup must scope down to a
///   per-feature subdirectory, never the shared parent.
fn is_safe_worktree_path(path: &Path, worktrees_root: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return false;
    }
    path.starts_with(worktrees_root) && path != worktrees_root
}

fn require_regular_file(
    path: &Path,
    on_missing: impl FnOnce(PathBuf) -> ResetError,
) -> Result<(), ResetError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(()),
        Ok(_) => Err(ResetError::Inspect {
            path: path.to_path_buf(),
            // Surface this with the same generic Inspect variant rather
            // than a dedicated wrong-kind variant: the documented exit
            // code is still 1, and `cupola reset` is not the place a
            // user would see this for the first time. `cupola init`
            // already classifies wrong-kind paths in detail.
            source: io::Error::other(format!(
                "{} exists but is not a regular file",
                path.display()
            )),
        }),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Err(on_missing(path.to_path_buf())),
        Err(source) => Err(ResetError::Inspect {
            path: path.to_path_buf(),
            source,
        }),
    }
}

fn refuse_if_daemon_running<A>(cupola_dir: &Path, alive: &A) -> Result<(), ResetError>
where
    A: ProcessAlivePort + ?Sized,
{
    let pid_path = cupola_dir.join(PID_FILE);
    match daemon_gate::is_daemon_running(&pid_path, alive) {
        Ok(None) => Ok(()),
        Ok(Some(pid)) => Err(ResetError::DaemonRunning { pid_path, pid }),
        Err(source) => Err(ResetError::PidFileInspect { source }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `is_remote_branch_not_found` must match the ref-rejected
    /// wordings `git push origin --delete` emits when the remote
    /// has no matching ref — and only those. Issue #232 (PR #233)
    /// originally matched a bare `not found` substring, which
    /// silently absorbed GitHub's `Repository not found` 404. That
    /// would have let auth / remote-URL failures leave stale
    /// branches on origin without any warning log surface.
    #[test]
    fn is_remote_branch_not_found_matches_ref_rejected_wordings_only() {
        // Modern git, single-ref push.
        assert!(is_remote_branch_not_found(
            "git push origin --delete cupola/issue-7/main (in /tmp) exited with status 1: \
             error: unable to delete 'cupola/issue-7/main': remote ref does not exist"
        ));
        // Older / GitHub-side rejection: `! [remote rejected] ... (refs/heads/...: not found)`.
        assert!(is_remote_branch_not_found(
            "git push origin --delete cupola/issue-7/main (in /tmp) exited with status 1: \
             ! [remote rejected] cupola/issue-7/main (refs/heads/cupola/issue-7/main: not found)"
        ));
        // Even older fallback wording.
        assert!(is_remote_branch_not_found(
            "git push origin --delete x (in /tmp) exited with status 1: \
             error: src refspec x does not match any\nunmatched refspec"
        ));
    }

    /// Genuine connectivity / auth / URL failures MUST NOT classify
    /// as benign. GitHub returns `Repository not found` as part of
    /// the HTTP 404 wording when auth fails or the remote URL is
    /// wrong; absorbing that as "branch was already gone" would
    /// strand the actual remote branch silently.
    #[test]
    fn is_remote_branch_not_found_rejects_unrelated_not_found_wordings() {
        assert!(!is_remote_branch_not_found(
            "git push origin --delete x (in /tmp) exited with status 128: \
             remote: Repository not found.\n\
             fatal: repository 'https://github.com/foo/bar.git/' not found"
        ));
        // Pure "not found" with no ref context (defensive).
        assert!(!is_remote_branch_not_found(
            "git push origin --delete x (in /tmp) exited with status 128: \
             fatal: not found"
        ));
        // Auth rejection — no "not found" wording but a real failure
        // that must NOT be benign.
        assert!(!is_remote_branch_not_found(
            "git push origin --delete x (in /tmp) exited with status 128: \
             remote: Permission to foo/bar denied to user.\n\
             fatal: unable to access 'https://github.com/foo/bar.git/': The requested URL returned error: 403"
        ));
    }
}
