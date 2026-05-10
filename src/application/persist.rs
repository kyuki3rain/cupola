//! Persist phase of the polling loop.
//!
//! Authoritative for: `docs/architecture/polling-loop.md` Phase 5 — the
//! per-cycle write surface that turns a [`Decision`] and the trusted
//! review snapshots gathered during Collect into durable `issues` and
//! `trusted_review_snapshots` rows.
//!
//! Two free functions live here:
//!
//! - [`persist_decision`] applies `Decision.next_state` plus
//!   `Decision.metadata_updates` for one issue in a single atomic
//!   write. The cycle calls it before Execute; if it returns `Err`,
//!   the cycle skips Execute for that issue this cycle per
//!   `polling-loop.md` ("If either write fails for an issue, Execute
//!   is skipped for that issue this cycle").
//! - [`persist_trusted_snapshots`] writes immutable trusted-comment
//!   snapshots through `insert_if_absent`. The unique key
//!   `(issue_id, pr_kind, comment_id)` makes the call idempotent on
//!   re-observation, so re-running a cycle against the same comment
//!   stream is a no-op for already-persisted rows.
//!
//! ## Why a free function and not a struct
//!
//! Mirrors the structural choice in [`crate::application::resolve`],
//! [`crate::application::collect`], and [`crate::application::execute`]:
//! the Persist phase is one composition step, not a stateful object.
//! `persist_decision` takes the trait object directly so the cycle's
//! per-issue isolation boundary can call it via `&dyn IssueRepository`
//! without an extra carrier struct.
//!
//! ## Why state and metadata in one transaction
//!
//! `Decision.next_state` and `Decision.metadata_updates` (today only
//! `ci_fix_count`) belong to the same Decide output for one issue.
//! Splitting them across two SQL writes would let the next cycle see
//! the new state with a stale `ci_fix_count` (or vice versa) if a
//! crash landed between them — which would silently misroute the
//! `*ReviewWaiting -> *Fixing` retry-budget rows in
//! `state-machine.md`. The atomicity boundary lives at the port
//! ([`IssueRepository::apply_persist_writes`]) so this function is
//! just one call.

use anyhow::{Context, Result};

use crate::application::port::issue_repository::IssueRepository;
use crate::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository;
use crate::domain::decision::Decision;
use crate::domain::review_snapshot::NewTrustedReviewSnapshot;

/// Persist `Decision.next_state` plus `Decision.metadata_updates` for
/// one issue. Routes through
/// [`IssueRepository::apply_persist_writes`] so both writes happen as
/// one atomic SQL update.
///
/// `tracker_issue_number` keys the row Persist applies to — same key
/// every other application-layer write surface uses so callers do not
/// have to reach for the SQLite-internal `issues.id`.
///
/// Errors returned here are the cycle's "skip Execute for this issue"
/// signal: the cycle wiring catches the `Err` at the per-issue
/// isolation boundary in [`crate::application::cycle::cycle`] and
/// continues with the next issue.
pub async fn persist_decision(
    issue_repo: &dyn IssueRepository,
    tracker_issue_number: u64,
    decision: &Decision,
) -> Result<()> {
    issue_repo
        .apply_persist_writes(
            tracker_issue_number,
            decision.next_state,
            &decision.metadata_updates,
        )
        .with_context(|| format!("persisting decision for tracker issue #{tracker_issue_number}"))
}

/// Persist every trusted-review snapshot candidate Collect produced
/// this cycle through `insert_if_absent`. Per
/// `docs/architecture/metadata.md`'s "Trusted review snapshots"
/// table, the table is INSERT-only: the unique key
/// `(issue_id, pr_kind, comment_id)` rules out double-snapshotting
/// the same comment on re-observation, and the `body` text is
/// frozen at first write.
///
/// The slice is processed in order so a partial failure (the cycle
/// crashes between two inserts) leaves a deterministic suffix of
/// candidates unwritten. Re-running the cycle is safe because every
/// already-persisted row is short-circuited at the `INSERT OR
/// IGNORE` layer. Returning `Err` on the first failure is the
/// fail-closed behaviour `polling-loop.md` calls out:
/// "Immutable snapshot persistence is the security-critical
/// fail-closed boundary."
pub async fn persist_trusted_snapshots(
    snapshot_repo: &dyn TrustedReviewSnapshotRepository,
    candidates: &[NewTrustedReviewSnapshot],
) -> Result<()> {
    for candidate in candidates {
        snapshot_repo.insert_if_absent(candidate).with_context(|| {
            format!(
                "persisting trusted review snapshot for issue_id={}, pr_kind={}, comment_id={}",
                candidate.issue_id, candidate.pr_kind, candidate.comment_id,
            )
        })?;
    }
    Ok(())
}
