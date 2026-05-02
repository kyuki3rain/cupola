use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use thiserror::Error;

mod schema;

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
    #[error("failed to apply schema: {source}")]
    Schema {
        #[source]
        source: rusqlite::Error,
    },
}

/// Open or create a SQLite database at `path`, apply the runtime pragmas
/// required by Cupola (WAL, busy_timeout, foreign_keys), and run idempotent
/// schema creation.
///
/// Calling this twice against the same `path` leaves the schema unchanged.
pub fn bootstrap(path: impl AsRef<Path>) -> Result<Connection, SqliteBootstrapError> {
    let path = path.as_ref();
    ensure_parent_dir(path)?;

    let conn = Connection::open(path).map_err(|source| SqliteBootstrapError::Open {
        path: path.to_path_buf(),
        source,
    })?;

    apply_runtime_pragmas(&conn)?;
    schema::apply(&conn).map_err(|source| SqliteBootstrapError::Schema { source })?;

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
    run_pragma(conn, "PRAGMA journal_mode = WAL")?;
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
