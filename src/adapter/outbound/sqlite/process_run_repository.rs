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

use crate::application::port::process_run_repository::{ProcessRunRepository, RawProcessRow};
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

        let causes_json =
            serde_json::to_string(&new.causes).context("serializing ProcessRun.causes to JSON")?;
        let started_at = Utc::now().to_rfc3339();

        // `idx` and `run_generation` are derived inside the INSERT so a
        // stale caller view cannot persist the wrong sequence number or
        // an out-of-date generation. Per `docs/architecture/data-model.md`:
        //
        // - `idx`: next sequence number for `(issue_id, kind)` —
        //   `MAX(idx) + 1`, or `0` if no prior row exists.
        // - `run_generation`: a copy of `Issue.run_generation` at INSERT
        //   time — pulled directly from the FK target so the value is
        //   always current.
        //
        // The `INSERT ... SELECT` form lets both subqueries run inside
        // the same write under SQLite's single-writer rule, so a
        // concurrent admission cannot interleave between the read and
        // the write. The `run_generation` subquery has no `COALESCE`
        // fallback: a missing FK target returns `NULL`, which violates
        // the column's `NOT NULL` constraint and surfaces as an error
        // — the same observable failure as the FK constraint itself.
        //
        // Every admission-time default is written explicitly
        // (state='Running', is_stale=0, acted_on_output=0,
        // delivered_thread_ids='[]') even though the schema also
        // defaults them. Keeping the SQL self-describing means the
        // contract this slice ships does not depend on a column default
        // that a future migration might silently change.
        conn.execute(
            "INSERT INTO process_runs ( \
                issue_id, kind, idx, run_generation, state, is_stale, \
                causes, acted_on_output, delivered_thread_ids, started_at \
             ) \
             SELECT \
                ?1, ?2, \
                COALESCE( \
                    (SELECT MAX(idx) + 1 FROM process_runs \
                     WHERE issue_id = ?1 AND kind = ?2), \
                    0 \
                ), \
                (SELECT run_generation FROM issues WHERE id = ?1), \
                'Running', 0, ?3, 0, '[]', ?4",
            params![new.issue_id, new.kind.as_str(), causes_json, started_at,],
        )
        .with_context(|| {
            format!(
                "inserting Running ProcessRun for issue_id={} kind={}",
                new.issue_id, new.kind,
            )
        })?;

        Ok(conn.last_insert_rowid())
    }

    fn set_pid(&self, run_id: i64, pid: u32) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("process_run repository mutex poisoned"))?;

        // `WHERE state = 'Running'` is the contract gate: every
        // terminal write surface in this adapter (`mark_succeeded`,
        // `mark_failed`, `mark_stale`) clears `pid` to NULL as part of
        // the same UPDATE. A `set_pid` that landed after one of those
        // had run would re-populate `pid` on an already-terminal row
        // and surface a "still-running" pid in `cupola status` for a
        // ProcessRun that has been reaped. Gating the write closes that
        // door.
        //
        // Unlike the terminal write surfaces this method **does not**
        // treat a 0-row update as `Err`. `set_pid` is pure
        // observability per the port comment: a row reaped between the
        // spawn return and this UPDATE (the stale guard, startup
        // recovery, a synchronous-exit fake runner in tests) is no
        // longer interesting to display, and a `pid:-` status cell is
        // the correct degraded view. The caller logs the anomaly so a
        // spawn-handle leak cannot masquerade as a terminal cycle
        // error.
        conn.execute(
            "UPDATE process_runs SET pid = ?1 WHERE id = ?2 AND state = 'Running'",
            params![pid, run_id],
        )
        .with_context(|| format!("setting pid on ProcessRun id={run_id}"))?;

        Ok(())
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

    fn mark_succeeded(
        &self,
        run_id: i64,
        parsed_output: &ParsedOutput,
        final_session_id: Option<&str>,
    ) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("process_run repository mutex poisoned"))?;

        let parsed_json =
            serde_json::to_string(parsed_output).context("serializing ParsedOutput to JSON")?;
        let finished_at = Utc::now().to_rfc3339();

        // `COALESCE(?2, session_id)` keeps the column unchanged when the
        // adapter surfaces no final id — see `mark_succeeded`'s port
        // comment for why that asymmetry matters.
        //
        // `WHERE state = 'Running'` is the contract gate: the stale guard
        // / startup recovery / a concurrent reap all flip the row terminal
        // through different code paths, and a regression that overwrote
        // those rows would silently revive cancelled work or replay a
        // post-processing chain. The `rows_changed == 0` branch surfaces
        // the violation as an `Err` so it cannot be swallowed.
        let rows_changed = conn
            .execute(
                "UPDATE process_runs \
                 SET state = 'Succeeded', \
                     pid = NULL, \
                     session_id = COALESCE(?2, session_id), \
                     parsed_output = ?3, \
                     finished_at = ?4 \
                 WHERE id = ?1 AND state = 'Running'",
                params![run_id, final_session_id, parsed_json, finished_at],
            )
            .with_context(|| format!("marking ProcessRun id={run_id} succeeded"))?;

        if rows_changed == 0 {
            return Err(anyhow!(
                "mark_succeeded: no Running ProcessRun matched id={run_id} \
                 (row missing or already terminal)"
            ));
        }

        Ok(())
    }

    fn mark_failed(
        &self,
        run_id: i64,
        error_message: &str,
        final_session_id: Option<&str>,
    ) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("process_run repository mutex poisoned"))?;

        let finished_at = Utc::now().to_rfc3339();

        // `parsed_output = NULL` is written explicitly even though the
        // INSERT default already leaves it NULL: a future Execute or
        // adapter slice could conceivably attach a partial parse before
        // Resolve reaps the row, and the metadata doc requires the
        // failure path to "SET None" rather than just "leave alone".
        // Writing NULL closes that door now instead of relying on a
        // never-written-elsewhere invariant.
        //
        // `is_stale` is intentionally not in the SET list: rows arrive
        // here with `is_stale = false` from the INSERT default, and the
        // two writers that set it true (stale guard, post-spawn
        // rate-limit) own their own write paths. Touching it here would
        // either silently re-flip a future stale-guard write or duplicate
        // the column ownership.
        //
        // `COALESCE(?2, session_id)` and the `WHERE state = 'Running'`
        // gate carry the same justifications as `mark_succeeded` above.
        let rows_changed = conn
            .execute(
                "UPDATE process_runs \
                 SET state = 'Failed', \
                     pid = NULL, \
                     session_id = COALESCE(?2, session_id), \
                     parsed_output = NULL, \
                     error_message = ?3, \
                     finished_at = ?4 \
                 WHERE id = ?1 AND state = 'Running'",
                params![run_id, final_session_id, error_message, finished_at],
            )
            .with_context(|| format!("marking ProcessRun id={run_id} failed"))?;

        if rows_changed == 0 {
            return Err(anyhow!(
                "mark_failed: no Running ProcessRun matched id={run_id} \
                 (row missing or already terminal)"
            ));
        }

        Ok(())
    }

    fn mark_pr_created(&self, run_id: i64, pr_number: u64) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("process_run repository mutex poisoned"))?;

        // SQLite stores INTEGER as i64. The doc model exposes
        // `pr_number` as `u64` because GitHub's REST envelope is
        // unsigned, but no real PR number ever exceeds `i64::MAX` —
        // surfacing the conversion failure here (rather than panicking
        // on `as i64`) keeps the contract honest if a hostile or
        // synthetic value ever flows through.
        let pr_number_i64 = i64::try_from(pr_number)
            .with_context(|| format!("pr_number {pr_number} does not fit in i64 storage"))?;

        // `pr_number` and `acted_on_output` flip together inside one
        // UPDATE so a partial write is not observable. Decide's gate
        // keys off `acted_on_output`; persisting the PR number first
        // and then crashing before the boolean flip would silently
        // re-emit `CreatePr` and look like a duplicate write the next
        // cycle. Folding both into the same statement closes that door.
        //
        // The `state = 'Succeeded' AND acted_on_output = 0` gate is
        // the crash-replay boundary per
        // `docs/architecture/polling-loop.md`'s "Failure isolation
        // summary": the next cycle re-fires `Push + CreatePr` for any
        // row Decide still sees as un-acted-on, so a row already past
        // this gate must surface as `Err` rather than silently
        // overwrite the previously-persisted `pr_number` with the
        // freshly-returned (idempotent) one. The
        // `rows_changed == 0` branch surfaces the violation rather
        // than swallowing it, matching the contract every other
        // terminal write surface in this adapter carries.
        let rows_changed = conn
            .execute(
                "UPDATE process_runs \
                 SET pr_number = ?2, acted_on_output = 1 \
                 WHERE id = ?1 AND state = 'Succeeded' AND acted_on_output = 0",
                params![run_id, pr_number_i64],
            )
            .with_context(|| format!("marking ProcessRun id={run_id} as PR-created"))?;

        if rows_changed == 0 {
            return Err(anyhow!(
                "mark_pr_created: no Succeeded ProcessRun with acted_on_output=false \
                 matched id={run_id} (row missing, not yet resolved, or already \
                 past deferred persist)"
            ));
        }

        Ok(())
    }

    fn append_delivered_thread_id(&self, run_id: i64, thread_id: &str) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("process_run repository mutex poisoned"))?;

        // `json_insert(delivered_thread_ids, '$[#]', ?2)` appends one
        // element to the end of the JSON array under the same UPDATE
        // that gates the row, so a concurrent admission cannot
        // interleave between a hand-rolled READ and WRITE. SQLite's
        // `'$[#]'` path treats the array as one whose length is
        // unknown to the SQL author and resolves to "the index just
        // past the last element" — exactly the append semantics the
        // metadata table requires.
        //
        // The gate `state = 'Succeeded' AND acted_on_output = 0` is the
        // crash-replay boundary per `docs/architecture/polling-loop.md`:
        // the next cycle re-fires per-thread replies for any run Decide
        // still sees as un-acted-on, so a row already past this gate
        // must surface as `Err` rather than silently grow the array.
        // The `state = 'Succeeded'` predicate also rejects rows that
        // were reclassified as `Failed` (parse failure, stale guard) or
        // are still `Running` — Decide would not have re-emitted for
        // them, but the gate makes the contract explicit instead of
        // trusting a caller invariant. The `rows_changed == 0` Err
        // mirrors every other terminal write in this adapter.
        let rows_changed = conn
            .execute(
                "UPDATE process_runs \
                 SET delivered_thread_ids = json_insert(delivered_thread_ids, '$[#]', ?2) \
                 WHERE id = ?1 AND state = 'Succeeded' AND acted_on_output = 0",
                params![run_id, thread_id],
            )
            .with_context(|| format!("appending delivered thread id to ProcessRun id={run_id}"))?;

        if rows_changed == 0 {
            return Err(anyhow!(
                "append_delivered_thread_id: no Succeeded ProcessRun with \
                 acted_on_output=false matched id={run_id} (row missing, \
                 not yet resolved, or already past the deferred persist)"
            ));
        }

        Ok(())
    }

    fn consecutive_failures(
        &self,
        issue_id: i64,
        kind: ProcessRunKind,
        run_generation: u32,
    ) -> Result<u32> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("process_run repository mutex poisoned"))?;

        let run_generation_i64 = i64::from(run_generation);

        // Two-pass scan keyed on `(issue_id, kind, run_generation)`:
        //
        // 1. Pull every non-stale row for the triple in `idx DESC`
        //    order. The `is_stale = 0` predicate is the SQL equivalent
        //    of the doc bullet "skip rows where is_stale = true";
        //    pushing it into the WHERE clause keeps the count loop
        //    below straight.
        // 2. Walk the rows in order and count `Failed` until the first
        //    `Succeeded` or `Running`. The `Running` arm matters: a
        //    row admitted but not yet reaped sits in `Running` and
        //    must stop the count, otherwise a stuck spawn would
        //    silently lock the issue into the `Paused` retry-exhausted
        //    transition.
        //
        // The ORDER BY mirrors the doc's "scan idx DESC" so the loop
        // sees the trailing rows first. SQLite returns no rows when
        // the triple has never been admitted; the loop body just exits
        // and `count` stays at `0`, which is the correct
        // "no failures observed yet" answer.
        let mut stmt = conn
            .prepare(
                "SELECT state FROM process_runs \
                 WHERE issue_id = ?1 \
                   AND kind = ?2 \
                   AND run_generation = ?3 \
                   AND is_stale = 0 \
                 ORDER BY idx DESC",
            )
            .context("preparing consecutive_failures query")?;

        let mapped = stmt
            .query_map(
                params![issue_id, kind.as_str(), run_generation_i64],
                |row| row.get::<_, String>(0),
            )
            .context("executing consecutive_failures query")?;

        let mut count: u32 = 0;
        for row in mapped {
            let state_str = row.context("reading consecutive_failures row")?;
            match state_str.as_str() {
                "Failed" => {
                    count = count.checked_add(1).ok_or_else(|| {
                        anyhow!(
                            "consecutive_failures count overflowed u32 for \
                             issue_id={issue_id} kind={kind} run_generation={run_generation}"
                        )
                    })?;
                }
                "Succeeded" | "Running" => break,
                other => {
                    return Err(anyhow!(
                        "consecutive_failures: unknown ProcessRunState {other:?} for \
                         issue_id={issue_id} kind={kind} run_generation={run_generation}; \
                         schema invariant violated"
                    ));
                }
            }
        }

        Ok(count)
    }

    fn latest_per_kind_in_generation(
        &self,
        issue_id: i64,
        run_generation: u32,
    ) -> Result<Vec<RawProcessRow>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("process_run repository mutex poisoned"))?;

        let run_generation_i64 = i64::from(run_generation);

        // One pass: pick the row with the largest `idx` per `kind` for
        // the `(issue_id, run_generation)` pair. The correlated subquery
        // is backed by the dedicated `idx_process_runs_latest_per_kind`
        // index on `(issue_id, run_generation, kind, idx)`, which lets
        // SQLite satisfy both the outer equality predicates and the
        // inner `MAX(idx)` aggregate without touching the row body.
        // The outer `idx = (SELECT MAX(idx)...)` predicate keeps
        // exactly one row per kind without a GROUP BY + JOIN dance.
        //
        // The `is_stale = 0` predicate is intentionally absent: Decide's
        // pending-reply / acted_on_output gates already key off
        // `is_stale`, and stripping the row before it reaches the
        // snapshot would force a future fix-state Decide row to fall
        // back to a guessed "no prior run" path. The doc's "skip stale"
        // rule belongs to `consecutive_failures`'s scan, not to the
        // latest-per-kind projection. This is also why the existing
        // `idx_process_runs_consecutive_failures` partial index (which
        // is keyed on `WHERE is_stale = 0`) cannot serve this read and
        // the dedicated non-partial index above is required.
        //
        // ORDER BY `kind ASC` matches the port-level stability guarantee
        // so log lines and test assertions stay consistent across
        // SQLite plan changes.
        // The projection is intentionally narrower than `SELECT_COLUMNS`:
        // `RawProcessRow` does not carry `started_at` / `finished_at` /
        // `pid` / `pr_number` / `error_message` / `issue_id` /
        // `run_generation`, so the dedicated decoder below avoids the
        // RFC3339 parse and the `u32` / `u64` conversions for columns the
        // application layer never reads through this surface. Keeping the
        // decoder local also means a future widening of `ProcessRun` (e.g.
        // telemetry columns) does not ripple through the latest-per-kind
        // read path until `RawProcessRow` itself is widened.
        let sql = "SELECT id, kind, idx, state, is_stale, session_id, causes, parsed_output, \
                          acted_on_output, delivered_thread_ids \
                   FROM process_runs \
                   WHERE issue_id = ?1 \
                     AND run_generation = ?2 \
                     AND idx = ( \
                         SELECT MAX(inner_pr.idx) FROM process_runs AS inner_pr \
                         WHERE inner_pr.issue_id = process_runs.issue_id \
                           AND inner_pr.kind = process_runs.kind \
                           AND inner_pr.run_generation = process_runs.run_generation \
                     ) \
                   ORDER BY kind ASC";
        let mut stmt = conn
            .prepare(sql)
            .context("preparing latest_per_kind_in_generation query")?;

        let mapped = stmt
            .query_map(
                params![issue_id, run_generation_i64],
                row_to_raw_process_row,
            )
            .context("executing latest_per_kind_in_generation query")?;

        let mut out = Vec::new();
        for row in mapped {
            out.push(row.context("decoding row for latest_per_kind_in_generation")?);
        }
        Ok(out)
    }

    fn mark_stale(
        &self,
        run_id: i64,
        error_message: &str,
        final_session_id: Option<&str>,
    ) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("process_run repository mutex poisoned"))?;

        let finished_at = Utc::now().to_rfc3339();

        // The stale guard combines `mark_failed`'s terminal-Failed write
        // with the `is_stale = 1` flag and the explicit `parsed_output =
        // NULL` discard. Folding them into a single statement keeps the
        // guarantee `polling-loop.md`'s "Stale guard" section requires —
        // a partial write where `state` flipped Failed but `is_stale`
        // stayed false would silently consume retry budget.
        //
        // Rationale for the individual SET clauses mirrors `mark_failed`:
        // - `parsed_output = NULL` discards anything the agent surfaced;
        //   a future Execute / adapter slice could attach a partial parse
        //   before reap, so writing NULL closes that door rather than
        //   relying on a never-written-elsewhere invariant.
        // - `COALESCE(?2, session_id)` preserves a pre-existing
        //   `session_id` (e.g. from a future Execute spawn-time write)
        //   when the adapter surfaces no final id at exit.
        // - `WHERE state = 'Running'` is the contract gate — startup
        //   recovery / a concurrent reap / the rate-limit slice's own
        //   `is_stale = true` write all flip the row terminal through
        //   different code paths, and the `rows_changed == 0` Err
        //   surfaces the violation rather than swallowing it.
        let rows_changed = conn
            .execute(
                "UPDATE process_runs \
                 SET state = 'Failed', \
                     is_stale = 1, \
                     pid = NULL, \
                     session_id = COALESCE(?2, session_id), \
                     parsed_output = NULL, \
                     error_message = ?3, \
                     finished_at = ?4 \
                 WHERE id = ?1 AND state = 'Running'",
                params![run_id, final_session_id, error_message, finished_at],
            )
            .with_context(|| format!("marking ProcessRun id={run_id} stale"))?;

        if rows_changed == 0 {
            return Err(anyhow!(
                "mark_stale: no Running ProcessRun matched id={run_id} \
                 (row missing or already terminal)"
            ));
        }

        Ok(())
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

    let kind =
        parse_kind(&kind_str).map_err(|e| from_sql_conv_err(2, rusqlite::types::Type::Text, e))?;
    let state = parse_state(&state_str)
        .map_err(|e| from_sql_conv_err(5, rusqlite::types::Type::Text, e))?;

    let causes: Vec<FixingCause> = serde_json::from_str(&causes_json)
        .map_err(|e| from_sql_conv_err(10, rusqlite::types::Type::Text, e.to_string()))?;
    let parsed_output: Option<ParsedOutput> = match parsed_output_json {
        Some(s) => Some(
            serde_json::from_str(&s)
                .map_err(|e| from_sql_conv_err(11, rusqlite::types::Type::Text, e.to_string()))?,
        ),
        None => None,
    };
    let delivered_thread_ids: Vec<String> = serde_json::from_str(&delivered_thread_ids_json)
        .map_err(|e| from_sql_conv_err(13, rusqlite::types::Type::Text, e.to_string()))?;

    let started_at = parse_rfc3339(&started_at_str)
        .map_err(|e| from_sql_conv_err(15, rusqlite::types::Type::Text, e))?;
    let finished_at = match finished_at_str {
        Some(s) => Some(
            parse_rfc3339(&s).map_err(|e| from_sql_conv_err(16, rusqlite::types::Type::Text, e))?,
        ),
        None => None,
    };

    let index = u32::try_from(idx).map_err(|e| {
        from_sql_conv_err(
            3,
            rusqlite::types::Type::Integer,
            format!("idx out of u32 range: {e}"),
        )
    })?;
    let run_generation = u32::try_from(run_generation).map_err(|e| {
        from_sql_conv_err(
            4,
            rusqlite::types::Type::Integer,
            format!("run_generation out of u32 range: {e}"),
        )
    })?;
    let pid = pid
        .map(|p| {
            u32::try_from(p).map_err(|e| {
                from_sql_conv_err(
                    7,
                    rusqlite::types::Type::Integer,
                    format!("pid out of u32: {e}"),
                )
            })
        })
        .transpose()?;
    let pr_number = pr_number
        .map(|n| {
            u64::try_from(n).map_err(|e| {
                from_sql_conv_err(
                    9,
                    rusqlite::types::Type::Integer,
                    format!("pr_number out of u64: {e}"),
                )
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

/// Decode one `process_runs` row into a [`RawProcessRow`].
///
/// The projection mirrors the narrow SELECT used by
/// [`SqliteProcessRunRepository::latest_per_kind_in_generation`]:
///
/// `id, kind, idx, state, is_stale, session_id, causes, parsed_output,
/// acted_on_output, delivered_thread_ids`
///
/// in that order. Keeping the column list local to this decoder means
/// the latest-per-kind read path does not parse `started_at` /
/// `finished_at` / `pid` / `pr_number` / `error_message` — none of which
/// `RawProcessRow` carries.
fn row_to_raw_process_row(row: &Row<'_>) -> rusqlite::Result<RawProcessRow> {
    let id: i64 = row.get(0)?;
    let kind_str: String = row.get(1)?;
    let idx: i64 = row.get(2)?;
    let state_str: String = row.get(3)?;
    let is_stale_int: i64 = row.get(4)?;
    let session_id: Option<String> = row.get(5)?;
    let causes_json: String = row.get(6)?;
    let parsed_output_json: Option<String> = row.get(7)?;
    let acted_on_output_int: i64 = row.get(8)?;
    let delivered_thread_ids_json: String = row.get(9)?;

    let kind =
        parse_kind(&kind_str).map_err(|e| from_sql_conv_err(1, rusqlite::types::Type::Text, e))?;
    let state = parse_state(&state_str)
        .map_err(|e| from_sql_conv_err(3, rusqlite::types::Type::Text, e))?;
    let causes: Vec<FixingCause> = serde_json::from_str(&causes_json)
        .map_err(|e| from_sql_conv_err(6, rusqlite::types::Type::Text, e.to_string()))?;
    let parsed_output: Option<ParsedOutput> = match parsed_output_json {
        Some(s) => Some(
            serde_json::from_str(&s)
                .map_err(|e| from_sql_conv_err(7, rusqlite::types::Type::Text, e.to_string()))?,
        ),
        None => None,
    };
    let delivered_thread_ids: Vec<String> = serde_json::from_str(&delivered_thread_ids_json)
        .map_err(|e| from_sql_conv_err(9, rusqlite::types::Type::Text, e.to_string()))?;
    let index = u32::try_from(idx).map_err(|e| {
        from_sql_conv_err(
            2,
            rusqlite::types::Type::Integer,
            format!("idx out of u32 range: {e}"),
        )
    })?;

    Ok(RawProcessRow {
        run_id: id,
        kind,
        index,
        state,
        is_stale: is_stale_int != 0,
        acted_on_output: acted_on_output_int != 0,
        parsed_output,
        session_id,
        delivered_thread_ids,
        causes,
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

/// Build a `FromSqlConversionFailure` for a row-decoder error.
///
/// `sql_type` matches the actual SQLite storage class for the column
/// being decoded — `Text` for the textual enum / JSON / RFC3339 columns,
/// `Integer` for the numeric columns (`idx`, `run_generation`, `pid`,
/// `pr_number`). Reporting the right type keeps the surfaced error
/// pointing at the genuine storage shape, which matters when this
/// surfaces during DB-corruption debugging — a wrong `Type::Text` tag on
/// a numeric column would send reviewers chasing a non-existent text
/// encoding bug.
fn from_sql_conv_err<E: std::fmt::Display>(
    column: usize,
    sql_type: rusqlite::types::Type,
    message: E,
) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        column,
        sql_type,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            message.to_string(),
        )),
    )
}
