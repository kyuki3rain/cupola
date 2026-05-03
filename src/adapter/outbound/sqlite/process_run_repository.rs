//! SQLite-backed [`ProcessRunRepository`] for the `process_runs` table.
//!
//! T5.1 ships the smallest viable surface: the Execute-owned
//! `insert_running` admission write and the Resolve / startup-recovery
//! `list_running` read. Both share one round-trip representation of the
//! row — every textual enum goes through `ProcessRunKind::as_str` /
//! `ProcessRunState::as_str`, every JSON field through `serde_json` —
//! so future write surfaces (mark_succeeded, update_pid, etc.) can be
//! layered on by later slices without re-litigating the storage format.

use std::sync::Mutex;

use anyhow::{Context, Result, anyhow};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, Row, params};

use crate::application::port::process_run_repository::ProcessRunRepository;
use crate::domain::process_run::{
    FixingCause, NewProcessRun, ParsedOutput, ProcessRun, ProcessRunKind, ProcessRunState,
};

/// Column list used by every `process_runs` SELECT in this adapter.
///
/// Centralising the projection keeps the column order in sync with
/// [`row_to_process_run`]'s positional `row.get(...)` calls. A future
/// SELECT site (T5.5+) reuses the same constant, so a column added here
/// has exactly one place to update its index.
const SELECT_COLUMNS: &str = "id, issue_id, kind, idx, run_generation, state, is_stale, \
                              pid, session_id, pr_number, causes, parsed_output, \
                              acted_on_output, delivered_thread_ids, error_message, \
                              started_at, finished_at";

pub struct SqliteProcessRunRepository {
    conn: Mutex<Connection>,
}

impl SqliteProcessRunRepository {
    pub fn new(conn: Connection) -> Self {
        Self {
            conn: Mutex::new(conn),
        }
    }
}

impl ProcessRunRepository for SqliteProcessRunRepository {
    fn insert_running(&self, new: &NewProcessRun) -> Result<i64> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("process_run repository mutex poisoned"))?;

        // `index` and `run_generation` are u32 in the domain so the cast
        // to i64 is widening and infallible. We still go through `From`
        // to make the intent explicit and defensive against a future
        // type widening (e.g. u64) — the compiler will then refuse the
        // narrowing implicitly.
        let idx = i64::from(new.index);
        let run_generation = i64::from(new.run_generation);
        let causes_json =
            serde_json::to_string(&new.causes).context("serializing ProcessRun.causes to JSON")?;
        let started_at = Utc::now().to_rfc3339();

        // The INSERT writes every admission-time default explicitly
        // (state='Running', is_stale=0, acted_on_output=0,
        // delivered_thread_ids='[]') even though the schema also
        // defaults them. Keeping the SQL self-describing means the
        // contract this slice ships does not depend on a column
        // default that a future migration might silently change.
        conn.execute(
            "INSERT INTO process_runs ( \
                issue_id, kind, idx, run_generation, state, is_stale, \
                causes, acted_on_output, delivered_thread_ids, started_at \
             ) VALUES (?1, ?2, ?3, ?4, 'Running', 0, ?5, 0, '[]', ?6)",
            params![
                new.issue_id,
                new.kind.as_str(),
                idx,
                run_generation,
                causes_json,
                started_at,
            ],
        )
        .with_context(|| {
            format!(
                "inserting Running ProcessRun for issue_id={} kind={}",
                new.issue_id, new.kind,
            )
        })?;

        Ok(conn.last_insert_rowid())
    }

    fn list_running(&self) -> Result<Vec<ProcessRun>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("process_run repository mutex poisoned"))?;

        let sql = format!(
            "SELECT {SELECT_COLUMNS} FROM process_runs \
             WHERE state = 'Running' ORDER BY id ASC"
        );
        let mut stmt = conn.prepare(&sql).context("preparing list_running query")?;
        let mapped = stmt
            .query_map([], row_to_process_run)
            .context("executing list_running query")?;

        let mut out = Vec::new();
        for row in mapped {
            out.push(row.context("decoding ProcessRun row")?);
        }
        Ok(out)
    }
}

/// Decode one `process_runs` row into a [`ProcessRun`].
///
/// Returns `rusqlite::Result` (not `anyhow::Result`) because it is a
/// `query_map` callback — `query_map` requires the closure to return
/// `rusqlite::Result<T>`. JSON / enum decode failures are surfaced as
/// `rusqlite::Error::FromSqlConversionFailure` so the type matches and
/// the caller's `with_context` still wraps a meaningful chain.
fn row_to_process_run(row: &Row<'_>) -> rusqlite::Result<ProcessRun> {
    let id: i64 = row.get(0)?;
    let issue_id: i64 = row.get(1)?;
    let kind_str: String = row.get(2)?;
    let idx: i64 = row.get(3)?;
    let run_generation: i64 = row.get(4)?;
    let state_str: String = row.get(5)?;
    let is_stale_int: i64 = row.get(6)?;
    let pid: Option<i64> = row.get(7)?;
    let session_id: Option<String> = row.get(8)?;
    let pr_number: Option<i64> = row.get(9)?;
    let causes_json: String = row.get(10)?;
    let parsed_output_json: Option<String> = row.get(11)?;
    let acted_on_output_int: i64 = row.get(12)?;
    let delivered_thread_ids_json: String = row.get(13)?;
    let error_message: Option<String> = row.get(14)?;
    let started_at_str: String = row.get(15)?;
    let finished_at_str: Option<String> = row.get(16)?;

    let kind = parse_kind(&kind_str).map_err(|e| from_sql_text_err(2, &kind_str, e))?;
    let state = parse_state(&state_str).map_err(|e| from_sql_text_err(5, &state_str, e))?;

    let causes: Vec<FixingCause> = serde_json::from_str(&causes_json)
        .map_err(|e| from_sql_text_err(10, &causes_json, e.to_string()))?;
    let parsed_output: Option<ParsedOutput> = match parsed_output_json {
        Some(s) => {
            Some(serde_json::from_str(&s).map_err(|e| from_sql_text_err(11, &s, e.to_string()))?)
        }
        None => None,
    };
    let delivered_thread_ids: Vec<String> = serde_json::from_str(&delivered_thread_ids_json)
        .map_err(|e| from_sql_text_err(13, &delivered_thread_ids_json, e.to_string()))?;

    let started_at =
        parse_rfc3339(&started_at_str).map_err(|e| from_sql_text_err(15, &started_at_str, e))?;
    let finished_at = match finished_at_str {
        Some(s) => Some(parse_rfc3339(&s).map_err(|e| from_sql_text_err(16, &s, e))?),
        None => None,
    };

    let index = u32::try_from(idx).map_err(|e| {
        from_sql_text_err(3, &idx.to_string(), format!("idx out of u32 range: {e}"))
    })?;
    let run_generation = u32::try_from(run_generation).map_err(|e| {
        from_sql_text_err(
            4,
            &run_generation.to_string(),
            format!("run_generation out of u32 range: {e}"),
        )
    })?;
    let pid = pid
        .map(|p| {
            u32::try_from(p)
                .map_err(|e| from_sql_text_err(7, &p.to_string(), format!("pid out of u32: {e}")))
        })
        .transpose()?;
    let pr_number = pr_number
        .map(|n| {
            u64::try_from(n).map_err(|e| {
                from_sql_text_err(9, &n.to_string(), format!("pr_number out of u64: {e}"))
            })
        })
        .transpose()?;

    Ok(ProcessRun {
        id,
        issue_id,
        kind,
        index,
        run_generation,
        state,
        is_stale: is_stale_int != 0,
        pid,
        session_id,
        pr_number,
        causes,
        parsed_output,
        acted_on_output: acted_on_output_int != 0,
        delivered_thread_ids,
        error_message,
        started_at,
        finished_at,
    })
}

fn parse_kind(s: &str) -> std::result::Result<ProcessRunKind, String> {
    match s {
        "Design" => Ok(ProcessRunKind::Design),
        "DesignFix" => Ok(ProcessRunKind::DesignFix),
        "Impl" => Ok(ProcessRunKind::Impl),
        "ImplFix" => Ok(ProcessRunKind::ImplFix),
        other => Err(format!("unknown ProcessRunKind: {other}")),
    }
}

fn parse_state(s: &str) -> std::result::Result<ProcessRunState, String> {
    match s {
        "Running" => Ok(ProcessRunState::Running),
        "Succeeded" => Ok(ProcessRunState::Succeeded),
        "Failed" => Ok(ProcessRunState::Failed),
        other => Err(format!("unknown ProcessRunState: {other}")),
    }
}

fn parse_rfc3339(s: &str) -> std::result::Result<DateTime<Utc>, String> {
    DateTime::parse_from_rfc3339(s)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|e| format!("invalid RFC3339 timestamp: {e}"))
}

fn from_sql_text_err<E: std::fmt::Display>(
    column: usize,
    _value: &str,
    message: E,
) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        column,
        rusqlite::types::Type::Text,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            message.to_string(),
        )),
    )
}
