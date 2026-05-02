use rusqlite::Connection;

const SCHEMA_SQL: &str = include_str!("schema.sql");

pub(super) fn apply(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(SCHEMA_SQL)
}
