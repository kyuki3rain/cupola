//! Port for persisting `ProcessRun` rows.
//!
//! T5.1 introduces the storage primitive itself: the Execute-owned INSERT
//! that admits a freshly-spawned agent as `Running`, plus the read path
//! that Resolve / startup recovery uses to find still-running rows. T5.5
//! adds the success-path terminal write (`mark_succeeded`); T5.6 adds the
//! parse-failure (and, by re-use, future non-zero-exit) terminal write
//! (`mark_failed`); T5.7 adds the stale-guard terminal write
//! (`mark_stale`) that flips the row to `Failed` + `is_stale = true` when
//! the issue's `state` changed between admission and reap.
//!
//! Later slices grow the surface as their owners land — the
//! consecutive-failure scan (Decide), the immediate `pid` / `session_id`
//! writes (Execute), and the deferred `pr_number` / `acted_on_output`
//! writes (Execute). Adding them ahead of their owning slice would couple
//! this port to behaviors whose semantics are not yet pinned by a failing
//! test.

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
    /// overwrite`, `parsed_output SET None`, `finished_at SET`, and
    /// `error_message SET` rows in `docs/architecture/metadata.md`.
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

    /// Flip a `Running` row to terminal `Failed` + `is_stale = true` and
    /// drop any agent-surfaced output. Resolve's stale-guard write per
    /// the `is_stale SET true | Resolve | registered_state !=
    /// current_state at reap`, `parsed_output SET None | ... or stale
    /// guard`, and `error_message SET | ... or stale guard` rows in
    /// `docs/architecture/metadata.md`.
    ///
    /// T5.7 introduces this surface for the case where the issue's
    /// `state` column changed between admission (`registered_state`) and
    /// reap (`current_state`). Per `docs/architecture/polling-loop.md`'s
    /// "Stale guard" section: "When a run is stale, its output must not
    /// affect workflow retry logic or post-processing decisions. Resolve
    /// therefore discards `parsed_output` for stale runs."
    ///
    /// Behaviour:
    ///
    /// - Sets `state = 'Failed'`, `is_stale = 1`, clears `pid`, stamps
    ///   `finished_at = now()`, writes `error_message`, and explicitly
    ///   clears `parsed_output` so a payload the agent surfaced cannot
    ///   leak past the guard. Even though stale runs are skipped by
    ///   `consecutive_failures` accounting (per the `is_stale=true` rule
    ///   in `docs/architecture/data-model.md`), Decide also relies on
    ///   `parsed_output` being absent so post-processing can never act on
    ///   discarded output by mistake.
    /// - When `final_session_id` is `Some(_)`, overwrites the existing
    ///   `session_id` column. When `None`, the existing value is left
    ///   untouched. A future `Continue` retry needs the authoritative
    ///   session id even though *this* run is being discarded.
    /// - Gated by `state = 'Running'` so a row already flipped terminal
    ///   (by startup recovery, by a concurrent reap, or by the rate-limit
    ///   slice's own `is_stale = true` write surface) is not overwritten.
    ///   A no-op match surfaces as `Err` so callers see the contract
    ///   violation rather than a silent skip.
    ///
    /// The post-spawn rate-limit branch (`AgentExit.rate_limit =
    /// Some(_)`) also needs `Failed + is_stale = true`, but its
    /// `error_message` shape and the failing test that pins it belong to
    /// a separate slice. The two write surfaces are deliberately distinct
    /// so each slice's primary verification can pin the wording it owns.
    fn mark_stale(
        &self,
        run_id: i64,
        error_message: &str,
        final_session_id: Option<&str>,
    ) -> Result<()>;
}
