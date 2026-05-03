//! Execute phase of the polling loop.
//!
//! Authoritative for: R-PL.6 (Execute) of the action kinds that have landed
//! so far. T3.6 wires the first slice of Execute by carrying out
//! [`TrackerAction::RejectUntrustedReadyIssue`] through `Tracker::remove_label`.
//! The remaining [`Decision`] fields (`local_actions`, `spawn`,
//! `post_processing`, `git_actions`) are out of scope for this slice and are
//! introduced by their own slices in `docs/tasks.md`.
//!
//! See `docs/architecture/decision.md` for the action contract and
//! `docs/architecture/polling-loop.md` (Phase 6) for execution ordering.
//!
//! ## Best-effort, per spec
//!
//! `tracker_actions` are best-effort per `decision.md`'s Fail-fast vs
//! best-effort table: a failure removing the untrusted label must not stop
//! other actions for the same issue, and must never propagate as an Execute
//! error. The function therefore logs and continues on every per-action
//! error rather than short-circuiting. The [`Result`] return type is kept
//! for the future fail-fast action kinds (`spawn`, `post_processing`) so
//! call sites do not change shape when those land.
//!
//! ## Production wiring is deferred on purpose
//!
//! Like `decide_idle`, this function has no production caller in this
//! slice: the polling loop's Persist/Execute orchestration is not yet
//! built, and Decide is still only invoked by tests. Today the only
//! end-to-end exercise is the `tests/reject_untrusted_ready.rs`
//! integration test; widening Execute into the daemon cycle is the job of
//! the slices that introduce the remaining action kinds.
//!
//! ## Why not a `match` on every variant
//!
//! [`TrackerAction`] is `#[non_exhaustive]` and currently carries one
//! variant. A `match` here would either reject the unhandled variants the
//! later slices add (locking this slice into them) or use `_ => {}` and
//! silently absorb future emissions. The explicit per-variant `if let`
//! pattern keeps the unhandled-variant story honest: when a new action
//! lands, it is a clippy / compile-time push to come back here, not a
//! silent no-op.

use anyhow::Result;

use crate::application::port::tracker::Tracker;
use crate::domain::decision::{Decision, TrackerAction};
use crate::domain::tracker::READY_LABEL;

/// Run the `tracker_actions` half of `decision` for one issue.
///
/// `issue_number` is the tracker-side number used by every tracker write;
/// it lives outside [`Decision`] because the action variants stay
/// tracker-neutral and per-issue context is supplied by the caller (in the
/// future polling loop, that caller is the per-issue dispatcher).
///
/// Failures from individual actions are logged via `tracing::warn!` and the
/// function continues to the next action. Per `decision.md` this matches the
/// best-effort contract: a tracker outage must not abort an issue's Execute
/// path, and the next cycle will re-emit the same action if Decide still
/// matches the row that produced it.
pub async fn execute_tracker_actions<T>(
    tracker: &T,
    issue_number: u64,
    actions: &[TrackerAction],
) -> Result<()>
where
    T: Tracker + ?Sized,
{
    for action in actions {
        if matches!(action, TrackerAction::RejectUntrustedReadyIssue) {
            // MVP scope per `decision.md`: remove the untrusted
            // `agent:ready` label only, no tracker comment. The label name
            // is sourced from `READY_LABEL` so a future rename stays in
            // one place.
            if let Err(error) = tracker.remove_label(issue_number, READY_LABEL).await {
                tracing::warn!(
                    issue_number,
                    error = %error,
                    "RejectUntrustedReadyIssue: remove_label failed; continuing per best-effort contract",
                );
            }
        }
    }
    Ok(())
}

/// Run every action half of `decision` Execute owns today, in field order.
///
/// T3.6 wires only `tracker_actions`; the other action lists are forwarded
/// unchanged for now. Keeping the dispatch entry point in place from the
/// start lets the future slices that introduce `local_actions` / `spawn` /
/// `post_processing` / `git_actions` slot in without rewriting call sites.
pub async fn execute_decision<T>(tracker: &T, issue_number: u64, decision: &Decision) -> Result<()>
where
    T: Tracker + ?Sized,
{
    execute_tracker_actions(tracker, issue_number, &decision.tracker_actions).await
}
