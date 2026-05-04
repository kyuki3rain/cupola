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
//! ## Compile-time push for new variants
//!
//! [`TrackerAction`] is `#[non_exhaustive]` for *external* crates only.
//! The dispatcher below lives in the same crate as the enum, so an
//! exhaustive `match` without a wildcard arm compiles today and turns
//! into a hard build error the moment a new variant lands. That is the
//! compile-time push later slices need: an `if let` / `match _ => {}`
//! shape would silently no-op on the new variant and let it ship as a
//! dropped action.

use std::path::Path;

use anyhow::{Context, Result};

use crate::application::port::git_worktree::GitWorktree;
use crate::application::port::tracker::Tracker;
use crate::domain::decision::{Decision, PostProcessingAction, TrackerAction};
use crate::domain::tracker::{CreatePrRequest, READY_LABEL};

/// Run the `post_processing` half of `decision` for one issue.
///
/// `worktree_path` is the absolute path of the issue's worktree
/// (`{repo_root}/.cupola/worktrees/{feature_name}`). It lives outside
/// [`PostProcessingAction`] because Decide's pure-function output stays
/// branch-aware but filesystem-agnostic per
/// `docs/architecture/decision.md`; the per-issue dispatcher (a future
/// polling-loop slice) reads `Issue.worktree_path` and supplies it here.
///
/// Per `decision.md`'s "Fail-fast vs best-effort" table, the chain is
/// fail-fast: the first error short-circuits the loop and propagates as
/// `Err` so Execute can stop subsequent post-processing for this issue
/// (`acted_on_output` stays `false`; the next cycle re-emits the same
/// chain). T6.1 wired the `Push` arm; T6.5 adds the `CreatePr` arm so the
/// design-side `Push + CreatePr` chain that `decide_design_running` emits
/// has somewhere to land. `ReplyAndResolveThread` (T7.4) is still
/// deferred behind the `#[non_exhaustive]` boundary on
/// [`PostProcessingAction`].
///
/// `CreatePr` returns the tracker-side PR number on success. The deferred
/// `mark_pr_created` write per `docs/architecture/decision.md` belongs to
/// the per-issue dispatcher slice that wires this function into the
/// polling loop; today this function only carries out the chain itself.
pub async fn execute_post_processing<W, T>(
    worktree: &W,
    tracker: &T,
    worktree_path: &Path,
    actions: &[PostProcessingAction],
) -> Result<()>
where
    W: GitWorktree + ?Sized,
    T: Tracker + ?Sized,
{
    for action in actions {
        // Exhaustive match by design — see the module doc. Adding a new
        // `PostProcessingAction` variant must require an explicit arm here,
        // not a silent no-op via `_ => {}` or `if let`.
        match action {
            PostProcessingAction::Push { run_id, branch } => {
                worktree.push(worktree_path, branch).with_context(|| {
                    format!(
                        "Push (run_id={run_id}) failed for branch {branch} in worktree {}",
                        worktree_path.display(),
                    )
                })?;
            }
            PostProcessingAction::CreatePr {
                run_id,
                head,
                base,
                title,
                body,
                strip_close_keywords,
            } => {
                // The tracker port already takes a `CreatePrRequest`, so
                // the dispatcher arm is a near-1:1 forwarding step. The
                // returned PR number is intentionally dropped here: the
                // deferred `mark_pr_created` write that consumes it is
                // owned by the per-issue dispatcher slice that wires this
                // function into the polling loop. Keeping the dispatcher
                // arm narrow here means that future slice can plug in
                // without reshaping the chain.
                let req = CreatePrRequest {
                    head: head.clone(),
                    base: base.clone(),
                    title: title.clone(),
                    body: body.clone(),
                    strip_close_keywords: *strip_close_keywords,
                };
                tracker.create_or_find_pr(req).await.with_context(|| {
                    format!(
                        "CreatePr (run_id={run_id}) failed for head {head} \
                         against base {base}",
                    )
                })?;
            }
        }
    }
    Ok(())
}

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
        // Exhaustive match by design — see the module doc. Adding a new
        // `TrackerAction` variant must require an explicit arm here, not a
        // silent no-op via `_ => {}` or `if let`.
        match action {
            TrackerAction::RejectUntrustedReadyIssue => {
                // MVP scope per `decision.md`: remove the untrusted
                // `agent:ready` label only, no tracker comment. The label
                // name is sourced from `READY_LABEL` so a future rename
                // stays in one place.
                if let Err(error) = tracker.remove_label(issue_number, READY_LABEL).await {
                    tracing::warn!(
                        issue_number,
                        error = %error,
                        "RejectUntrustedReadyIssue: remove_label failed; \
                         continuing per best-effort contract",
                    );
                }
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

#[cfg(test)]
mod tests {
    //! Unit tests for the best-effort contract.
    //!
    //! `tests/reject_untrusted_ready.rs` covers the success path through a
    //! Collect → Decide → Execute integration. The unit tests below pin
    //! the side of the contract that integration cannot reach without an
    //! adapter that fails on demand: tracker errors must be swallowed so
    //! `tracker_actions` stay best-effort per
    //! `docs/architecture/decision.md`. The current `GithubTracker` stub
    //! always errors, so this is also the regression guard that catches
    //! a future change accidentally propagating that Err once the real
    //! adapter lands.
    use std::sync::atomic::{AtomicUsize, Ordering};

    use anyhow::anyhow;
    use async_trait::async_trait;

    use super::*;
    use crate::domain::tracker::{CreatePrRequest, LabelActorCtx, OpenIssueRecord, TrustOutcome};

    /// Tracker fake whose `remove_label` always fails. Counts invocations
    /// so the test asserts the dispatcher reached the call site (and is
    /// not, say, silently skipping the action).
    struct FailingTracker {
        remove_label_calls: AtomicUsize,
    }

    impl FailingTracker {
        fn new() -> Self {
            Self {
                remove_label_calls: AtomicUsize::new(0),
            }
        }

        fn remove_label_call_count(&self) -> usize {
            self.remove_label_calls.load(Ordering::SeqCst)
        }
    }

    #[async_trait]
    impl Tracker for FailingTracker {
        async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
            panic!("FailingTracker::list_open_issues must not be called from execute tests");
        }

        async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
            panic!(
                "FailingTracker::check_label_actor must not be called \
                 (issue #{}, label {:?})",
                ctx.issue_number, ctx.label,
            );
        }

        async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
            self.remove_label_calls.fetch_add(1, Ordering::SeqCst);
            Err(anyhow!("simulated tracker outage"))
        }

        async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
            panic!("FailingTracker::create_or_find_pr must not be called from execute tests");
        }
    }

    #[tokio::test]
    async fn execute_tracker_actions_swallows_remove_label_error() {
        let tracker = FailingTracker::new();
        let actions = vec![TrackerAction::RejectUntrustedReadyIssue];

        let result = execute_tracker_actions(&tracker, 7, &actions).await;

        assert!(
            result.is_ok(),
            "best-effort contract: execute_tracker_actions must return Ok even when \
             remove_label errors, so the per-issue Execute path keeps moving",
        );
        assert_eq!(
            tracker.remove_label_call_count(),
            1,
            "the dispatcher must have actually invoked remove_label once \
             (otherwise the success-looking Ok would be a false positive)",
        );
    }

    #[tokio::test]
    async fn execute_tracker_actions_continues_after_failed_action() {
        // Two RejectUntrustedReadyIssue actions on the same list: the
        // first one's error must not stop the second from being
        // attempted. This guards against a future regression that
        // short-circuits the loop on the first Err.
        let tracker = FailingTracker::new();
        let actions = vec![
            TrackerAction::RejectUntrustedReadyIssue,
            TrackerAction::RejectUntrustedReadyIssue,
        ];

        let result = execute_tracker_actions(&tracker, 7, &actions).await;

        assert!(result.is_ok());
        assert_eq!(
            tracker.remove_label_call_count(),
            2,
            "both actions must reach remove_label even though the first errored",
        );
    }

    #[tokio::test]
    async fn execute_decision_swallows_remove_label_error() {
        // Same contract through the public `execute_decision` entry point
        // the integration test uses, so a future regression on the
        // dispatcher wrapper alone is also caught.
        let tracker = FailingTracker::new();
        let decision = Decision {
            tracker_actions: vec![TrackerAction::RejectUntrustedReadyIssue],
            ..Decision::stay(crate::domain::state::State::Idle)
        };

        let result = execute_decision(&tracker, 7, &decision).await;

        assert!(result.is_ok());
        assert_eq!(tracker.remove_label_call_count(), 1);
    }
}
