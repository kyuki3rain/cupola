//! Port for persisting trusted review-comment snapshots.
//!
//! T7.1 ships the smallest viable surface: the Persist-owned write that
//! records one newly trusted, not-yet-snapshotted comment. Read paths are
//! deferred to the slices that consume them — Collect's
//! "already snapshotted" filter and T7.3's frozen-input materialization —
//! so this trait only carries the write surface for now.
//!
//! Per `docs/architecture/metadata.md`'s "Trusted review snapshots"
//! section, snapshot text is immutable once written. Re-observation of
//! the same `(issue_id, pr_kind, comment_id)` is therefore a no-op rather
//! than an UPDATE, which the `INSERT OR IGNORE` semantics on the unique
//! key implement directly.

use anyhow::Result;

use crate::domain::review_snapshot::NewTrustedReviewSnapshot;

/// Outbound port for the `trusted_review_snapshots` table.
///
/// Implementations must be safe to share across tasks (`Send + Sync`)
/// because the daemon hands the same handle to every per-cycle Persist
/// invocation.
pub trait TrustedReviewSnapshotRepository: Send + Sync {
    /// Insert one trusted review-comment snapshot. Idempotent on the
    /// unique key `(issue_id, pr_kind, comment_id)` — re-observing the
    /// same comment must not modify the previously persisted row, in
    /// particular not the `body` text. `trusted_at` is stamped from the
    /// adapter clock at INSERT time.
    ///
    /// Returns:
    /// - `Ok(true)` if the call inserted a brand new row, i.e. this was
    ///   the first time `(issue_id, pr_kind, comment_id)` was observed.
    /// - `Ok(false)` if the row already existed. The previously persisted
    ///   row is left untouched (no overwrite, no `trusted_at` refresh).
    fn insert_if_absent(&self, snapshot: &NewTrustedReviewSnapshot) -> Result<bool>;
}
