use std::path::Path;

use rusqlite::Connection;
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{SqliteBootstrapError, bootstrap};

type TestResult = Result<(), Box<dyn std::error::Error>>;

#[test]
fn bootstrap_creates_database_file_under_cupola_dir() -> TestResult {
    let tmp = TempDir::new()?;
    let path = tmp.path().join(".cupola").join("cupola.db");

    let _conn = bootstrap(&path)?;

    assert!(path.exists(), "expected db at {}", path.display());
    Ok(())
}

#[test]
fn bootstrap_creates_issues_table() -> TestResult {
    let tmp = TempDir::new()?;
    let path = tmp.path().join("cupola.db");

    let _conn = bootstrap(&path)?;
    let schema = read_schema(&path)?;

    assert!(
        schema
            .iter()
            .any(|(kind, name, _)| kind == "table" && name == "issues"),
        "expected 'issues' table to be created; got {schema:?}",
    );
    Ok(())
}

#[test]
fn bootstrap_is_idempotent() -> TestResult {
    let tmp = TempDir::new()?;
    let path = tmp.path().join("cupola.db");

    drop(bootstrap(&path)?);
    let first = read_schema(&path)?;

    drop(bootstrap(&path)?);
    let second = read_schema(&path)?;

    assert!(
        !first.is_empty(),
        "schema must contain at least one user-defined object",
    );
    assert_eq!(
        first, second,
        "running bootstrap twice must leave the schema identical",
    );
    Ok(())
}

#[test]
fn bootstrap_enables_wal_journal_mode() -> TestResult {
    let tmp = TempDir::new()?;
    let path = tmp.path().join("cupola.db");

    let conn = bootstrap(&path)?;
    let mode: String = conn.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;

    assert!(
        mode.eq_ignore_ascii_case("wal"),
        "expected WAL journal mode, got `{mode}`",
    );
    Ok(())
}

#[test]
fn bootstrap_returns_error_when_parent_directory_cannot_be_created() {
    let tmp = match TempDir::new() {
        Ok(dir) => dir,
        Err(err) => panic!("failed to create temp dir: {err}"),
    };
    // A regular file blocks the creation of `path/as_dir/`.
    let blocker = tmp.path().join("not_a_dir");
    if let Err(err) = std::fs::write(&blocker, b"") {
        panic!("failed to seed blocker file: {err}");
    }
    let path = blocker.join("cupola.db");

    match bootstrap(&path) {
        Err(SqliteBootstrapError::CreateDir { path: bad, .. }) => {
            assert_eq!(bad, blocker);
        }
        other => panic!("expected CreateDir error, got {other:?}"),
    }
}

fn read_schema(path: &Path) -> Result<Vec<(String, String, String)>, rusqlite::Error> {
    let conn = Connection::open(path)?;
    let mut stmt = conn.prepare(
        "SELECT type, name, COALESCE(sql, '') \
         FROM sqlite_master \
         WHERE name NOT LIKE 'sqlite_%' \
         ORDER BY type, name",
    )?;
    stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?
    .collect()
}
