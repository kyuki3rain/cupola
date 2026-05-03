//! Port for persisting `ProcessRun` rows.
//!
//! T5.1 introduces the storage primitive itself: the Execute-owned INSERT
//! that admits a freshly-spawned agent as `Running`, plus the read path
//! that Resolve / startup recovery uses to find still-running rows.
//!
//! Later slices grow the surface as their owners land — `mark_succeeded`
//! and `mark_failed` (Resolve, T5.5/T5.6), the stale-guard write
//! (Resolve, T5.7), the consecutive-failure scan (Decide), the immediate
//! `pid` / `session_id` writes (Execute), and the deferred `pr_number` /
//! `acted_on_output` writes (Execute). Adding them now would couple T5.1
//! to behaviors whose owners are not yet implemented and would burden
//! the failing test this slice ships with assertions it cannot
//! meaningfully exercise.

use anyhow::Result;

use crate::domain::process_run::{NewProcessRun, ProcessRun};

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
}
