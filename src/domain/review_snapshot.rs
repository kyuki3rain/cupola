//! Domain types for the trusted review-comment snapshot row defined in
//! `docs/architecture/data-model.md`.
//!
//! T7.1 introduces the type and the storage layer behind it. Persist owns
//! the only write surface (`insert_if_absent`) per
//! `docs/architecture/metadata.md`'s "Trusted review snapshots" section,
//! so this module is intentionally limited to the shape that surface
//! needs. Read paths are owned by future slices: Collect's "already
//! snapshotted" filter and T7.3's frozen-input materialization.
//!
//! `PrKind` is deliberately a separate enum from `ProcessRunKind`. The
//! data-model spec restricts the value to `Design | Impl` (PR-level),
//! whereas `ProcessRunKind` also carries `DesignFix` / `ImplFix`
//! variants for fix runs that produce no PR. Conflating the two would
//! force callers to handle impossible variants on every match.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Which side of the workflow this snapshot belongs to. Matches the
/// `Design | Impl` vocabulary used by `docs/architecture/data-model.md`'s
/// "Trusted review snapshots" table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PrKind {
    Design,
    Impl,
}

impl PrKind {
    /// Canonical persisted form. Must round-trip with the SQL `pr_kind`
    /// text column, which is also the value the unique key is enforced
    /// over: `(issue_id, pr_kind, comment_id)`. The textual variant tags
    /// match `ProcessRunKind`'s spelling for the matching variants so
    /// later joins or cross-references stay readable.
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Design => "Design",
            Self::Impl => "Impl",
        }
    }
}

impl std::fmt::Display for PrKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Input shape Persist hands to [`TrustedReviewSnapshotRepository::insert_if_absent`].
///
/// Mirrors the columns named in `docs/architecture/data-model.md`'s
/// "Trusted review snapshots" table, with one omission: `trusted_at` is
/// stamped by the adapter at INSERT time rather than supplied here, the
/// same convention `process_runs.started_at` follows. That keeps a single
/// authoritative clock per write surface and removes the need for callers
/// to thread `Utc::now()` through their construction sites.
///
/// Intentionally not `#[non_exhaustive]`, mirroring `NewProcessRun`:
/// "New*" insert shapes are exhausted by the slice that introduces the
/// table, and the persisted side (when a read path lands) is what should
/// carry the `#[non_exhaustive]` extension boundary.
///
/// [`TrustedReviewSnapshotRepository::insert_if_absent`]: crate::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository::insert_if_absent
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewTrustedReviewSnapshot {
    pub issue_id: i64,
    pub pr_kind: PrKind,
    pub thread_id: String,
    pub comment_id: String,
    pub author_login: String,
    pub author_association: String,
    pub body: String,
    pub comment_created_at: DateTime<Utc>,
}

/// Read-side projection of one persisted `trusted_review_snapshots`
/// row, exposed by [`TrustedReviewSnapshotRepository::list_by_issue_and_pr_kind`].
///
/// T7.3's frozen-input materialization is the first read consumer of
/// the table, so the projection lands in this slice rather than at
/// T7.1. It carries every column listed in
/// `docs/architecture/data-model.md`'s "Trusted review snapshots"
/// table — including `trusted_at`, which is stamped by the write
/// surface and round-tripped here so any future read path that needs
/// to differentiate "old" vs "newly trusted" snapshots can do so
/// without a second query.
///
/// Marked `#[non_exhaustive]` because the persisted side is the
/// extension boundary the data-model doc tracks: future columns
/// (`resolved_at`, ordering hints, …) will be added without forcing
/// every read consumer to update its destructuring patterns.
///
/// [`TrustedReviewSnapshotRepository::list_by_issue_and_pr_kind`]: crate::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository::list_by_issue_and_pr_kind
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct TrustedReviewSnapshot {
    pub issue_id: i64,
    pub pr_kind: PrKind,
    pub thread_id: String,
    pub comment_id: String,
    pub author_login: String,
    pub author_association: String,
    pub body: String,
    pub comment_created_at: DateTime<Utc>,
    pub trusted_at: DateTime<Utc>,
}
