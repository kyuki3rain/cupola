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
use crate::application::init::{CONFIG_FILE, CUPOLA_DIR, DATABASE_FILE, PID_FILE};
use crate::application::port::issue_repository::IssueRepository;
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
        "cupola is running (pid file present at {}). Run `cupola stop` first.",
        pid_path.display()
    )]
    DaemonRunning { pid_path: PathBuf },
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

/// Outcome for one successfully hard-reset issue. Layered on top of
/// [`ResetOutcome`] with the per-step bookkeeping the CLI needs to
/// render the documented `worktree:` / `prs:` lines from
/// `docs/commands/reset.md` ("Output" → "Hard reset"). Branches and
/// the `db` line carry no per-issue variability — branch deletion is
/// deferred from this slice (see [`run_hard`]) and the DB clear runs
/// unconditionally on the success path — so they live in the renderer
/// rather than this struct.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HardResetOutcome {
    pub tracker_issue_number: u64,
    pub previous_state: State,
    pub worktree: WorktreeAction,
    pub closed_pr_count: usize,
}

/// Soft-reset one issue back to `Idle`.
///
/// `repo_root` must be the directory that owns `.git/`; the CLI adapter
/// walks up from the user's cwd to locate it, mirroring the pattern in
/// `application::init::run` and `application::status::run`.
pub fn run(
    repo_root: impl AsRef<Path>,
    tracker_issue_number: u64,
) -> Result<ResetOutcome, ResetError> {
    let repo_root = repo_root.as_ref();
    let cupola_dir = repo_root.join(CUPOLA_DIR);

    require_regular_file(&cupola_dir.join(CONFIG_FILE), |path| {
        ResetError::ConfigMissing { path }
    })?;
    let db_path = cupola_dir.join(DATABASE_FILE);
    require_regular_file(&db_path, |path| ResetError::DatabaseMissing { path })?;
    refuse_if_daemon_running(&cupola_dir)?;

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
/// 6. Apply the same five-column state-reset transaction the soft
///    path uses.
///
/// Local branch deletion (`cupola/{feature}/{main,design}`) is
/// listed in the spec as a best-effort cleanup step but is
/// deliberately deferred from this slice — it is not load-bearing for
/// the close_pr precondition + DB clear contract this task pins, and
/// adding shell-out git plumbing to this use case would inflate the
/// surface beyond the focused vertical slice. A follow-up issue layers
/// it on once the worktree port grows the matching primitive.
pub async fn run_hard(
    repo_root: impl AsRef<Path>,
    tracker_issue_number: u64,
    tracker: &dyn Tracker,
) -> Result<HardResetOutcome, ResetError> {
    let repo_root = repo_root.as_ref();
    let cupola_dir = repo_root.join(CUPOLA_DIR);

    require_regular_file(&cupola_dir.join(CONFIG_FILE), |path| {
        ResetError::ConfigMissing { path }
    })?;
    let db_path = cupola_dir.join(DATABASE_FILE);
    require_regular_file(&db_path, |path| ResetError::DatabaseMissing { path })?;
    refuse_if_daemon_running(&cupola_dir)?;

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
    // `{repo_root}/.cupola/worktrees/` before the recursive delete. A
    // corrupted or hand-edited DB row pointing elsewhere would otherwise
    // turn this best-effort cleanup into an arbitrary-path
    // `remove_dir_all`. The `exists()` pre-check is intentionally gone:
    // `remove_dir_all` itself surfaces `NotFound` for the benign
    // already-missing case, which removes a TOCTOU window between the
    // probe and the delete.
    let worktree_action = if let Some(path) = worktree_path {
        let worktrees_root = repo_root.join(CUPOLA_DIR).join(WORKTREES_SUBDIR);
        if is_safe_worktree_path(&path, &worktrees_root) {
            match std::fs::remove_dir_all(&path) {
                Ok(()) => WorktreeAction::Removed,
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    // Spec: a missing directory is benign. The row
                    // already forgot the path in step 3, so leaving
                    // disk untouched here is exactly the documented
                    // behaviour. The renderer treats this the same as
                    // "no worktree was recorded" since both mean
                    // there is nothing on disk to clean up.
                    WorktreeAction::NotPresent
                }
                Err(err) => {
                    tracing::warn!(
                        tracker_issue_number,
                        path = %path.display(),
                        error = %err,
                        "best-effort worktree directory removal failed during reset --hard",
                    );
                    // Distinct from `UnsafePath`: the path was
                    // in-bounds but the recursive delete itself
                    // failed (permissions, busy handle, EIO, etc.).
                    // The operator gets both the warn-level log and
                    // a `failed` CLI line so they can retry rather
                    // than chase a phantom DB-corruption follow-up.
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

    // Step 5 — apply the same five-column state-reset transaction the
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
        closed_pr_count: pr_numbers.len(),
    })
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

fn refuse_if_daemon_running(cupola_dir: &Path) -> Result<(), ResetError> {
    let pid_path = cupola_dir.join(PID_FILE);
    if pid_path.exists() {
        return Err(ResetError::DaemonRunning { pid_path });
    }
    Ok(())
}
