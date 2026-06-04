//! Frozen-input materialization for the agent-runner fix path.
//!
//! Authoritative for: T7.3 of `docs/tasks.md` — "generate
//! `review_threads.json` from persisted snapshots only" — and the
//! per-skill input contract in `docs/architecture/agent-runner.md`:
//!
//! > `review_threads.json` is materialized from persisted trusted
//! > review snapshots, not live tracker text.
//!
//! This module owns the **pure** transformation half of that contract:
//! given a list of [`TrustedReviewSnapshot`]s already loaded through
//! the read port, it returns the `review_threads.json` byte payload
//! the agent skill consumes from `{worktree}/.cupola/inputs/`. The
//! filesystem-write half (clearing stale inputs, putting the bytes
//! into an [`InputBundle`], etc.) is owned by Execute and lands when
//! the per-issue dispatcher slice that wires fix-input assembly into
//! the polling loop arrives.
//!
//! Keeping this function pure is what makes T7.3 testable as a unit
//! and an integration: the integration test (`tests/fix_input_review_threads.rs`)
//! seeds rows through Persist's write surface, reads them back via the
//! T7.3 read surface, and feeds them straight into this function. No
//! tempdir / filesystem fakes are needed to pin the JSON shape.
//!
//! ## Shape and ordering
//!
//! ```json
//! [
//!   {
//!     "thread_id": "PRRT_1",
//!     "comments": [
//!       { "author": "reviewer-bot", "body": "first" },
//!       { "author": "owner",       "body": "second" }
//!     ]
//!   }
//! ]
//! ```
//!
//! Threads are emitted in lexicographic `thread_id` order (the
//! deterministic order the SQL read path already produces in one
//! pass) and comments inside a thread are in chronological
//! `comment_created_at` order. Within-thread chronological order is
//! load-bearing — the agent must read the conversation in the order
//! it actually happened. Between-thread order only needs to be
//! stable; lexicographic `thread_id` is what falls out of the SQL
//! ORDER BY without a window function or a second sort, so this slice
//! commits to that as the contract. See the comment on
//! [`TrustedReviewSnapshotRepository::list_by_issue_and_pr_kind`][port]
//! for why the SQL side commits to that order.
//!
//! ## What's intentionally not here
//!
//! - **Trust filtering.** Persist's write surface already enforces
//!   trust; only trusted comments end up in `trusted_review_snapshots`
//!   in the first place, so re-checking association/login here would
//!   be a second filter against a table that no longer carries
//!   untrusted rows. Compare with cupola-old's `write_review_threads_input`,
//!   which had to re-filter because it consumed live tracker text.
//! - **`path` / `line` per comment.** The v1 schema persists neither
//!   field on `trusted_review_snapshots` (per
//!   `docs/architecture/data-model.md`); the agent skill receives
//!   only `thread_id` + comment text. If a future column lands the
//!   read shape grows via `#[non_exhaustive]` and this function gains
//!   an opt-in field — adding it now would require speculative schema
//!   work outside T7.3.
//! - **`InputBundle` assembly.** The output here is the bytes for
//!   exactly `review_threads.json`. Combining it with `ci_errors.txt`
//!   (materialised by [`ci_errors_input::materialize_ci_errors_txt`][ci])
//!   and handing the merged bundle to the agent runner is owned by
//!   `application::cycle::build_inputs_for_spawn`.
//!
//! [ci]: crate::application::ci_errors_input::materialize_ci_errors_txt
//!
//! [port]: crate::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository::list_by_issue_and_pr_kind

use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result};
use serde::Serialize;

use crate::domain::review_snapshot::TrustedReviewSnapshot;

/// Keep only the snapshots whose `thread_id` is still **unresolved** per
/// the live `observe_pr` observation (issue #277).
///
/// `trusted_review_snapshots` is an append-only frozen ledger — a row is
/// never removed when its thread is resolved. Without this filter, a new
/// review comment on a single thread re-triggers a fix run whose input
/// (`list_by_issue_and_pr_kind`, which has no resolved/delivered
/// predicate) contains every historically-frozen thread, so the agent
/// re-replies to threads the reviewer already resolved. That was the
/// duplicate-reply loop seen on PR #276 (ImplFix runs 52 and 53 both
/// replied to the same four threads).
///
/// `unresolved_thread_ids` is the set Collect captured from the live
/// observation's `!is_resolved` threads (see
/// [`crate::domain::snapshot::PrSnapshot::unresolved_thread_ids`]). The
/// frozen snapshots are already trust-filtered, so intersecting on
/// thread id alone yields exactly "trusted comments on threads still open
/// for discussion". An empty `unresolved_thread_ids` (no PR observed, or
/// every thread resolved) collapses the result to empty — the correct
/// shape for a CI-only fix run, where `materialize_review_threads_json`
/// then emits the stable `[]`.
pub fn filter_to_unresolved_threads(
    snapshots: Vec<TrustedReviewSnapshot>,
    unresolved_thread_ids: &[String],
) -> Vec<TrustedReviewSnapshot> {
    let unresolved: HashSet<&str> = unresolved_thread_ids.iter().map(String::as_str).collect();
    snapshots
        .into_iter()
        .filter(|snapshot| unresolved.contains(snapshot.thread_id.as_str()))
        .collect()
}

/// One thread entry in `review_threads.json`. The two fields together
/// are everything the agent skill needs from a single review thread:
/// the tracker thread identifier (so reply/resolve can target the
/// right thread later in T7.4) and the trusted comment body chain it
/// must respond to.
#[derive(Debug, Serialize)]
struct ReviewThreadEntry<'a> {
    thread_id: &'a str,
    comments: Vec<CommentEntry<'a>>,
}

#[derive(Debug, Serialize)]
struct CommentEntry<'a> {
    author: &'a str,
    body: &'a str,
}

/// Render `review_threads.json` from already-loaded persisted
/// snapshots.
///
/// Pure function: the input is the slice that
/// [`TrustedReviewSnapshotRepository::list_by_issue_and_pr_kind`][port]
/// returned, the output is the byte payload the agent reads from
/// `{worktree}/.cupola/inputs/review_threads.json`. No I/O, no clock,
/// no DB.
///
/// ## Input ordering assumption
///
/// The function trusts the SQL read path's ORDER BY: snapshots arrive
/// in `(thread_id, comment_created_at, comment_id)` order, so a single
/// stable pass groups by `thread_id` while preserving chronological
/// order inside each thread *and* lexicographic order between threads.
/// If a caller hands in an out-of-order slice the function still
/// produces a valid JSON document with one entry per `thread_id`
/// (no panic, no data loss), but the *between-thread* and
/// *within-thread* orders are no longer guaranteed; the integration
/// test pins the order invariant against the real read path so a
/// future refactor that loosens the SQL ORDER BY surfaces as a
/// failing test.
///
/// ## Empty input
///
/// Returns the JSON literal `[]` (as bytes) when no snapshots are
/// supplied. Per the agent-runner doc the file may be omitted entirely
/// when there's nothing to fix, but this function is the wire-format
/// boundary, not the I/O boundary — emitting `[]` here keeps the
/// byte-level contract shape-stable for callers that always write the
/// file.
///
/// [port]: crate::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository::list_by_issue_and_pr_kind
pub fn materialize_review_threads_json(snapshots: &[TrustedReviewSnapshot]) -> Result<Vec<u8>> {
    // Single pass: append each snapshot's comment to the entry whose
    // `thread_id` matches the most recent emit, otherwise start a new
    // entry. The SQL ORDER BY guarantees same-thread rows arrive
    // contiguously, so this preserves the input's between-thread
    // order (= lexicographic `thread_id`, per the SQL ORDER BY) and
    // within-thread chronological order without an intermediate sort.
    //
    // The `HashMap` is a defensive fallback for the case where the
    // caller hands in an out-of-order slice (out-of-port input from a
    // future caller, a fake repo in a test): if a `thread_id` is seen
    // again *after* a different one has been emitted, append to the
    // earlier entry rather than dropping the comment or starting a
    // duplicate thread entry. That keeps the byte payload structurally
    // valid (one entry per `thread_id`) even when the sort precondition
    // is violated, which is the same shape-stability guarantee the
    // empty-input branch above gives.
    let mut entries: Vec<ReviewThreadEntry<'_>> = Vec::new();
    let mut index_for: HashMap<&str, usize> = HashMap::new();

    for snapshot in snapshots {
        let comment = CommentEntry {
            author: snapshot.author_login.as_str(),
            body: snapshot.body.as_str(),
        };
        match index_for.get(snapshot.thread_id.as_str()).copied() {
            Some(idx) => entries[idx].comments.push(comment),
            None => {
                let idx = entries.len();
                entries.push(ReviewThreadEntry {
                    thread_id: snapshot.thread_id.as_str(),
                    comments: vec![comment],
                });
                index_for.insert(snapshot.thread_id.as_str(), idx);
            }
        }
    }

    // `to_vec_pretty` keeps the file diffable when an operator
    // inspects the materialized inputs directory by hand. The agent
    // doesn't care about whitespace either way (it parses JSON), and
    // the existing init-template output style already prefers human-
    // readable formatting.
    serde_json::to_vec_pretty(&entries)
        .context("serializing review_threads.json from persisted snapshots")
}

#[cfg(test)]
mod tests {
    //! Pure-function checks the integration test cannot reach without
    //! its DB scaffolding. The integration test
    //! (`tests/fix_input_review_threads.rs`) is still the primary
    //! T7.3 verification — it exercises the full read-port → pure-
    //! function path against a real SQLite. The unit tests below pin
    //! two narrow invariants:
    //!
    //! - the empty-input shape (`[]`, not `null` / not an error), so
    //!   future serde tweaks can't accidentally swap the empty
    //!   behaviour;
    //! - the out-of-order recovery the doc-comment promises, so a
    //!   later refactor that drops the `HashMap` fallback surfaces
    //!   here rather than as a silently-duplicated thread entry in a
    //!   downstream test.
    //!
    //! The tests return `anyhow::Result<()>` so the repo-wide
    //! `unwrap_used = "deny"` / `expect_used = "deny"` lints stay
    //! happy without sprinkling `.expect(...)` over every fixture
    //! step.
    use anyhow::{Result, anyhow};
    use chrono::{DateTime, Utc};

    use super::*;
    use crate::domain::review_snapshot::PrKind;

    fn snap(thread_id: &str, comment_id: &str, secs: i64) -> Result<TrustedReviewSnapshot> {
        let comment_created_at = DateTime::<Utc>::from_timestamp(secs, 0).ok_or_else(|| {
            anyhow!("from_timestamp must accept fixture seconds {secs} used by this unit test")
        })?;
        Ok(TrustedReviewSnapshot {
            issue_id: 1,
            pr_kind: PrKind::Impl,
            thread_id: thread_id.to_string(),
            comment_id: comment_id.to_string(),
            author_login: "actor".to_string(),
            author_association: "Member".to_string(),
            body: format!("body for {comment_id}"),
            comment_created_at,
            trusted_at: comment_created_at,
        })
    }

    #[test]
    fn empty_input_serializes_to_empty_array() -> Result<()> {
        let bytes = materialize_review_threads_json(&[])?;
        let value: serde_json::Value = serde_json::from_slice(&bytes)?;
        assert_eq!(
            value,
            serde_json::Value::Array(Vec::new()),
            "empty input must materialize as `[]` so callers that always write the file see a stable shape",
        );
        Ok(())
    }

    /// Issue #277: only snapshots whose thread is in the unresolved set
    /// survive — resolved threads (here "B") are dropped even though they
    /// are still in the frozen ledger, so the agent never re-replies to
    /// them. Threads with multiple frozen comments ("A": two comments)
    /// keep all of them as long as the thread is unresolved.
    #[test]
    fn filter_keeps_only_unresolved_thread_snapshots() -> Result<()> {
        let snapshots = vec![
            snap("A", "1", 10)?,
            snap("B", "1", 5)?,
            snap("A", "2", 20)?,
            snap("C", "1", 15)?,
        ];
        // A and C are still open; B was resolved (absent from the set).
        let unresolved = vec!["A".to_string(), "C".to_string()];
        let kept = filter_to_unresolved_threads(snapshots, &unresolved);

        let kept_threads: Vec<&str> = kept.iter().map(|s| s.thread_id.as_str()).collect();
        assert_eq!(
            kept_threads,
            vec!["A", "A", "C"],
            "resolved thread B must be dropped; both A comments and C survive",
        );
        Ok(())
    }

    /// An empty unresolved set (no PR observed, or every thread resolved)
    /// drops everything — the correct shape for a CI-only fix run, which
    /// `materialize_review_threads_json` then renders as `[]`.
    #[test]
    fn filter_with_empty_unresolved_set_drops_all() -> Result<()> {
        let snapshots = vec![snap("A", "1", 10)?, snap("B", "1", 5)?];
        let kept = filter_to_unresolved_threads(snapshots, &[]);
        assert!(
            kept.is_empty(),
            "no unresolved threads must collapse the fix input to empty, got {:?}",
            kept.iter().map(|s| &s.thread_id).collect::<Vec<_>>(),
        );
        Ok(())
    }

    #[test]
    fn interleaved_input_recovers_one_entry_per_thread_id() -> Result<()> {
        // Out-of-order across threads: A, B, A. The SQL ORDER BY would
        // never produce this stream, but a fake repo or a future caller
        // might. The function must still emit exactly two thread entries
        // (one per id), not three or two-with-different-bodies.
        let snapshots = vec![snap("A", "1", 10)?, snap("B", "1", 5)?, snap("A", "2", 20)?];
        let bytes = materialize_review_threads_json(&snapshots)?;
        let value: serde_json::Value = serde_json::from_slice(&bytes)?;
        let arr = value
            .as_array()
            .ok_or_else(|| anyhow!("root must be an array, got {value}"))?;
        assert_eq!(
            arr.len(),
            2,
            "one entry per thread_id, not one per snapshot — got {arr:?}",
        );
        let a_entry = arr
            .iter()
            .find(|v| v["thread_id"] == "A")
            .ok_or_else(|| anyhow!("thread A must appear once in {arr:?}"))?;
        let a_comments = a_entry["comments"]
            .as_array()
            .ok_or_else(|| anyhow!("`comments` must be an array on {a_entry}"))?;
        assert_eq!(
            a_comments.len(),
            2,
            "both A comments must be merged into the single A entry",
        );
        Ok(())
    }
}
