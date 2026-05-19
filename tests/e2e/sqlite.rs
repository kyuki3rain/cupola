//! Read-only SQLite helpers for E2E scenarios.
//!
//! Per `docs/testing/e2e-strategy.md §5.7` the harness reaches into
//! `.cupola/cupola.db` via a read-only connection so the SUT's writer
//! is never blocked. Scenarios should never write to the DB — they
//! reach a given state by driving the binary through real cycles.

use std::path::Path;

use anyhow::Context;
use rusqlite::{Connection, OpenFlags};

use super::E2eResult;

/// Open the SUT's cupola.db read-only and no-mutex so we never
/// contend with a daemon writer. Returns Skip-friendly errors if the
/// DB has not been created (caller decides whether that is Fail or
/// Skip).
pub fn open_ro(repo_root: &Path) -> E2eResult<Connection> {
    let db = repo_root.join(".cupola").join("cupola.db");
    let conn = Connection::open_with_flags(
        &db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| format!("failed to open {} read-only", db.display()))?;
    Ok(conn)
}

/// Convenience: `SELECT state FROM issues WHERE tracker_issue_number=?`.
/// Returns `None` if the issue is not in the DB yet (the polling loop
/// has not observed it).
pub fn issue_state(conn: &Connection, tracker_issue_number: u64) -> E2eResult<Option<String>> {
    let mut stmt = conn
        .prepare("SELECT state FROM issues WHERE tracker_issue_number = ?")
        .context("prepare issue_state")?;
    let mut rows = stmt
        .query([tracker_issue_number as i64])
        .context("query issue_state")?;
    if let Some(row) = rows.next().context("next issue_state row")? {
        let state: String = row.get(0).context("get state column")?;
        return Ok(Some(state));
    }
    Ok(None)
}

/// Per-issue snapshot of the columns scenarios commonly assert on.
/// Nullable columns surface as `Option<...>`. Other columns (the
/// timestamps, the json blobs Cupola serialises) are excluded — add
/// them on demand from a scenario that actually needs them.
#[derive(Debug)]
pub struct IssueRow {
    pub state: String,
    pub feature_name: String,
    pub weight: String,
    pub worktree_path: Option<String>,
    pub init_failure_count: u32,
    pub ci_fix_count: u32,
    pub run_generation: u32,
    pub frozen_issue_title: String,
    pub frozen_issue_body: String,
}

/// Read the full `IssueRow` for `tracker_issue_number`. Returns `None`
/// if the issue is not in the DB yet (discover has not observed it).
pub fn issue_row(conn: &Connection, tracker_issue_number: u64) -> E2eResult<Option<IssueRow>> {
    let mut stmt = conn
        .prepare(
            "SELECT state, feature_name, weight, worktree_path, init_failure_count, \
                    ci_fix_count, run_generation, frozen_issue_title, frozen_issue_body \
             FROM issues WHERE tracker_issue_number = ?",
        )
        .context("prepare issue_row")?;
    let mut rows = stmt
        .query([tracker_issue_number as i64])
        .context("query issue_row")?;
    let Some(row) = rows.next().context("next issue_row")? else {
        return Ok(None);
    };
    Ok(Some(IssueRow {
        state: row.get(0).context("state")?,
        feature_name: row.get(1).context("feature_name")?,
        weight: row.get(2).context("weight")?,
        worktree_path: row.get(3).context("worktree_path")?,
        init_failure_count: nonnegative_u32(row.get::<_, i64>(4), "init_failure_count")?,
        ci_fix_count: nonnegative_u32(row.get::<_, i64>(5), "ci_fix_count")?,
        run_generation: nonnegative_u32(row.get::<_, i64>(6), "run_generation")?,
        frozen_issue_title: row.get(7).context("frozen_issue_title")?,
        frozen_issue_body: row.get(8).context("frozen_issue_body")?,
    }))
}

/// SQLite stores `init_failure_count` / `ci_fix_count` / `run_generation`
/// as `INTEGER`, which rusqlite hands back as `i64`. The columns are
/// declared `NOT NULL DEFAULT 0` and only ever advanced upwards, so a
/// negative or >u32::MAX value indicates DB corruption or a schema
/// drift the test should refuse to silently mask. Earlier the code
/// used `.try_into().unwrap_or(0)` here; the Copilot reviewer flagged
/// that as a hidden FAIL-as-PASS path. Surface the error instead.
fn nonnegative_u32(raw: rusqlite::Result<i64>, column: &'static str) -> E2eResult<u32> {
    let raw = raw.with_context(|| format!("read column `{column}`"))?;
    u32::try_from(raw).map_err(|_| {
        anyhow::anyhow!(
            "column `{column}` carried out-of-range i64 `{raw}`; \
             expected a non-negative u32 — likely DB corruption or schema drift"
        )
        .into()
    })
}

/// Count `process_runs` rows matching the given kind / state /
/// is_stale filter. Used by S08 for the COUNT-proxy retry-budget
/// check.
pub fn count_process_runs(
    conn: &Connection,
    tracker_issue_number: u64,
    kind: &str,
    state: &str,
    is_stale: bool,
) -> E2eResult<u64> {
    let mut stmt = conn
        .prepare(
            "SELECT COUNT(*) FROM process_runs pr \
             JOIN issues i ON pr.issue_id = i.id \
             WHERE i.tracker_issue_number = ? AND pr.kind = ? \
               AND pr.state = ? AND pr.is_stale = ?",
        )
        .context("prepare count_process_runs")?;
    let count: i64 = stmt
        .query_row(
            (
                tracker_issue_number as i64,
                kind,
                state,
                if is_stale { 1i64 } else { 0i64 },
            ),
            |row| row.get(0),
        )
        .context("query count_process_runs")?;
    Ok(count as u64)
}

/// Snapshot the canonical schema in the form S18 compares.
///
/// `sqlite3 .schema` output is platform-stable so we just shell out;
/// driving the rusqlite metadata APIs would add no value and would
/// risk drift from the golden file's wording.
pub fn dump_schema(repo_root: &Path) -> E2eResult<String> {
    let db = repo_root.join(".cupola").join("cupola.db");
    let out = std::process::Command::new("sqlite3")
        .arg(&db)
        .arg(".schema")
        .output()
        .with_context(|| format!("failed to invoke sqlite3 {}", db.display()))?;
    if !out.status.success() {
        return Err(anyhow::anyhow!(
            "`sqlite3 {} .schema` exited {}; stderr=`{}`",
            db.display(),
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stderr),
        )
        .into());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}
