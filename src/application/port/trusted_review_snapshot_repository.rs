//! Port for persisting trusted review-comment snapshots.
//!
//! T7.1 shipped the smallest viable surface: the Persist-owned write
//! that records one newly trusted, not-yet-snapshotted comment. T7.3
//! adds the first read consumer (frozen-input materialization for
//! `review_threads.json`); Collect's "already snapshotted" filter is
//! still deferred until its own slice lands.
//!
//! Per `docs/architecture/metadata.md`'s "Trusted review snapshots"
//! section, snapshot text is immutable once written. Re-observation of
//! the same `(issue_id, pr_kind, comment_id)` is therefore a no-op rather
//! than an UPDATE, which the `INSERT OR IGNORE` semantics on the unique
//! key implement directly.

use anyhow::Result;

use crate::domain::review_snapshot::{NewTrustedReviewSnapshot, PrKind, TrustedReviewSnapshot};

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

    /// List every persisted snapshot for `(issue_id, pr_kind)`.
    ///
    /// Used by T7.3's frozen-input materialization to build
    /// `review_threads.json` from persisted text only — per
    /// `docs/architecture/agent-runner.md` and
    /// `docs/architecture/polling-loop.md` the fix-input path must
    /// never read live tracker text. The implementation must:
    ///
    /// - scope rows to the requested `(issue_id, pr_kind)` so the
    ///   Design and Impl sides stay isolated even when the same
    ///   `comment_id` appears under both,
    /// - return rows in `(thread_id, comment_created_at, comment_id)`
    ///   order so the materialization function sees a deterministic
    ///   stream — comment ordering inside a thread is by tracker
    ///   timestamp, and `comment_id` is the deterministic tie-breaker
    ///   if two comments somehow share a timestamp.
    fn list_by_issue_and_pr_kind(
        &self,
        issue_id: i64,
        pr_kind: PrKind,
    ) -> Result<Vec<TrustedReviewSnapshot>>;
}
