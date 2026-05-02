use rusqlite::Connection;

const SCHEMA_SQL: &str = include_str!("schema.sql");

/// Apply the embedded schema in a single transaction so that bootstrap is
/// atomic: as more `CREATE TABLE IF NOT EXISTS` statements get appended in
/// later slices, a failure partway through leaves the database untouched
/// instead of half-initialized.
pub(super) fn apply(conn: &mut Connection) -> Result<(), rusqlite::Error> {
    let tx = conn.transaction()?;
    tx.execute_batch(SCHEMA_SQL)?;
    tx.commit()
}
