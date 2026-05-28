//! Execute phase of the polling loop.
//!
//! Authoritative for: R-PL.6 (Execute) of the action kinds that have landed
//! so far. T3.6 wired the first slice of Execute by carrying out
//! [`TrackerAction::RejectUntrustedReadyIssue`] through `Tracker::remove_label`.
//! Issue #123 (M29 / M30 / P7) wires `LocalAction::InitializeWorkspace` so
//! the `Idle` trusted-ready, uninitialized row's Decide output reaches the
//! `application::workspace::initialize_workspace` use case and the
//! immediate `record_init_success` / `record_init_failure` writes that
//! Persist in the same Execute step.
//!
//! `spawn` / `post_processing` / `git_actions` remain out of scope for this
//! slice and land with the slices that introduce them.
//!
//! See `docs/architecture/decision.md` for the action contract and
//! `docs/architecture/polling-loop.md` (Phase 6) for execution ordering.
//!
//! ## Fail-fast vs best-effort, per spec
//!
//! `tracker_actions` are best-effort per `decision.md`'s "Fail-fast vs
//! best-effort" table: a failure removing the untrusted label must not stop
//! other actions for the same issue, and must never propagate as an Execute
//! error. `local_actions` are fail-fast: a failed
//! `InitializeWorkspace` records the failure (incrementing
//! `init_failure_count`, storing `last_init_error`) and propagates as
//! `Err` so Execute can stop the rest of this issue's Execute path —
//! per `polling-loop.md`'s "Local actions / On failure" list and
//! `decision.md`'s fail-fast table.
//!
//! ## Compile-time push for new variants
//!
//! [`LocalAction`], [`TrackerAction`], [`PostProcessingAction`] are
//! `#[non_exhaustive]` for *external* crates only. The dispatchers below
//! live in the same crate as the enums, so exhaustive `match`es without a
//! wildcard arm compile today and turn into hard build errors the moment a
//! new variant lands. That is the compile-time push later slices need: an
//! `if let` / `match _ => {}` shape would silently no-op on a new variant
//! and let it ship as a dropped action.

use std::path::Path;

use anyhow::{Context, Result};

use crate::application::port::git_worktree::GitWorktree;
use crate::application::port::issue_repository::IssueRepository;
use crate::application::port::process_run_repository::ProcessRunRepository;
use crate::application::port::tracker::Tracker;
use crate::application::spawn_pool::{AdmissionContext, PoolAdmissionOutcome, RunnerPool};
use crate::application::workspace;
use crate::domain::decision::{
    Decision, GitAction, LocalAction, PostProcessingAction, SpawnAction, TrackerAction,
};
use crate::domain::issue::Issue;
use crate::domain::state::State;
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
/// `CreatePr` captures the tracker-side PR number returned by
/// `Tracker::create_or_find_pr` and immediately persists it via
/// [`ProcessRunRepository::mark_pr_created`], mirroring the eager-persist
/// pattern `ReplyAndResolveThread` uses for `append_delivered_thread_id`.
/// Per `docs/architecture/decision.md` "Execute responsibilities", that
/// write flips `acted_on_output = true` and stores `pr_number` so Decide
/// stops re-emitting `Push + CreatePr` for this run on the next cycle.
///
/// Crash-recovery semantics: a crash between `create_or_find_pr` and
/// `mark_pr_created` leaves `pr_number = NULL` / `acted_on_output = 0`.
/// `find_latest_pr_numbers` therefore returns `None`, Decide re-emits
/// `Push + CreatePr`, `create_or_find_pr` returns the same PR
/// (idempotent on the tracker side), and `mark_pr_created` is retried —
/// its `state = 'Succeeded' AND acted_on_output = 0` gate still passes,
/// so the retry lands cleanly.
///
/// Issue #125 adds the `ReplyAndResolveThread` arm. Per
/// `docs/architecture/decision.md` "Execute responsibilities":
///
/// > each successful reply immediately persists its `thread_id` before
/// > moving to the next thread.
///
/// The arm therefore calls
/// [`ProcessRunRepository::append_delivered_thread_id`] right after a
/// successful `Tracker::reply_and_resolve_thread`, *before* attempting
/// the next thread. A crash between the tracker call and the persist
/// call would re-fire that thread next cycle (duplicate reply on the
/// same thread), which is the lesser harm — the alternative would be
/// to silently drop a delivered thread from the persisted set and
/// loop indefinitely on `*ReviewWaiting -> *Fixing`. The fail-fast
/// chain semantics mean a tracker failure on thread N stops Execute
/// from attempting threads N+1..end this cycle; the next cycle's
/// snapshot reads the updated `delivered_thread_ids` and Decide
/// re-emits replies only for the still-pending tail.
pub async fn execute_post_processing<W, T, P>(
    worktree: &W,
    tracker: &T,
    process_run_repo: &P,
    worktree_path: &Path,
    actions: &[PostProcessingAction],
) -> Result<()>
where
    W: GitWorktree + ?Sized,
    T: Tracker + ?Sized,
    P: ProcessRunRepository + ?Sized,
{
    for action in actions {
        // Exhaustive match by design — see the module doc. Adding a new
        // `PostProcessingAction` variant must require an explicit arm here,
        // not a silent no-op via `_ => {}` or `if let`.
        match action {
            PostProcessingAction::Push { run_id, branch } => {
                // Real-claude Design/Impl runs frequently leave their
                // output (spec files, source edits) untracked rather
                // than committed — the agent prompt does not enforce
                // a commit step and the CLI itself has no opinion
                // about VCS. Without this stage-and-commit the push
                // below would publish a branch identical to its base
                // and `gh pr create` would fail with "no commits
                // between base and head", stalling Decide in the
                // emitting state until the polling assertion times
                // out. Idempotent: a clean worktree is a no-op, so
                // an agent (real or fake) that already committed is
                // unaffected.
                let commit_message = format!("cupola: stage worktree for {branch}");
                worktree
                    .commit_all_if_dirty(worktree_path, &commit_message)
                    .with_context(|| {
                        format!(
                            "auto-commit (run_id={run_id}) failed before pushing {branch} \
                             in worktree {}",
                            worktree_path.display(),
                        )
                    })?;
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
                let req = CreatePrRequest {
                    head: head.clone(),
                    base: base.clone(),
                    title: title.clone(),
                    body: body.clone(),
                    strip_close_keywords: *strip_close_keywords,
                };
                let pr_number = tracker.create_or_find_pr(req).await.with_context(|| {
                    format!(
                        "CreatePr (run_id={run_id}) failed for head {head} \
                         against base {base}",
                    )
                })?;
                // Eager persistence per `decision.md`: persist the
                // returned PR number and flip `acted_on_output = true`
                // before continuing the chain so Decide stops
                // re-emitting `Push + CreatePr` for this run. A crash
                // between the tracker call and this write is recoverable
                // — `create_or_find_pr` is idempotent on the tracker
                // side, so the next cycle re-runs the same chain and
                // lands the persist via the same gate.
                process_run_repo
                    .mark_pr_created(*run_id, pr_number)
                    .with_context(|| {
                        format!(
                            "mark_pr_created (run_id={run_id}, pr_number={pr_number}) \
                             failed after successful CreatePr",
                        )
                    })?;
            }
            PostProcessingAction::ReplyAndResolveThread {
                run_id,
                pr_number,
                thread_id,
                body,
                resolved,
            } => {
                tracker
                    .reply_and_resolve_thread(*pr_number, thread_id, body, *resolved)
                    .await
                    .with_context(|| {
                        format!(
                            "ReplyAndResolveThread (run_id={run_id}) failed for \
                             pr_number={pr_number}, thread_id={thread_id:?}",
                        )
                    })?;
                // Eager persistence per `decision.md`: append the
                // delivered thread id *before* attempting the next
                // thread so a crash mid-batch can only duplicate
                // unconfirmed work.
                process_run_repo
                    .append_delivered_thread_id(*run_id, thread_id)
                    .with_context(|| {
                        format!(
                            "append_delivered_thread_id (run_id={run_id}, \
                             thread_id={thread_id:?}) failed after successful \
                             tracker reply",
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
            TrackerAction::CloseIssue => {
                // Persistent `Completed`-state action per
                // `decision.md`. The tracker port contract is
                // idempotent (closing an already-closed issue succeeds
                // as a no-op), so the persistent re-fire pattern is
                // safe — Decide keeps emitting `CloseIssue` until the
                // next Collect observes the issue as closed and the
                // row stops matching the "still open" predicate.
                // Failures are best-effort per the spec.
                if let Err(error) = tracker.close_issue(issue_number).await {
                    tracing::warn!(
                        issue_number,
                        error = %error,
                        "CloseIssue: tracker.close_issue failed; \
                         continuing per best-effort contract — the next \
                         cycle will re-emit the persistent action",
                    );
                }
            }
        }
    }
    Ok(())
}

/// Run the `git_actions` half of `decision` for one issue.
///
/// `tracker_issue_number` keys the deferred persistence write that
/// follows a successful [`GitAction::CleanupWorktree`] dispatch:
/// [`IssueRepository::clear_worktree_path`] sets `Issue.worktree_path`
/// to NULL so the persistent action stops re-firing on the next cycle.
///
/// Failures from individual actions are logged via `tracing::warn!` and
/// the function continues to the next action. Per
/// `docs/architecture/decision.md` this matches the best-effort
/// contract: a transient git or DB outage must not abort the per-issue
/// Execute path, and the next cycle re-emits the same action because
/// the row's `worktree_path` stays populated until both the disk
/// removal and the DB clear succeed.
pub async fn execute_git_actions<W, R>(
    worktree: &W,
    issue_repo: &R,
    tracker_issue_number: u64,
    actions: &[GitAction],
) -> Result<()>
where
    W: GitWorktree + ?Sized,
    R: IssueRepository + ?Sized,
{
    for action in actions {
        // Exhaustive match by design — see the module doc.
        match action {
            GitAction::CleanupWorktree { worktree_path } => {
                let path = Path::new(worktree_path);
                if let Err(error) = worktree.cleanup_worktree(path) {
                    tracing::warn!(
                        tracker_issue_number,
                        worktree_path = %worktree_path,
                        error = %error,
                        "CleanupWorktree: worktree.cleanup_worktree failed; \
                         continuing per best-effort contract — the next \
                         cycle will re-emit the persistent action",
                    );
                    // The disk removal failed, so the DB column stays
                    // populated and the persistent action re-fires.
                    // Skipping the `clear_worktree_path` call here is
                    // load-bearing: clearing the column without the
                    // matching disk cleanup would let Decide stop
                    // re-emitting `CleanupWorktree` while the
                    // directory still lingered on disk.
                    continue;
                }
                if let Err(error) = issue_repo.clear_worktree_path(tracker_issue_number) {
                    tracing::warn!(
                        tracker_issue_number,
                        worktree_path = %worktree_path,
                        error = %error,
                        "CleanupWorktree: issue_repo.clear_worktree_path failed; \
                         continuing per best-effort contract — the next \
                         cycle will re-emit the persistent action",
                    );
                }
            }
        }
    }
    Ok(())
}

/// Run the `local_actions` half of `decision` for one issue.
///
/// Per `docs/architecture/decision.md`'s "Fail-fast vs best-effort"
/// table, the chain is **fail-fast**: any failed action's bookkeeping is
/// persisted (for `InitializeWorkspace`, that is the
/// `init_failure_count += 1` / `last_init_error = ...` pair through
/// [`IssueRepository::record_init_failure`]) and the function returns
/// `Err` so the per-issue dispatcher in [`execute_decision`] stops the
/// remaining action chains for this issue. This matches
/// `docs/architecture/polling-loop.md`'s "Local actions / On failure"
/// list verbatim.
///
/// `repo_root` is the absolute repository root the worktree adapter
/// operates against; `start_point` is the git ref new
/// `cupola/{feature_name}/main` branches are created off (production
/// callers pass `"origin/{Config.tracker.default_branch}"` so the branch
/// is anchored to the latest published tip — see issue #253 and the
/// cycle-side computation in [`crate::application::cycle::cycle`]).
/// Both flow in from the cycle wiring rather than being read off the
/// [`Issue`] because `Issue` is the pure-domain projection — the
/// filesystem context belongs to the composition root, not the row.
pub async fn execute_local_actions<W, R>(
    worktree: &W,
    issue_repo: &R,
    repo_root: &Path,
    start_point: &str,
    issue: &Issue,
    actions: &[LocalAction],
) -> Result<()>
where
    W: GitWorktree + ?Sized,
    R: IssueRepository + ?Sized,
{
    for action in actions {
        // Exhaustive match by design — see the module doc. Adding a new
        // `LocalAction` variant must require an explicit arm here, not a
        // silent no-op via `_ => {}` or `if let`.
        match action {
            LocalAction::InitializeWorkspace => {
                match workspace::initialize_workspace(
                    worktree,
                    repo_root,
                    &issue.feature_name,
                    start_point,
                ) {
                    Ok(outcome) => {
                        // Record the success-side write set per
                        // `metadata.md`'s "Per-cycle persistence points"
                        // table: SET worktree_path, RESET
                        // init_failure_count, CLEAR last_init_error. A
                        // failure here is fail-fast — the worktree is on
                        // disk but the row was not updated, so the next
                        // cycle would re-run `decide_idle`'s
                        // uninitialized-row branch and see `worktree_path
                        // = NULL`. That re-run path is owned by
                        // `cupola reset --hard` and the future orphan
                        // cleanup; surfacing the persistence error here
                        // keeps Execute from claiming success it cannot
                        // prove durable.
                        issue_repo
                            .record_init_success(issue.tracker_issue_number, &outcome.worktree_path)
                            .with_context(|| {
                                format!(
                                    "recording InitializeWorkspace success for tracker \
                                     issue #{}",
                                    issue.tracker_issue_number,
                                )
                            })?;
                    }
                    Err(error) => {
                        // `{:#}` flattens the error chain into a single
                        // line — same shape `tests/init_failure_persistence.rs`
                        // uses so the persisted `last_init_error` stays
                        // human-readable when surfaced via
                        // `cupola status`.
                        let error_message = format!("{error:#}");
                        if let Err(persist_error) = issue_repo
                            .record_init_failure(issue.tracker_issue_number, &error_message)
                        {
                            // The init failed AND the failure write
                            // failed. Surface both so an operator can
                            // tell which one to act on. Returning the
                            // init failure (with the persist failure
                            // chained as context) keeps the original
                            // root cause in the top-level message.
                            return Err(error.context(format!(
                                "InitializeWorkspace failed for tracker issue #{}; \
                                 additionally, record_init_failure failed: {persist_error:#}",
                                issue.tracker_issue_number,
                            )));
                        }
                        // Fail-fast: stop the remaining `local_actions`
                        // (and the rest of this issue's Execute chains)
                        // by propagating Err. The cycle's per-issue
                        // isolation boundary catches this and moves on
                        // to the next issue.
                        return Err(error.context(format!(
                            "InitializeWorkspace failed for tracker issue #{}",
                            issue.tracker_issue_number,
                        )));
                    }
                }
            }
            LocalAction::CheckoutBranch { branch } => {
                // Decide emits `CheckoutBranch` only from rows that
                // require an initialised workspace (Impl spawn rows),
                // so a `None` `worktree_path` here is a contract
                // violation rather than a transient state. Surface it
                // as `Err` to fail-fast the issue's Execute path, the
                // same shape `cycle.rs` uses for post-processing
                // actions without a worktree.
                let worktree_path = issue.worktree_path.as_ref().ok_or_else(|| {
                    anyhow::anyhow!(
                        "CheckoutBranch emitted for tracker issue #{} but worktree_path is NULL; \
                         Decide should only emit this action after the workspace is initialised",
                        issue.tracker_issue_number,
                    )
                })?;
                worktree
                    .checkout_branch(Path::new(worktree_path), branch)
                    .with_context(|| {
                        format!(
                            "CheckoutBranch failed for tracker issue #{} (branch={branch}, \
                             worktree={worktree_path})",
                            issue.tracker_issue_number,
                        )
                    })?;
            }
        }
    }
    Ok(())
}

/// Run the `spawn` half of `decision` for one issue.
///
/// Per `docs/architecture/decision.md`, `spawn` is fail-fast for that
/// spawn only: an admission error (sync runner failure) propagates as
/// `Err` so Execute can stop the rest of this issue's Execute path,
/// matching the "Fail-fast vs best-effort" table. A
/// [`PoolAdmissionOutcome::Deferred`] is *not* an error per the spec —
/// every runner refused with a non-retry-consuming reason and the
/// spawn will be reconsidered next cycle. It is logged at INFO so the
/// daemon operator can see capacity-blocked spawns without a panic.
///
/// `registered_state` is captured so a subsequent Resolve pass can run
/// the stale-guard `registered_state != current_state` check. Callers
/// in cycle.rs pass `decision.next_state` — the post-Persist DB state
/// — so the entry's stale-guard `before` half matches what Persist just
/// wrote to `issues.state`. At reap, Resolve re-reads `issues.state`
/// and the equality holds whenever the issue has not transitioned
/// further since admission. Issue #245: an earlier version of this
/// function received `prev.state` (the *pre-Persist* state), which
/// caused every state-transitioning spawn — e.g.
/// `decide_design_review_waiting` Row 4
/// (`DesignReviewWaiting → DesignFixing`) — to be admitted with a
/// `registered_state` that already differed from the freshly-written
/// DB state, so the stale guard fired unconditionally and the agent's
/// output was discarded on its first run.
///
/// `pool` is the shared [`RunnerPool`] guarded by an async mutex (the
/// same reason `cycle::CycleDeps::pool` carries one). The lock is held
/// only across `pool.admit`, which itself awaits the runner's `spawn`
/// — so the cycle's per-issue serialisation does not block sibling
/// issues for any longer than the slot acquisition + spawn round-trip.
pub async fn execute_spawn(
    pool: &tokio::sync::Mutex<RunnerPool>,
    process_run_repo: &dyn ProcessRunRepository,
    ctx: AdmissionContext,
    action: SpawnAction,
    registered_state: State,
) -> Result<PoolAdmissionOutcome> {
    let mut pool = pool.lock().await;
    pool.admit(process_run_repo, ctx, action, registered_state)
        .await
}

/// Run every action half of `decision` Execute owns today, in field order.
///
/// Per `docs/architecture/decision.md`, the `Decision` field order is the
/// execution order: `local_actions` → `spawn` → `post_processing` →
/// `tracker_actions` → `git_actions`. Issue #123 wires `local_actions`
/// alongside the existing `tracker_actions` dispatch; issue #124 adds
/// the `git_actions` half so the Completed-state `CleanupWorktree`
/// action lands. `spawn` and `post_processing` stay outside this
/// dispatcher: their per-issue inputs (input bundle assembly,
/// post-processing repository handle) live in the cycle wiring, not
/// inside [`Decision`] or [`Issue`], so the cycle composes them
/// alongside this call rather than threading them through here.
///
/// `local_actions` is fail-fast: a failure short-circuits the remaining
/// chains for this issue. `tracker_actions` and `git_actions` are
/// best-effort and run even when no local action was produced; per the
/// spec they only follow the fail-fast chains when the upstream chain
/// succeeded.
pub async fn execute_decision<W, R, T>(
    worktree: &W,
    issue_repo: &R,
    tracker: &T,
    repo_root: &Path,
    start_point: &str,
    issue: &Issue,
    decision: &Decision,
) -> Result<()>
where
    W: GitWorktree + ?Sized,
    R: IssueRepository + ?Sized,
    T: Tracker + ?Sized,
{
    execute_local_actions(
        worktree,
        issue_repo,
        repo_root,
        start_point,
        issue,
        &decision.local_actions,
    )
    .await?;
    // `spawn` and `post_processing` are wired by the per-issue cycle
    // dispatcher around this call (see `cycle::decide_persist_execute_one`)
    // rather than threaded through here; their inputs (RunnerPool
    // handle, ProcessRunRepository handle, per-skill InputBundle)
    // belong to the composition root, not to this dispatcher.
    execute_tracker_actions(
        tracker,
        issue.tracker_issue_number,
        &decision.tracker_actions,
    )
    .await?;
    execute_git_actions(
        worktree,
        issue_repo,
        issue.tracker_issue_number,
        &decision.git_actions,
    )
    .await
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
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use anyhow::anyhow;
    use async_trait::async_trait;

    use super::*;
    use crate::application::port::issue_repository::{IssueListingRow, LatestPrNumbers};
    use crate::domain::decision::MetadataUpdates;
    use crate::domain::state::State;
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

    /// Stub `GitWorktree` whose every method panics. The
    /// `tracker_actions`-only `execute_decision` paths below must not
    /// reach a worktree call; this stub is the regression guard.
    struct PanickingWorktree;

    impl GitWorktree for PanickingWorktree {
        fn fetch(&self) -> Result<()> {
            panic!("PanickingWorktree::fetch must not be reached");
        }

        fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            panic!("PanickingWorktree::merge must not be reached");
        }

        fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
            panic!("PanickingWorktree::create_worktree must not be reached");
        }

        fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            panic!("PanickingWorktree::create_branch must not be reached");
        }

        fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            panic!("PanickingWorktree::checkout_branch must not be reached");
        }

        fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
            panic!("PanickingWorktree::commit_all_if_dirty must not be reached");
        }

        fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            panic!("PanickingWorktree::push must not be reached");
        }

        fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
            panic!("PanickingWorktree::cleanup_worktree must not be reached");
        }

        fn delete_local_branch(&self, _branch: &str) -> Result<()> {
            panic!("PanickingWorktree::delete_local_branch must not be reached");
        }

        fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
            panic!("PanickingWorktree::delete_remote_branch must not be reached");
        }
    }

    /// Stub `IssueRepository` whose every method panics. Used by the
    /// `tracker_actions`-only `execute_decision` test below — a future
    /// regression that re-routed the call into `record_init_*` would
    /// surface as a panic here, not a silent miscall on a real repo.
    struct PanickingIssueRepo;

    impl IssueRepository for PanickingIssueRepo {
        fn insert_idle_if_absent(&self, _record: &OpenIssueRecord) -> Result<bool> {
            panic!("PanickingIssueRepo::insert_idle_if_absent must not be reached");
        }

        fn list_active_issues(&self) -> Result<Vec<IssueListingRow>> {
            panic!("PanickingIssueRepo::list_active_issues must not be reached");
        }

        fn list_all_issue_rows(&self) -> Result<Vec<IssueListingRow>> {
            panic!("PanickingIssueRepo::list_all_issue_rows must not be reached");
        }

        fn list_issues_for_decide(&self) -> Result<Vec<Issue>> {
            panic!("PanickingIssueRepo::list_issues_for_decide must not be reached");
        }

        fn read_issue_for_decide(&self, _tracker_issue_number: u64) -> Result<Option<Issue>> {
            panic!("PanickingIssueRepo::read_issue_for_decide must not be reached");
        }

        fn record_init_success(
            &self,
            _tracker_issue_number: u64,
            _worktree_path: &Path,
        ) -> Result<()> {
            panic!("PanickingIssueRepo::record_init_success must not be reached");
        }

        fn record_init_failure(
            &self,
            _tracker_issue_number: u64,
            _error_message: &str,
        ) -> Result<()> {
            panic!("PanickingIssueRepo::record_init_failure must not be reached");
        }

        fn apply_persist_writes(
            &self,
            _tracker_issue_number: u64,
            _state: State,
            _metadata_updates: &MetadataUpdates,
        ) -> Result<()> {
            panic!("PanickingIssueRepo::apply_persist_writes must not be reached");
        }

        fn find_state_by_tracker_issue_number(
            &self,
            _tracker_issue_number: u64,
        ) -> Result<Option<State>> {
            panic!("PanickingIssueRepo::find_state_by_tracker_issue_number must not be reached");
        }

        fn find_state_by_issue_id(&self, _issue_id: i64) -> Result<Option<State>> {
            panic!("PanickingIssueRepo::find_state_by_issue_id must not be reached");
        }

        fn soft_reset_to_idle(&self, _tracker_issue_number: u64) -> Result<bool> {
            panic!("PanickingIssueRepo::soft_reset_to_idle must not be reached");
        }

        fn find_worktree_path(&self, _tracker_issue_number: u64) -> Result<Option<PathBuf>> {
            panic!("PanickingIssueRepo::find_worktree_path must not be reached");
        }

        fn find_feature_name(&self, _tracker_issue_number: u64) -> Result<Option<String>> {
            panic!("PanickingIssueRepo::find_feature_name must not be reached");
        }

        fn find_pr_numbers_for_issue(&self, _tracker_issue_number: u64) -> Result<Vec<u64>> {
            panic!("PanickingIssueRepo::find_pr_numbers_for_issue must not be reached");
        }

        fn find_latest_pr_numbers(&self, _tracker_issue_number: u64) -> Result<LatestPrNumbers> {
            panic!("PanickingIssueRepo::find_latest_pr_numbers must not be reached");
        }

        fn clear_hard_reset_artifacts(&self, _tracker_issue_number: u64) -> Result<()> {
            panic!("PanickingIssueRepo::clear_hard_reset_artifacts must not be reached");
        }

        fn clear_worktree_path(&self, _tracker_issue_number: u64) -> Result<()> {
            panic!("PanickingIssueRepo::clear_worktree_path must not be reached");
        }
    }

    fn idle_issue(tracker_issue_number: u64) -> Issue {
        Issue::new(
            State::Idle,
            None,
            0,
            format!("issue-{tracker_issue_number}"),
        )
        .with_tracker_issue_number(tracker_issue_number)
    }

    #[tokio::test]
    async fn execute_decision_swallows_remove_label_error() {
        // Same contract through the public `execute_decision` entry point
        // the integration test uses, so a future regression on the
        // dispatcher wrapper alone is also caught. The decision carries
        // only a `tracker_actions` entry, so the worktree / repo stubs
        // are guaranteed not to be touched — any reach into them would
        // panic and surface as a test failure.
        let tracker = FailingTracker::new();
        let worktree = PanickingWorktree;
        let issue_repo = PanickingIssueRepo;
        let issue = idle_issue(7);
        let decision = Decision {
            tracker_actions: vec![TrackerAction::RejectUntrustedReadyIssue],
            ..Decision::stay(State::Idle)
        };

        let result = execute_decision(
            &worktree,
            &issue_repo,
            &tracker,
            Path::new("/repo"),
            "main",
            &issue,
            &decision,
        )
        .await;

        assert!(result.is_ok());
        assert_eq!(tracker.remove_label_call_count(), 1);
    }

    /// Recording `IssueRepository` whose `record_init_success` and
    /// `record_init_failure` calls are captured for assertion. Every
    /// other method panics — only the two write surfaces
    /// `execute_local_actions` reaches today are exercised.
    struct RecordingIssueRepo {
        record_init_success_calls: Mutex<Vec<(u64, PathBuf)>>,
        record_init_failure_calls: Mutex<Vec<(u64, String)>>,
    }

    impl RecordingIssueRepo {
        fn new() -> Self {
            Self {
                record_init_success_calls: Mutex::new(Vec::new()),
                record_init_failure_calls: Mutex::new(Vec::new()),
            }
        }

        fn success_calls(&self) -> Vec<(u64, PathBuf)> {
            self.record_init_success_calls
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default()
        }

        fn failure_calls(&self) -> Vec<(u64, String)> {
            self.record_init_failure_calls
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default()
        }
    }

    impl IssueRepository for RecordingIssueRepo {
        fn insert_idle_if_absent(&self, _record: &OpenIssueRecord) -> Result<bool> {
            panic!("RecordingIssueRepo::insert_idle_if_absent must not be reached");
        }

        fn list_active_issues(&self) -> Result<Vec<IssueListingRow>> {
            panic!("RecordingIssueRepo::list_active_issues must not be reached");
        }

        fn list_all_issue_rows(&self) -> Result<Vec<IssueListingRow>> {
            panic!("RecordingIssueRepo::list_all_issue_rows must not be reached");
        }

        fn list_issues_for_decide(&self) -> Result<Vec<Issue>> {
            panic!("RecordingIssueRepo::list_issues_for_decide must not be reached");
        }

        fn read_issue_for_decide(&self, _tracker_issue_number: u64) -> Result<Option<Issue>> {
            panic!("RecordingIssueRepo::read_issue_for_decide must not be reached");
        }

        fn record_init_success(
            &self,
            tracker_issue_number: u64,
            worktree_path: &Path,
        ) -> Result<()> {
            if let Ok(mut guard) = self.record_init_success_calls.lock() {
                guard.push((tracker_issue_number, worktree_path.to_path_buf()));
            }
            Ok(())
        }

        fn record_init_failure(
            &self,
            tracker_issue_number: u64,
            error_message: &str,
        ) -> Result<()> {
            if let Ok(mut guard) = self.record_init_failure_calls.lock() {
                guard.push((tracker_issue_number, error_message.to_string()));
            }
            Ok(())
        }

        fn apply_persist_writes(
            &self,
            _tracker_issue_number: u64,
            _state: State,
            _metadata_updates: &MetadataUpdates,
        ) -> Result<()> {
            panic!("RecordingIssueRepo::apply_persist_writes must not be reached");
        }

        fn find_state_by_tracker_issue_number(
            &self,
            _tracker_issue_number: u64,
        ) -> Result<Option<State>> {
            panic!("RecordingIssueRepo::find_state_by_tracker_issue_number must not be reached");
        }

        fn find_state_by_issue_id(&self, _issue_id: i64) -> Result<Option<State>> {
            panic!("RecordingIssueRepo::find_state_by_issue_id must not be reached");
        }

        fn soft_reset_to_idle(&self, _tracker_issue_number: u64) -> Result<bool> {
            panic!("RecordingIssueRepo::soft_reset_to_idle must not be reached");
        }

        fn find_worktree_path(&self, _tracker_issue_number: u64) -> Result<Option<PathBuf>> {
            panic!("RecordingIssueRepo::find_worktree_path must not be reached");
        }

        fn find_feature_name(&self, _tracker_issue_number: u64) -> Result<Option<String>> {
            panic!("RecordingIssueRepo::find_feature_name must not be reached");
        }

        fn find_pr_numbers_for_issue(&self, _tracker_issue_number: u64) -> Result<Vec<u64>> {
            panic!("RecordingIssueRepo::find_pr_numbers_for_issue must not be reached");
        }

        fn find_latest_pr_numbers(&self, _tracker_issue_number: u64) -> Result<LatestPrNumbers> {
            panic!("RecordingIssueRepo::find_latest_pr_numbers must not be reached");
        }

        fn clear_hard_reset_artifacts(&self, _tracker_issue_number: u64) -> Result<()> {
            panic!("RecordingIssueRepo::clear_hard_reset_artifacts must not be reached");
        }

        fn clear_worktree_path(&self, _tracker_issue_number: u64) -> Result<()> {
            panic!("RecordingIssueRepo::clear_worktree_path must not be reached");
        }
    }

    /// `GitWorktree` fake whose every method fails on demand. Drives the
    /// fail-fast contract from a unit-test surface so we do not need a
    /// real git repo to lock in the per-action error semantics.
    struct FailingWorktree;

    impl GitWorktree for FailingWorktree {
        fn fetch(&self) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn delete_local_branch(&self, _branch: &str) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }
    }

    /// Recording `GitWorktree` whose `checkout_branch` calls are
    /// captured and routed through configurable success/failure. Every
    /// other method panics — only the surface `LocalAction::CheckoutBranch`
    /// exercises is wired up.
    struct RecordingCheckoutWorktree {
        calls: Mutex<Vec<(PathBuf, String)>>,
        fail: bool,
    }

    impl RecordingCheckoutWorktree {
        fn new(fail: bool) -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                fail,
            }
        }
        fn calls(&self) -> Vec<(PathBuf, String)> {
            self.calls
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default()
        }
    }

    impl GitWorktree for RecordingCheckoutWorktree {
        fn fetch(&self) -> Result<()> {
            panic!("RecordingCheckoutWorktree::fetch must not be reached");
        }
        fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            panic!("RecordingCheckoutWorktree::merge must not be reached");
        }
        fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
            panic!("RecordingCheckoutWorktree::create_worktree must not be reached");
        }
        fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            panic!("RecordingCheckoutWorktree::create_branch must not be reached");
        }
        fn checkout_branch(&self, worktree_path: &Path, branch: &str) -> Result<()> {
            if let Ok(mut guard) = self.calls.lock() {
                guard.push((worktree_path.to_path_buf(), branch.to_owned()));
            }
            if self.fail {
                Err(anyhow!("simulated checkout failure"))
            } else {
                Ok(())
            }
        }
        fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
            panic!("RecordingCheckoutWorktree::commit_all_if_dirty must not be reached");
        }

        fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            panic!("RecordingCheckoutWorktree::push must not be reached");
        }
        fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
            panic!("RecordingCheckoutWorktree::cleanup_worktree must not be reached");
        }
        fn delete_local_branch(&self, _branch: &str) -> Result<()> {
            panic!("RecordingCheckoutWorktree::delete_local_branch must not be reached");
        }

        fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
            panic!("RecordingCheckoutWorktree::delete_remote_branch must not be reached");
        }
    }

    fn impl_running_issue_with_worktree(tracker_issue_number: u64, worktree_path: &str) -> Issue {
        Issue::new(
            State::ImplementationRunning,
            Some(worktree_path.to_owned()),
            0,
            format!("issue-{tracker_issue_number}"),
        )
        .with_tracker_issue_number(tracker_issue_number)
    }

    /// Issue #219: `LocalAction::CheckoutBranch` must route into
    /// `GitWorktree::checkout_branch` using `Issue.worktree_path`,
    /// keeping Decide's pure-function output filesystem-agnostic. The
    /// dispatcher pulls the path off the issue rather than the action.
    #[tokio::test]
    async fn execute_local_actions_dispatches_checkout_branch_with_issue_worktree_path() {
        let worktree = RecordingCheckoutWorktree::new(false);
        let issue_repo = RecordingIssueRepo::new();
        let issue = impl_running_issue_with_worktree(42, "/tmp/wt-42");
        let actions = vec![LocalAction::CheckoutBranch {
            branch: "cupola/issue-42/main".to_owned(),
        }];

        let result = execute_local_actions(
            &worktree,
            &issue_repo,
            Path::new("/repo"),
            "main",
            &issue,
            &actions,
        )
        .await;

        assert!(
            result.is_ok(),
            "CheckoutBranch must succeed when adapter does: {result:?}"
        );
        assert_eq!(
            worktree.calls(),
            vec![(
                PathBuf::from("/tmp/wt-42"),
                "cupola/issue-42/main".to_owned()
            )],
        );
    }

    /// Issue #219: `CheckoutBranch` is fail-fast. An adapter error
    /// propagates as `Err` so the per-issue dispatcher stops the
    /// remaining chains for this issue this cycle and the next cycle's
    /// `decide_impl_running` re-emits the action.
    #[tokio::test]
    async fn execute_local_actions_propagates_checkout_branch_failure() {
        let worktree = RecordingCheckoutWorktree::new(true);
        let issue_repo = RecordingIssueRepo::new();
        let issue = impl_running_issue_with_worktree(43, "/tmp/wt-43");
        let actions = vec![LocalAction::CheckoutBranch {
            branch: "cupola/issue-43/main".to_owned(),
        }];

        let result = execute_local_actions(
            &worktree,
            &issue_repo,
            Path::new("/repo"),
            "main",
            &issue,
            &actions,
        )
        .await;

        let Err(_) = result else {
            panic!("fail-fast contract: a failed CheckoutBranch must return Err");
        };
        assert_eq!(worktree.calls().len(), 1);
    }

    /// Issue #219: the dispatcher must reject a `CheckoutBranch` whose
    /// issue has no `worktree_path`. Decide only emits the action from
    /// rows that require an initialised workspace, so a NULL here is a
    /// contract violation and must surface as `Err` rather than silently
    /// no-op.
    #[tokio::test]
    async fn execute_local_actions_errors_on_checkout_branch_without_worktree() {
        let worktree = RecordingCheckoutWorktree::new(false);
        let issue_repo = RecordingIssueRepo::new();
        let issue = idle_issue(44);
        let actions = vec![LocalAction::CheckoutBranch {
            branch: "cupola/issue-44/main".to_owned(),
        }];

        let result = execute_local_actions(
            &worktree,
            &issue_repo,
            Path::new("/repo"),
            "main",
            &issue,
            &actions,
        )
        .await;

        let Err(_) = result else {
            panic!("CheckoutBranch without worktree_path must return Err");
        };
        assert!(
            worktree.calls().is_empty(),
            "adapter must not be called when worktree_path is NULL",
        );
    }

    /// Fail-fast unit guard: a failed `InitializeWorkspace` returns
    /// `Err` instead of swallowing it so the dispatcher can stop the
    /// rest of this issue's chains. The integration test in
    /// `tests/execute_init_failure.rs` covers the persistence side
    /// against a real SQLite repo; this unit test pins the contract
    /// at the dispatcher boundary so a future change that re-routed
    /// the failure into best-effort would surface here first.
    #[tokio::test]
    async fn execute_local_actions_propagates_init_failure_and_records_failure_write() {
        let worktree = FailingWorktree;
        let issue_repo = RecordingIssueRepo::new();
        let issue = idle_issue(11);
        let actions = vec![LocalAction::InitializeWorkspace];

        let result = execute_local_actions(
            &worktree,
            &issue_repo,
            Path::new("/repo"),
            "main",
            &issue,
            &actions,
        )
        .await;

        let Err(_error) = result else {
            panic!(
                "fail-fast contract: a failed InitializeWorkspace must return Err, \
                 not be swallowed",
            );
        };

        let failure_calls = issue_repo.failure_calls();
        assert_eq!(
            failure_calls.len(),
            1,
            "record_init_failure must run exactly once on a failed InitializeWorkspace; \
             observed: {failure_calls:?}",
        );
        let (tracker_issue_number, message) = &failure_calls[0];
        assert_eq!(*tracker_issue_number, 11);
        assert!(
            !message.is_empty(),
            "the persisted error message must not be empty; observed: {message:?}",
        );

        assert!(
            issue_repo.success_calls().is_empty(),
            "record_init_success must NOT run on the failure path",
        );
    }
}
