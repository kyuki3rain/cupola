//! Port for persisting issues discovered from the tracker.
//!
//! T2.3 only needs the single behaviour Discover requires: insert a fresh
//! `Idle` row when the tracker reports a ready-labelled open issue we have
//! never seen before. Later slices will extend the trait with reads and
//! state/metadata updates as those use cases land.

use anyhow::Result;

use crate::domain::tracker::OpenIssueRecord;

/// Outbound port for the `issues` table.
///
/// Implementations must be safe to share across tasks (`Send + Sync`) so the
/// daemon can hand the same handle to Discover, Persist, and (later) Execute.
pub trait IssueRepository: Send + Sync {
    /// Insert `record` as a new `Idle` issue. If a row already exists for
    /// the same `tracker_issue_number`, leave it untouched and return `false`.
    /// Returning `true` means a brand new row was created by this call.
    ///
    /// Idempotency on `tracker_issue_number` matters because Discover is
    /// re-entered every cycle: an issue that was inserted last cycle must
    /// not be touched again.
    fn insert_idle_if_absent(&self, record: &OpenIssueRecord) -> Result<bool>;
}
