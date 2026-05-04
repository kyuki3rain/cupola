use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use thiserror::Error;

mod issue_repository;
mod process_run_repository;
mod schema;
mod trusted_review_snapshot_repository;

pub use issue_repository::SqliteIssueRepository;
pub use process_run_repository::SqliteProcessRunRepository;
pub use trusted_review_snapshot_repository::SqliteTrustedReviewSnapshotRepository;

#[derive(Debug, Error)]
pub enum SqliteBootstrapError {
    #[error("failed to create directory {}: {source}", path.display())]
    CreateDir {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to open database {}: {source}", path.display())]
    Open {
        path: PathBuf,
        #[source]
        source: rusqlite::Error,
    },
    #[error("failed to apply pragma `{statement}`: {source}")]
    Pragma {
        statement: String,
        #[source]
        source: rusqlite::Error,
    },
    #[error("failed to enable WAL journal mode (got `{actual}`)")]
    JournalMode { actual: String },
    #[error("failed to apply schema: {source}")]
    Schema {
        #[source]
        source: rusqlite::Error,
    },
}

#[derive(Debug, Error)]
pub enum SqliteOpenError {
    #[error("failed to open database {} read-only: {source}", path.display())]
    Open {
        path: PathBuf,
        #[source]
        source: rusqlite::Error,
    },
}

/// Open the database at `path` in read-only mode for inspection-only
/// commands such as `cupola status`.
///
/// Calling [`bootstrap`] from a read path is wrong on three counts: it
/// reapplies WAL pragmas, reruns the schema migration (DDL writes), and
/// requests a writable connection. That can fail on a read-only filesystem,
/// race with the daemon's write lock, or touch sidecar files unnecessarily.
/// This helper opens the same database with `SQLITE_OPEN_READ_ONLY` so the
/// status path stays strictly side-effect free.
pub fn open_read_only(path: impl AsRef<Path>) -> Result<Connection, SqliteOpenError> {
    let path = path.as_ref();
    // `URI` and `NO_MUTEX` mirror rusqlite's default `Connection::open` flag
    // set; only the read-only / read-write distinction differs from
    // [`bootstrap`].
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
        | OpenFlags::SQLITE_OPEN_URI
        | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    Connection::open_with_flags(path, flags).map_err(|source| SqliteOpenError::Open {
        path: path.to_path_buf(),
        source,
    })
}

/// Open or create a SQLite database at `path`, apply the runtime pragmas
/// required by Cupola (WAL, busy_timeout, foreign_keys), and run idempotent
/// schema creation.
///
/// Calling this twice against the same `path` leaves the schema unchanged.
pub fn bootstrap(path: impl AsRef<Path>) -> Result<Connection, SqliteBootstrapError> {
    let path = path.as_ref();
    ensure_parent_dir(path)?;

    let mut conn = Connection::open(path).map_err(|source| SqliteBootstrapError::Open {
        path: path.to_path_buf(),
        source,
    })?;

    apply_runtime_pragmas(&conn)?;
    schema::apply(&mut conn).map_err(|source| SqliteBootstrapError::Schema { source })?;

    Ok(conn)
}

fn ensure_parent_dir(path: &Path) -> Result<(), SqliteBootstrapError> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    if parent.as_os_str().is_empty() {
        return Ok(());
    }
    fs::create_dir_all(parent).map_err(|source| SqliteBootstrapError::CreateDir {
        path: parent.to_path_buf(),
        source,
    })
}

fn apply_runtime_pragmas(conn: &Connection) -> Result<(), SqliteBootstrapError> {
    // `PRAGMA journal_mode = WAL` returns the resulting mode and does not
    // surface an error if SQLite silently falls back (e.g. on environments
    // where WAL is unavailable). WAL is required by the data-model spec, so
    // verify the effective mode rather than trusting `execute_batch`.
    let stmt = "PRAGMA journal_mode = WAL";
    let mode: String = conn
        .query_row(stmt, [], |row| row.get(0))
        .map_err(|source| SqliteBootstrapError::Pragma {
            statement: stmt.to_string(),
            source,
        })?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(SqliteBootstrapError::JournalMode { actual: mode });
    }
    run_pragma(conn, "PRAGMA busy_timeout = 5000")?;
    run_pragma(conn, "PRAGMA foreign_keys = ON")?;
    Ok(())
}

fn run_pragma(conn: &Connection, statement: &str) -> Result<(), SqliteBootstrapError> {
    conn.execute_batch(statement)
        .map_err(|source| SqliteBootstrapError::Pragma {
            statement: statement.to_string(),
            source,
        })
}
