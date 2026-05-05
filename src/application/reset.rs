//! `cupola reset` soft-reset use case (T7.7).
//!
//! Authoritative for: R-CMD.7 / R-CMD.8 — the soft half. `--hard`
//! cleanup, multi-issue per-row reporting, and the `Closed`-on-tracker
//! reopen precondition are scoped to T7.8 / later slices and are
//! intentionally not modelled here.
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
use std::path::{Path, PathBuf};

use thiserror::Error;

use crate::adapter::outbound::sqlite::{self, SqliteBootstrapError, SqliteIssueRepository};
use crate::application::init::{CONFIG_FILE, CUPOLA_DIR, DATABASE_FILE, PID_FILE};
use crate::application::port::issue_repository::IssueRepository;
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
}

/// Outcome for one successfully reset issue. The CLI renders the
/// per-issue line documented in `docs/commands/reset.md` straight from
/// these fields, so the use case never has to format strings itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResetOutcome {
    pub tracker_issue_number: u64,
    pub previous_state: State,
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

/// Whether `state` qualifies for soft reset per
/// `docs/commands/reset.md`'s preconditions table. Hard reset (T7.8)
/// will share this gate.
const fn is_resettable(state: State) -> bool {
    matches!(state, State::Paused | State::Closed)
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
