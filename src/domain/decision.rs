//! Typed `Decision` returned by `decide`.
//!
//! Authoritative for: R-DE.* (shape and ordering) — see
//! `docs/architecture/decision.md`.
//!
//! ## Field order is the contract
//!
//! `Decision`'s field order is normative: Execute walks the fields top to
//! bottom. There is no separate numeric priority system, so reordering
//! `local_actions` / `spawn` / `post_processing` / `tracker_actions` /
//! `git_actions` here would silently change runtime behaviour. Keep the
//! struct layout aligned with the spec.
//!
//! ## Action enums start empty on purpose
//!
//! T3.3 only defines the typed contract; the variants that decide can emit
//! land with the slices that introduce each behaviour:
//!
//! - `LocalAction::InitializeWorkspace` — landed in T4.1
//! - `SpawnAction::Process` — landed in T5.4 (spawn pool admission path)
//! - `PostProcessingAction::Push` / `CreatePr` / `ReplyAndResolveThread` — Slices 6 and 8
//! - `TrackerAction::RejectUntrustedReadyIssue` — landed in T3.6
//! - `TrackerAction::CloseIssue` and `GitAction::CleanupWorktree` —
//!   landed alongside `decide_completed` (issue #124) so the Completed
//!   row's persistent actions can be emitted by Decide and dispatched
//!   by Execute.
//!
//! Mirroring `IssueSnapshot`, the placeholder enums are introduced now so
//! `Decision`'s field types are stable from the start; future slices add
//! variants instead of reshaping the struct. Each placeholder enum is
//! `#[non_exhaustive]` so adding those variants is forward-compatible with
//! any external `match` and so `match action {}` cannot lock the enum into
//! its empty form. Within this crate, callers should still treat them as
//! growing types and avoid empty matches.
//!
//! ## `MetadataUpdates` is non-state Issue fields only
//!
//! `next_state` is persisted separately. `MetadataUpdates` carries only the
//! mutable Issue columns that Decide owns through Persist. T3.3 introduces
//! the single field the Idle/Implementation flows actually need
//! (`ci_fix_count`); everything else listed in `decision.md` (worktree path,
//! init failure counters, run generation, immediate Execute writes) lives
//! outside `MetadataUpdates` by design and stays out of this struct.

use crate::domain::process_run::{FixingCause, ProcessRunKind};
use crate::domain::session::SessionMode;
use crate::domain::state::State;

/// Sparse update set Decide produces for non-state Issue fields. `None`
/// means "leave the column unchanged"; `Some(_)` means "write this value".
///
/// `Default` is all-`None` so callers that only need to override one field
/// can use struct update syntax against `MetadataUpdates::default()`. The
/// type is `Clone` for the same reason `Decision` is — Persist may want to
/// keep a copy alongside the applied value for retry telemetry.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MetadataUpdates {
    /// Number of CI/conflict fix cycles consumed. The
    /// `ImplementationReviewWaiting` rows in `state-machine.md` reset this
    /// to `0` on merge / closed / review-comment transitions and increment
    /// it on CI / conflict transitions; every other row leaves it alone.
    pub ci_fix_count: Option<u32>,
}

/// Synchronous local setup Execute runs for one issue before any spawn.
///
/// Variants are introduced by the slice that emits them (see module docs).
/// T4.1 adds the first variant — `InitializeWorkspace` — emitted only from
/// the `Idle` trusted-ready, uninitialized, under-cap row. Future slices
/// add their own variants behind the `#[non_exhaustive]` boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum LocalAction {
    /// Synchronous local workspace setup for one `Idle` issue. Emitted only
    /// when the issue is trusted-ready, still uninitialized
    /// (`prev.worktree_path.is_none()`), and the init retry budget remains
    /// (`prev.init_failure_count < max_retries`). Per
    /// `docs/architecture/decision.md`, Execute must run this fail-fast for
    /// the issue: on success it sets `Issue.worktree_path` and clears the
    /// init error fields; on failure it bumps `init_failure_count` /
    /// `last_init_error` and stops the issue's Execute path for this cycle.
    /// The execution side lands in T4.2+ — this variant is the contract
    /// Decide commits to from T4.1 onward so the Execute and persistence
    /// slices can plug in without reshaping `Decision`.
    InitializeWorkspace,
    /// Check out `branch` inside the issue's worktree before any spawn
    /// runs this cycle. Emitted by the Decide rows that transition into
    /// the implementation phase so the next agent (and the upcoming
    /// `Push + CreatePr` chain) operates on `cupola/{feature_name}/main`
    /// rather than the design branch the worktree is left on after a
    /// design PR merge.
    ///
    /// Per `docs/architecture/decision.md`, the worktree path is
    /// intentionally absent: Execute reads it from `Issue.worktree_path`,
    /// keeping Decide's pure-function output filesystem-agnostic. The
    /// adapter executes `git checkout {branch}` inside the worktree and
    /// is idempotent on a branch that is already current.
    CheckoutBranch { branch: String },
}

/// Agent-runner spawn request. At most one per issue per Decide cycle.
///
/// T5.4 introduces the only variant the MVP emits — `Process` —
/// matching `docs/architecture/decision.md` verbatim. The variant
/// captures only what Decide can derive from the persisted `Issue`:
///
/// - `kind` selects the skill the runner runs (`Design` / `DesignFix` /
///   `Impl` / `ImplFix`); see the `kind`→skill mapping in the
///   architecture doc.
/// - `causes` records why a fix run was triggered (review comments, CI
///   failure, conflict). Empty for non-fix kinds.
/// - `session` is `New` for every MVP autospawn; `Continue(SessionId)`
///   stays in the contract so a future resume policy can flow through
///   without reshaping `Decision` or the `AgentRequest` port.
///
/// Per `docs/architecture/decision.md`, branch and worktree paths are
/// intentionally absent: Execute derives them from
/// `Issue.worktree_path` plus the kind→branch convention. Putting them
/// on the action would make Decide's pure-function output dependent on
/// filesystem state, which it isn't.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum SpawnAction {
    Process {
        kind: ProcessRunKind,
        causes: Vec<FixingCause>,
        session: SessionMode,
    },
}

/// Fail-fast post-spawn chain (Push → CreatePr → ReplyAndResolveThread).
///
/// T6.1 introduced `Push`. T6.5 added `CreatePr` because the
/// `DesignRunning` row 4 of `docs/architecture/state-machine.md` emits
/// `Push + CreatePr` as a pair. Issue #125 lands `ReplyAndResolveThread`
/// for the fix-state succeeded-with-pending-replies rows
/// (`DesignFixing` / `ImplementationFixing`) so Decide can finally
/// emit the `Push + ReplyAndResolveThread*` chain `decision.md` and
/// `state-machine.md` describe.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum PostProcessingAction {
    /// Push the worktree's `branch` to its configured `origin` remote so the
    /// upcoming `CreatePr` (or `ReplyAndResolveThread`) call sees the local
    /// commits the agent made. `run_id` identifies the `ProcessRun` whose
    /// output this push completes; later slices use it to attribute the
    /// downstream `pr_number` write back to the correct row, but T6.1 only
    /// needs it for telemetry.
    ///
    /// Per `docs/architecture/decision.md`, the worktree path is
    /// intentionally absent from the action: Execute derives it from
    /// `Issue.worktree_path` rather than carrying filesystem state inside
    /// Decide's pure-function output.
    Push { run_id: i64, branch: String },
    /// Create the design / impl PR for `head` against `base`, or look it up
    /// if the tracker already has an open PR pointed at `head`. Runs after
    /// the matching `Push` in the same chain so the tracker can see the
    /// commits the agent produced. `run_id` is carried through so Execute's
    /// deferred `mark_pr_created` write targets the correct row.
    ///
    /// `strip_close_keywords` is `true` for design PRs (the issue lifecycle
    /// is owned by Cupola, not by the design PR merge) and `false` for
    /// implementation PRs. The flag is carried as data — rather than as a
    /// separate action variant — because the underlying tracker port
    /// (`Tracker::create_or_find_pr`) already takes the same flag, so a
    /// single dispatcher arm can hand it through unchanged.
    ///
    /// Per `docs/architecture/decision.md`, `title` and `body` come from
    /// the `ProcessRun`'s `parsed_output = PrDraft { pr_title, pr_body }`.
    /// Holding them on the action keeps the post-processing chain
    /// pure-data-driven and lets a future replay re-fire the same chain
    /// after a crash without re-parsing the agent's output.
    CreatePr {
        run_id: i64,
        head: String,
        base: String,
        title: String,
        body: String,
        strip_close_keywords: bool,
    },
    /// Post one review-thread reply on `pr_number`'s thread `thread_id`,
    /// and (when `resolved` is true) mark the thread resolved. Per
    /// `docs/architecture/decision.md`, Decide emits one variant per
    /// pending `thread_id` after a successful fix run, in the order the
    /// agent surfaced them. Execute persists each successful
    /// `thread_id` to `process_runs.delivered_thread_ids` immediately
    /// after the tracker call returns so a crash mid-batch can only
    /// duplicate the unconfirmed tail.
    ///
    /// `run_id` is the `process_runs.id` whose `parsed_output` produced
    /// this reply; it lets Execute target the correct row when
    /// appending to `delivered_thread_ids`. `pr_number` rides on the
    /// action because Decide's pure-function output already saw it on
    /// `snap.{design,impl}_pr` — re-reading it from the issue row at
    /// dispatch time would couple Execute to a second `IssueRepository`
    /// lookup for data Decide already had.
    ///
    /// `resolved=false` MUST NOT call the resolve mutation on the
    /// tracker, mirroring the `Tracker::reply_and_resolve_thread`
    /// contract documented in `application::port::tracker`. The
    /// per-call boolean is what lets a reply-only fix run avoid
    /// silently suppressing further reviewer attention.
    ReplyAndResolveThread {
        run_id: i64,
        pr_number: u64,
        thread_id: String,
        body: String,
        resolved: bool,
    },
}

/// Best-effort tracker-side mutations.
///
/// Tracker actions intentionally run *before* `git_actions` because field
/// order is authoritative; do not reintroduce numeric priorities to swap
/// the order back to the legacy `cupola-old` behaviour.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum TrackerAction {
    /// Remove the untrusted `agent:ready` label so the issue stops looking
    /// ready in the next cycle. Per `docs/architecture/decision.md`, this is
    /// emitted only from open `Idle` issues whose `agent:ready` label was
    /// applied by an untrusted actor; it is never emitted from active states.
    /// MVP scope is label removal only — no tracker comment is posted.
    RejectUntrustedReadyIssue,
    /// Close the tracker-side issue. Per
    /// `docs/architecture/decision.md`, this is the persistent
    /// `Completed`-state action Decide emits when
    /// `tracker.close_issue_on_completed = true` and the tracker still
    /// reports the issue as open. The tracker-side contract is
    /// idempotent so the persistent re-fire pattern is safe — Decide
    /// keeps emitting `CloseIssue` each cycle until the next Collect
    /// observes the issue as closed and the row stops matching the
    /// "still open" predicate.
    CloseIssue,
}

/// Best-effort local git mutations executed last in the per-issue chain.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum GitAction {
    /// Remove the worktree directory associated with a Completed issue
    /// and clear `Issue.worktree_path` to NULL so the persistent action
    /// stops re-firing on the next cycle. Per
    /// `docs/architecture/decision.md`, the path is carried on the
    /// action so Execute does not need to re-read `Issue.worktree_path`
    /// to dispatch — Decide's pure-function output stays
    /// filesystem-agnostic but ships the precomputed path the per-issue
    /// dispatcher needs.
    CleanupWorktree { worktree_path: String },
}

/// Result of `decide` for one issue.
///
/// Field order matches `docs/architecture/decision.md`'s execution order.
/// Execute walks the fields in declaration order, so reordering them here
/// is a behaviour change, not a refactor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub next_state: State,
    pub metadata_updates: MetadataUpdates,
    pub local_actions: Vec<LocalAction>,
    pub spawn: Option<SpawnAction>,
    pub post_processing: Vec<PostProcessingAction>,
    pub tracker_actions: Vec<TrackerAction>,
    pub git_actions: Vec<GitAction>,
}

impl Decision {
    /// "Move to `next_state` and do nothing else this cycle."
    ///
    /// The shape every "no actions, only state" row in
    /// `state-machine.md` produces — the Idle hold rows, terminal `Closed`
    /// / `Paused`, and the `*ReviewWaiting` quiescent rows. Carrying it as
    /// a named helper keeps those decide rows from repeating the all-empty
    /// struct literal and lets the same constructor cover both "stay" and
    /// "advance" cases without forking the API.
    pub fn stay(next_state: State) -> Self {
        Self {
            next_state,
            metadata_updates: MetadataUpdates::default(),
            local_actions: Vec::new(),
            spawn: None,
            post_processing: Vec::new(),
            tracker_actions: Vec::new(),
            git_actions: Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_updates_default_is_all_none() {
        let updates = MetadataUpdates::default();
        assert_eq!(updates.ci_fix_count, None);
    }

    #[test]
    fn decision_stay_preserves_state_with_no_updates_or_actions() {
        let decision = Decision::stay(State::Idle);

        assert_eq!(decision.next_state, State::Idle);
        assert_eq!(decision.metadata_updates, MetadataUpdates::default());
        assert!(decision.local_actions.is_empty());
        assert!(decision.spawn.is_none());
        assert!(decision.post_processing.is_empty());
        assert!(decision.tracker_actions.is_empty());
        assert!(decision.git_actions.is_empty());
    }

    #[test]
    fn decision_stay_carries_arbitrary_next_state() {
        let decision = Decision::stay(State::Closed);

        assert_eq!(decision.next_state, State::Closed);
    }

    #[test]
    fn decision_can_carry_metadata_updates_alongside_state() {
        let decision = Decision {
            metadata_updates: MetadataUpdates {
                ci_fix_count: Some(0),
            },
            ..Decision::stay(State::ImplementationReviewWaiting)
        };

        assert_eq!(decision.next_state, State::ImplementationReviewWaiting);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    }
}
