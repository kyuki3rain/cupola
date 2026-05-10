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
use crate::application::port::tracker::Tracker;
use crate::application::workspace;
use crate::domain::decision::{
    Decision, GitAction, LocalAction, PostProcessingAction, TrackerAction,
};
use crate::domain::issue::Issue;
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
/// `cupola/{feature_name}/main` branches are created off (typically
/// `Config.tracker.default_branch`). Both flow in from the cycle wiring
/// rather than being read off the [`Issue`] because `Issue` is the
/// pure-domain projection — the filesystem context belongs to the
/// composition root, not the row.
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
        }
    }
    Ok(())
}

/// Run every action half of `decision` Execute owns today, in field order.
///
/// Per `docs/architecture/decision.md`, the `Decision` field order is the
/// execution order: `local_actions` → `spawn` → `post_processing` →
/// `tracker_actions` → `git_actions`. Issue #123 wires `local_actions`
/// alongside the existing `tracker_actions` dispatch; issue #124 adds
/// the `git_actions` half so the Completed-state `CleanupWorktree`
/// action lands. `spawn` / `post_processing` are still owned by their
/// respective slices and are intentionally not invoked here.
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
    // `spawn` and `post_processing` land with their respective slices.
    // The exhaustive comment is intentional: removing it without
    // wiring those chains would silently drop actions a future Decide
    // row emits.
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
    use crate::application::port::issue_repository::{ActiveIssueRow, LatestPrNumbers};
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
        fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
            panic!("PanickingWorktree::create_worktree must not be reached");
        }

        fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            panic!("PanickingWorktree::create_branch must not be reached");
        }

        fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            panic!("PanickingWorktree::push must not be reached");
        }

        fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
            panic!("PanickingWorktree::cleanup_worktree must not be reached");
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

        fn list_active_issues(&self) -> Result<Vec<ActiveIssueRow>> {
            panic!("PanickingIssueRepo::list_active_issues must not be reached");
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

        fn update_state(&self, _tracker_issue_number: u64, _state: State) -> Result<()> {
            panic!("PanickingIssueRepo::update_state must not be reached");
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

        fn list_active_issues(&self) -> Result<Vec<ActiveIssueRow>> {
            panic!("RecordingIssueRepo::list_active_issues must not be reached");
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

        fn update_state(&self, _tracker_issue_number: u64, _state: State) -> Result<()> {
            panic!("RecordingIssueRepo::update_state must not be reached");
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
        fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }

        fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
            Err(anyhow!("simulated git failure"))
        }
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
