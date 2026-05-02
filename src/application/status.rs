//! `cupola status` — read-only inspection of process and workflow state.
//!
//! Authoritative for: R-CMD.4.
//!
//! See `docs/commands/status.md`. T1.6 is the no-daemon slice: the command
//! must locate `.cupola/`, refuse to run if `cupola init` has never been
//! executed, and report `Process: not running` when no PID file exists. The
//! active-issue table and the daemon-running / stale-PID branches land in
//! later slices (T2.5 onward).
//!
//! Detecting the missing-config and missing-DB cases here, even though the
//! corresponding tables are not yet exercised, gives users actionable errors
//! when they run `cupola status` against an unbootstrapped repo. Without
//! these guards the command would happily report "Process: not running"
//! against a directory that isn't actually a Cupola project.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use thiserror::Error;

use crate::application::init::{CONFIG_FILE, CUPOLA_DIR, DATABASE_FILE};

/// Failure modes surfaced by [`run`]. Each variant maps to a documented
/// error condition in `docs/commands/status.md`.
#[derive(Debug, Error)]
pub enum StatusError {
    #[error("config file not found: {} (run `cupola init` first)", path.display())]
    ConfigMissing { path: PathBuf },
    #[error(
        "database not found: {} — run `cupola init` to create it",
        path.display()
    )]
    DatabaseMissing { path: PathBuf },
    #[error(
        "expected {} to be a regular file, but it already exists as something else",
        path.display()
    )]
    NotARegularFile { path: PathBuf },
    #[error("failed to inspect {}: {source}", path.display())]
    Inspect {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
}

/// Process-line state, mirroring the table in `docs/commands/status.md`.
///
/// Only the no-daemon variant is populated in T1.6; the running and stale
/// variants are introduced when daemon support lands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessState {
    /// No PID file present — the standard "no daemon" case.
    NotRunning,
}

/// Outcome of one successful `status` invocation. Render-side concerns (how
/// to phrase each line, which fields to include) live in the CLI adapter so
/// the use case can be unit-tested without parsing strings.
#[derive(Debug, Clone)]
pub struct StatusReport {
    pub process: ProcessState,
}

/// Inspect `repo_root/.cupola/` and produce a [`StatusReport`].
///
/// `repo_root` must point at the directory that contains `.git`. Walking up
/// from the user's cwd is the CLI adapter's responsibility, exactly as in
/// `application::init::run`.
pub fn run(repo_root: impl AsRef<Path>) -> Result<StatusReport, StatusError> {
    let repo_root = repo_root.as_ref();
    let cupola_dir = repo_root.join(CUPOLA_DIR);

    let config_path = cupola_dir.join(CONFIG_FILE);
    require_regular_file(&config_path, |path| StatusError::ConfigMissing { path })?;

    let db_path = cupola_dir.join(DATABASE_FILE);
    require_regular_file(&db_path, |path| StatusError::DatabaseMissing { path })?;

    // T1.6 only models the no-daemon path: there is no `cupola start` yet,
    // so the daemon cannot actually be running. A later slice will add
    // PID-file parsing plus a liveness probe and grow [`ProcessState`].
    Ok(StatusReport {
        process: ProcessState::NotRunning,
    })
}

/// Require `path` to point at a regular file. Mirrors the error-classification
/// pattern in `init::create_file_if_absent` so the two read-only commands
/// agree on what a healthy `.cupola/` layout looks like:
///
/// - `Path::exists()` would collapse permission errors into "missing", and
///   would silently accept a directory or socket where a file is expected.
/// - `symlink_metadata` lets us return the documented `*Missing` variant on
///   true `NotFound`, surface other I/O errors as [`StatusError::Inspect`],
///   and reject the wrong-kind case as [`StatusError::NotARegularFile`].
fn require_regular_file(
    path: &Path,
    on_missing: impl FnOnce(PathBuf) -> StatusError,
) -> Result<(), StatusError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(()),
        Ok(_) => Err(StatusError::NotARegularFile {
            path: path.to_path_buf(),
        }),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Err(on_missing(path.to_path_buf())),
        Err(source) => Err(StatusError::Inspect {
            path: path.to_path_buf(),
            source,
        }),
    }
}
