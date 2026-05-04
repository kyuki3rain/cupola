//! Port for persisting `ProcessRun` rows.
//!
//! T5.1 introduces the storage primitive itself: the Execute-owned INSERT
//! that admits a freshly-spawned agent as `Running`, plus the read path
//! that Resolve / startup recovery uses to find still-running rows. T5.5
//! adds the success-path terminal write (`mark_succeeded`); T5.6 adds the
//! parse-failure (and, by re-use, future non-zero-exit) terminal write
//! (`mark_failed`).
//!
//! Later slices grow the surface as their owners land — the stale-guard
//! write (Resolve, T5.7), the consecutive-failure scan (Decide), the
//! immediate `pid` / `session_id` writes (Execute), and the deferred
//! `pr_number` / `acted_on_output` writes (Execute). Adding them ahead
//! of their owning slice would couple this port to behaviors whose
//! semantics are not yet pinned by a failing test.

use anyhow::Result;

use crate::domain::process_run::{NewProcessRun, ParsedOutput, ProcessRun};

/// Outbound port for the `process_runs` table.
///
/// Implementations must be safe to share across tasks (`Send + Sync`) so
/// the daemon can hand the same handle to Execute and Resolve once those
/// slices wire it in.
pub trait ProcessRunRepository: Send + Sync {
    /// Insert a fresh row owned by Execute on admission per
    /// `docs/architecture/metadata.md`'s "Whole-row INSERT" entry. The
    /// row starts in `state = Running`, with `is_stale = false`,
    /// `acted_on_output = false`, and `delivered_thread_ids = []` per the
    /// metadata "INSERT as ..." defaults.
    ///
    /// Returns the new row's primary key. Callers persist it on the
    /// in-memory handle so later updates (`pid`, terminal state) can
    /// target the correct row.
    fn insert_running(&self, new: &NewProcessRun) -> Result<i64>;

    /// Return every `process_runs` row whose `state` is currently
    /// `Running`, in ascending `id` order so observation is stable across
    /// Resolve passes and tests.
    ///
    /// Resolve scans this set every cycle to reap exited processes;
    /// startup recovery scans the same set to flip orphaned `Running`
    /// rows to `is_stale = true`. Both consumers read whole rows, not
    /// just primary keys, so the projection includes every field
    /// `ProcessRun` exposes.
    fn list_running(&self) -> Result<Vec<ProcessRun>>;

    /// Flip a `Running` row to terminal `Succeeded` and persist the
    /// adapter-parsed output. Resolve's success-path write per the
    /// `state UPDATE -> Succeeded`, `pid CLEAR`,
    /// `session_id SET / overwrite`, and `parsed_output SET` rows in
    /// `docs/architecture/metadata.md`.
    ///
    /// Behaviour:
    ///
    /// - Sets `state = 'Succeeded'`, clears `pid`, stamps `finished_at =
    ///   now()`, and writes `parsed_output` as JSON.
    /// - When `final_session_id` is `Some(_)`, overwrites the existing
    ///   `session_id` column. When `None`, the existing value is left
    ///   untouched (per metadata: "SET / overwrite ... if backend
    ///   surfaces authoritative final session ID on exit"). This
    ///   protects a future Execute-side write that records `session_id`
    ///   immediately after spawn from being clobbered when the adapter
    ///   has no final id to surface.
    /// - Gated by `state = 'Running'` so a row already flipped terminal
    ///   (by the stale guard, by startup recovery, or by a concurrent
    ///   reap) is not overwritten. A no-op match surfaces as `Err` so
    ///   callers see the contract violation rather than a silent skip.
    fn mark_succeeded(
        &self,
        run_id: i64,
        parsed_output: &ParsedOutput,
        final_session_id: Option<&str>,
    ) -> Result<()>;

    /// Flip a `Running` row to terminal `Failed` and persist a
    /// human-readable failure detail. Resolve's failure-path write per
    /// the `state UPDATE -> Failed`, `pid CLEAR`, `session_id SET /
    /// overwrite`, and `parsed_output SET None` rows in
    /// `docs/architecture/metadata.md`. The `error_message` /
    /// `finished_at` columns themselves are pinned in
    /// `docs/architecture/data-model.md`; the trigger flows that write
    /// them are in `docs/architecture/polling-loop.md`.
    ///
    /// T5.6 introduces this surface for the parse-failure branch (clean
    /// exit, adapter could not produce a typed `ParsedOutput`). Per the
    /// metadata table the same write also covers the non-zero-exit
    /// branch owned by a later slice — both surface as a `Failed` row
    /// with `is_stale = false`. The stale-guard / post-spawn rate-limit
    /// branches (which set `is_stale = true`) are deliberately not
    /// folded in: they belong to T5.7 and the rate-limit slice and need
    /// a different write surface.
    ///
    /// Behaviour:
    ///
    /// - Sets `state = 'Failed'`, clears `pid`, stamps `finished_at =
    ///   now()`, writes `error_message`, and explicitly clears
    ///   `parsed_output` so a row that once had a stale parse cannot
    ///   leave its prior payload visible after being re-marked.
    /// - When `final_session_id` is `Some(_)`, overwrites the existing
    ///   `session_id` column. When `None`, the existing value is left
    ///   untouched (per metadata: "SET / overwrite ... if backend
    ///   surfaces authoritative final session ID on exit"). A future
    ///   `Continue` retry needs the authoritative session id even when
    ///   the prior run could not be parsed.
    /// - Leaves `is_stale` untouched. Rows arrive here with `is_stale =
    ///   false` from the INSERT default; the two writers that flip it to
    ///   true (stale guard, post-spawn rate-limit) own their own write
    ///   surface and do not flow through this method.
    /// - Gated by `state = 'Running'` so a row already flipped terminal
    ///   (by the stale guard, by startup recovery, or by a concurrent
    ///   reap) is not overwritten. A no-op match surfaces as `Err` so
    ///   callers see the contract violation rather than a silent skip.
    fn mark_failed(
        &self,
        run_id: i64,
        error_message: &str,
        final_session_id: Option<&str>,
    ) -> Result<()>;
}
