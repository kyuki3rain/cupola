//! Pure decision functions per `From`-state.
//!
//! Authoritative for: R-DE.1 (purity) and R-T.1 (per-row test coverage), of
//! the rows that have landed so far. T3.4 covers the `Idle` rows of
//! `docs/architecture/state-machine.md`; T3.5 covers the two
//! command-only / terminal `From`-states (`Paused` and `Closed`) which the
//! spec defines as having no snapshot-driven transitions. Later slices add
//! the remaining states. The dispatcher (`decide(prev, snap, cfg) ->
//! Decision`) is still deliberately not exposed — only three of ten
//! `From`-states have tested rows today, so a half-built top-level `match`
//! would risk routing the seven uncovered states through a default arm.
//!
//! ## Config view
//!
//! `Config` lives in the `application` layer per the project's clean
//! architecture rules; `domain` cannot depend on it. Until a domain-side
//! configuration view is needed by more than one decide row, each
//! `decide_*` function takes only the scalar config fields it actually
//! reads. T3.4's `Idle` rows read exactly one such field
//! (`max_retries`), so the signature stays narrow on purpose.
//!
//! ## Action emission scope
//!
//! T3.4 covered `next_state` only. Per-row action wiring has landed in two
//! steps so far:
//!
//! - **Row 3** (untrusted ready label, T3.6) attaches
//!   `TrackerAction::RejectUntrustedReadyIssue` so Execute removes the
//!   untrusted label this cycle.
//! - **Row 5** (trusted-ready, uninitialized, retry budget remains, T4.1)
//!   attaches `LocalAction::InitializeWorkspace` so Execute runs the
//!   synchronous local setup this cycle.
//!
//! The Row 4 exhaustion partner of Row 5 intentionally does *not* emit
//! `InitializeWorkspace` — once the budget is spent the issue moves to
//! `Paused`, and re-driving the failing init from there would defeat the
//! retry cap. Rows 1, 2, and 6–10 still produce a plain
//! [`Decision::stay`] today: the smart-route rows pick up their concrete
//! effects in later slices.
//!
//! For T3.5's `Paused` and `Closed` rows, `Decision::stay(...)` is the
//! final shape rather than a placeholder: `decision.md`'s per-`next_state`
//! table lists "none" across `local_actions` / `spawn` / `post_processing`
//! / `tracker_actions` / `git_actions` for both states.
//!
//! ## Production wiring is deferred on purpose
//!
//! `decide_idle` has **no production caller** in this slice. The polling
//! loop's Persist/Execute phases are not yet built, Collect emits `None`
//! for `design_pr` / `impl_pr` until PR observation lands (T6.x), and the
//! repository read path (`IssueRepository::list_known_issues` /
//! `KnownIssueRef`) still projects only `state` — `worktree_path` and
//! `init_failure_count` are not surfaced yet. Today `decide_idle` is
//! exercised end-to-end only by the unit tests below; widening the
//! production read paths so the smart-route rows are reachable in real
//! cycles is the explicit job of the later slices that introduce those
//! rows' production effects.

use crate::domain::decision::{Decision, LocalAction, TrackerAction};
use crate::domain::issue::Issue;
use crate::domain::snapshot::{IssueSnapshot, PrState, WorldSnapshot};
use crate::domain::state::State;

/// Decide for one `Idle` issue.
///
/// Rows are evaluated in the order they appear in
/// `docs/architecture/state-machine.md` — first match wins. Most rows
/// return a plain [`Decision::stay`]; the two rows wired in so far also
/// attach an action — Row 3 emits
/// [`TrackerAction::RejectUntrustedReadyIssue`] and Row 5 emits
/// [`LocalAction::InitializeWorkspace`]. See the module-level note on
/// action staging for the per-row breakdown.
pub fn decide_idle(prev: &Issue, snap: &WorldSnapshot, max_retries: u32) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::Idle,
        "decide_idle called with non-Idle prev.state",
    );

    // Row 1: closed-on-tracker beats every other row, including the
    // smart-route rows below — once the issue is gone, no init/PR state
    // can pull it back into the active workflow.
    let (has_ready_label, ready_label_trusted) = match &snap.issue {
        IssueSnapshot::Closed => return Decision::stay(State::Closed),
        IssueSnapshot::Open {
            has_ready_label,
            ready_label_trusted,
            ..
        } => (*has_ready_label, *ready_label_trusted),
    };

    // Row 2: open but unlabelled — hold in `Idle`. Trust state is inert
    // here (per `world-snapshot.md`) so we do not branch on it.
    if !has_ready_label {
        return Decision::stay(State::Idle);
    }

    // Row 3: ready label present but the actor is untrusted. T3.6 attaches
    // `RejectUntrustedReadyIssue` so Execute removes the untrusted label
    // this cycle. `next_state` is still `Idle`: per the spec the row is a
    // security short-circuit, so neither the initialization rows nor the
    // smart-route rows below it run.
    if !ready_label_trusted {
        let mut decision = Decision::stay(State::Idle);
        decision
            .tracker_actions
            .push(TrackerAction::RejectUntrustedReadyIssue);
        return decision;
    }

    let initialized = prev.worktree_path.is_some();

    // Rows 4–5: trusted-ready, still uninitialized. Compare against
    // `max_retries` per `state-machine.md`'s
    // `prev.init_failure_count >= max_retries` boundary.
    //
    // Row 4 stays action-free per `decision.md`'s per-`next_state` table
    // (`Paused` has no local actions). Row 5 emits
    // `LocalAction::InitializeWorkspace` so Execute runs the synchronous
    // local setup this cycle. The action is *not* emitted on Row 4: once
    // the budget is exhausted the issue moves to `Paused`, and re-driving
    // the failing init from there would defeat the retry cap.
    if !initialized {
        if prev.init_failure_count >= max_retries {
            return Decision::stay(State::Paused);
        }
        let mut decision = Decision::stay(State::Idle);
        decision
            .local_actions
            .push(LocalAction::InitializeWorkspace);
        return decision;
    }

    // Rows 6–10: trusted-ready and initialized → smart-route by observed
    // PR state. The order matches `state-machine.md`: impl PR outranks
    // design PR, merged outranks open, and the default fallback is
    // `DesignRunning`. Rows 6–9 only fire on exact `Merged` / `Open`
    // matches; a `Closed` PR falls through to the next layer (e.g. a
    // closed design PR with no impl PR yet still routes to
    // `DesignRunning`), which lines up with how cupola-old's
    // `initialize_running` smart-route handled the same shape.
    if let Some(pr) = &snap.impl_pr {
        match pr.state {
            PrState::Merged => return Decision::stay(State::Completed),
            PrState::Open => return Decision::stay(State::ImplementationReviewWaiting),
            PrState::Closed => {}
        }
    }
    if let Some(pr) = &snap.design_pr {
        match pr.state {
            PrState::Merged => return Decision::stay(State::ImplementationRunning),
            PrState::Open => return Decision::stay(State::DesignReviewWaiting),
            PrState::Closed => {}
        }
    }
    Decision::stay(State::DesignRunning)
}

/// Decide for one `Paused` issue.
///
/// `Paused` is command-only per `state-machine.md`: the polling loop never
/// advances it, and the only path back to `Idle` is an explicit
/// `cupola reset` command which bypasses `decide` entirely. Snapshot
/// observations — including a tracker-side close, a re-added `agent:ready`
/// label, or any PR state change — are inert here. The function therefore
/// takes no `WorldSnapshot` argument: a parameter we never read would
/// invite future readers to wire in a transition that the spec forbids.
pub fn decide_paused(prev: &Issue) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::Paused,
        "decide_paused called with non-Paused prev.state",
    );
    Decision::stay(State::Paused)
}

/// Decide for one `Closed` issue.
///
/// `Closed` has no snapshot-driven transitions per `state-machine.md`. The
/// canonical example is reopen-after-close: even when the tracker reports
/// the issue as `Open` again, `decide` must hold in `Closed` because the
/// spec requires `cupola reset` in addition to the reopen before the issue
/// re-enters the active workflow. As with `decide_paused`, `WorldSnapshot`
/// is not a parameter — the snapshot is intentionally not consulted.
pub fn decide_closed(prev: &Issue) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::Closed,
        "decide_closed called with non-Closed prev.state",
    );
    Decision::stay(State::Closed)
}

#[cfg(test)]
mod tests {
    //! Row-by-row coverage of the `Idle` transition table in
    //! `docs/architecture/state-machine.md`. One test per row, in the same
    //! order the spec lists them. Helpers are deliberately tiny so each
    //! test reads as a literal restatement of its row.

    use super::*;
    use crate::domain::snapshot::PrSnapshot;

    fn idle_issue(worktree_path: Option<&str>, init_failure_count: u32) -> Issue {
        Issue {
            state: State::Idle,
            worktree_path: worktree_path.map(str::to_owned),
            init_failure_count,
        }
    }

    fn open_issue(has_ready_label: bool, ready_label_trusted: bool) -> IssueSnapshot {
        IssueSnapshot::Open {
            has_ready_label,
            ready_label_trusted,
            weight: None,
        }
    }

    fn snap(issue: IssueSnapshot) -> WorldSnapshot {
        WorldSnapshot {
            issue,
            design_pr: None,
            impl_pr: None,
        }
    }

    fn pr(state: PrState) -> PrSnapshot {
        PrSnapshot { state }
    }

    /// Row 1: tracker reports the issue closed → `Closed` regardless of
    /// any other field.
    #[test]
    fn idle_row_1_closed_issue_goes_to_closed() {
        let prev = idle_issue(None, 0);
        let snap = snap(IssueSnapshot::Closed);

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Closed);
    }

    /// Row 1 supersedes smart routing: even a fully initialized issue
    /// with a merged impl PR moves to `Closed` once the tracker drops it.
    #[test]
    fn idle_row_1_closed_issue_beats_smart_routing() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(IssueSnapshot::Closed);
        snap.impl_pr = Some(pr(PrState::Merged));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Closed);
    }

    /// Row 2: open issue with no ready label → stay `Idle`.
    #[test]
    fn idle_row_2_no_ready_label_stays_idle() {
        let prev = idle_issue(None, 0);
        let snap = snap(open_issue(false, false));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Idle);
    }

    /// Row 3: ready label present but untrusted → stay `Idle` and emit
    /// `RejectUntrustedReadyIssue` so Execute removes the untrusted label
    /// this cycle (T3.6). The `tracker_actions` half is asserted here in
    /// addition to `next_state` so a future regression that drops the
    /// emission shows up as a row-test failure rather than only as the
    /// integration test going red.
    #[test]
    fn idle_row_3_untrusted_ready_label_stays_idle_and_rejects() {
        let prev = idle_issue(None, 0);
        let snap = snap(open_issue(true, false));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Idle);
        assert_eq!(
            decision.tracker_actions,
            vec![TrackerAction::RejectUntrustedReadyIssue],
        );
    }

    /// Row 3 short-circuit: untrusted ready label must win even when the
    /// init retry budget is already exhausted. Without the short-circuit
    /// this issue would otherwise match row 4 (`Paused`). The
    /// `RejectUntrustedReadyIssue` action must still be emitted in this
    /// boundary case.
    #[test]
    fn idle_row_3_untrusted_ready_label_short_circuits_paused() {
        let prev = idle_issue(None, 5);
        let snap = snap(open_issue(true, false));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Idle);
        assert_eq!(
            decision.tracker_actions,
            vec![TrackerAction::RejectUntrustedReadyIssue],
        );
    }

    /// Row 4: trusted-ready, uninitialized, retry budget exhausted →
    /// `Paused`. Boundary: `>=` matches the spec, so `count == limit`
    /// pauses. The `local_actions` half is also pinned empty so a future
    /// regression that lets `InitializeWorkspace` leak into the Paused row
    /// (which `decision.md`'s per-`next_state` table forbids) shows up
    /// here, not just downstream when Execute starts spending the retry
    /// budget that was supposed to be exhausted.
    #[test]
    fn idle_row_4_trusted_uninitialized_retry_exhausted_goes_paused() {
        let prev = idle_issue(None, 3);
        let snap = snap(open_issue(true, true));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Paused);
        assert!(decision.local_actions.is_empty());
    }

    /// Row 5: trusted-ready, uninitialized, retry budget remains → stay
    /// `Idle` and emit `LocalAction::InitializeWorkspace` so Execute runs the
    /// synchronous local setup this cycle. The `local_actions` half is
    /// asserted alongside `next_state` so a future regression that drops
    /// the emission shows up as a row-test failure rather than only as the
    /// initialization integration tests (T4.2+) going red.
    #[test]
    fn idle_row_5_trusted_uninitialized_retry_under_cap_emits_initialize_workspace() {
        let prev = idle_issue(None, 2);
        let snap = snap(open_issue(true, true));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Idle);
        assert_eq!(
            decision.local_actions,
            vec![LocalAction::InitializeWorkspace],
        );
    }

    /// Row 6: smart route — initialized + merged impl PR → `Completed`.
    /// Impl PR outranks design PR, so this also covers the
    /// merged-impl-with-merged-design case.
    #[test]
    fn idle_row_6_initialized_impl_merged_goes_completed() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.impl_pr = Some(pr(PrState::Merged));
        snap.design_pr = Some(pr(PrState::Merged));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Completed);
    }

    /// Row 7: smart route — initialized + open impl PR →
    /// `ImplementationReviewWaiting`.
    #[test]
    fn idle_row_7_initialized_impl_open_goes_impl_review_waiting() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.impl_pr = Some(pr(PrState::Open));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::ImplementationReviewWaiting);
    }

    /// Row 8: smart route — initialized + merged design PR (no impl PR
    /// yet) → `ImplementationRunning`.
    #[test]
    fn idle_row_8_initialized_design_merged_goes_impl_running() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.design_pr = Some(pr(PrState::Merged));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::ImplementationRunning);
    }

    /// Row 9: smart route — initialized + open design PR (no impl PR
    /// yet) → `DesignReviewWaiting`.
    #[test]
    fn idle_row_9_initialized_design_open_goes_design_review_waiting() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.design_pr = Some(pr(PrState::Open));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::DesignReviewWaiting);
    }

    /// Row 10: smart route — initialized with no observable PR yet →
    /// `DesignRunning` is the default fallback.
    #[test]
    fn idle_row_10_initialized_no_pr_goes_design_running() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let snap = snap(open_issue(true, true));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::DesignRunning);
    }

    /// A closed impl/design PR is *not* one of the values rows 6–9 match
    /// against (those rows fire only on `Merged` / `Open`). Per
    /// `state-machine.md` the row falls through to the default
    /// `DesignRunning` route, mirroring the same fall-through that
    /// cupola-old's initialize-running smart-route used for closed PRs.
    #[test]
    fn idle_row_10_initialized_closed_prs_fall_through_to_design_running() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.impl_pr = Some(pr(PrState::Closed));
        snap.design_pr = Some(pr(PrState::Closed));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::DesignRunning);
    }

    /// `Decision::stay` carries no `metadata_updates` and no actions; T3.4
    /// only owns `next_state`. Pinning the no-action half of the contract
    /// guards against a future row sneaking in metadata or effects
    /// without an explicit slice covering them.
    #[test]
    fn idle_decisions_emit_no_metadata_updates_or_actions() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.impl_pr = Some(pr(PrState::Open));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(
            decision.metadata_updates,
            crate::domain::decision::MetadataUpdates::default()
        );
        assert!(decision.local_actions.is_empty());
        assert!(decision.spawn.is_none());
        assert!(decision.post_processing.is_empty());
        assert!(decision.tracker_actions.is_empty());
        assert!(decision.git_actions.is_empty());
    }

    fn paused_issue() -> Issue {
        Issue {
            state: State::Paused,
            worktree_path: None,
            init_failure_count: 0,
        }
    }

    fn closed_issue() -> Issue {
        Issue {
            state: State::Closed,
            worktree_path: None,
            init_failure_count: 0,
        }
    }

    /// `Paused` row: the spec defines a single behaviour — "no
    /// snapshot-driven transitions". Only an explicit `cupola reset`
    /// command moves `Paused` back to `Idle`, and that command bypasses
    /// `decide`. The function therefore takes no snapshot at all; this
    /// test pins the only outcome `decide_paused` can produce.
    #[test]
    fn paused_row_stays_paused() {
        let prev = paused_issue();

        let decision = decide_paused(&prev);

        assert_eq!(decision.next_state, State::Paused);
    }

    /// `Paused` decisions emit no metadata updates and no actions per
    /// `decision.md`'s per-`next_state` table. Pinning the empty-action
    /// shape mirrors the `idle_decisions_emit_no_metadata_updates_or_actions`
    /// guard for the `Idle` rows.
    #[test]
    fn paused_decisions_emit_no_metadata_updates_or_actions() {
        let prev = paused_issue();

        let decision = decide_paused(&prev);

        assert_eq!(
            decision.metadata_updates,
            crate::domain::decision::MetadataUpdates::default()
        );
        assert!(decision.local_actions.is_empty());
        assert!(decision.spawn.is_none());
        assert!(decision.post_processing.is_empty());
        assert!(decision.tracker_actions.is_empty());
        assert!(decision.git_actions.is_empty());
    }

    /// `Closed` row: the spec defines a single behaviour — "no
    /// snapshot-driven transitions", and explicitly notes that reopening
    /// the tracker issue alone has no Cupola effect (`Closed -> Idle`
    /// needs both a reopen *and* `cupola reset`). Because `decide_closed`
    /// does not consume the snapshot, this single test pins the only
    /// outcome the function can produce; the reopen-doesn't-help guarantee
    /// is enforced by the type system rather than the assertion.
    #[test]
    fn closed_row_stays_closed() {
        let prev = closed_issue();

        let decision = decide_closed(&prev);

        assert_eq!(decision.next_state, State::Closed);
    }

    /// `Closed` decisions emit no metadata updates and no actions per
    /// `decision.md`'s per-`next_state` table.
    #[test]
    fn closed_decisions_emit_no_metadata_updates_or_actions() {
        let prev = closed_issue();

        let decision = decide_closed(&prev);

        assert_eq!(
            decision.metadata_updates,
            crate::domain::decision::MetadataUpdates::default()
        );
        assert!(decision.local_actions.is_empty());
        assert!(decision.spawn.is_none());
        assert!(decision.post_processing.is_empty());
        assert!(decision.tracker_actions.is_empty());
        assert!(decision.git_actions.is_empty());
    }
}
