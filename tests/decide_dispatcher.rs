//! Integration test for issue #118: the top-level `decide` dispatcher.
//!
//! `decide(prev, snap, cfg)` matches `prev.state` against `State` and routes
//! to the matching per-row `decide_*` function. The per-row functions
//! already have row-by-row tests in `src/domain/decide.rs`; this test
//! pins the **routing** so a future regression that drops or misroutes a
//! state arm fails loudly rather than silently misclassifying issues.
//!
//! Strategy: for each `State` variant, build a `prev` + `snap` pair whose
//! correct decision is unambiguous and *unique* to the matching `decide_*`
//! function (or to the `Decision::stay(prev.state)` stub for the rows
//! whose bodies have not yet landed). Then invoke `decide(...)` and assert
//! `next_state` matches what the routed function would produce. A wrong
//! arm — e.g. `Idle` → `decide_paused` — would produce a different
//! `next_state` and fail the assertion.
//!
//! Issue #124 landed `decide_design_fixing`, `decide_impl_fixing`, and
//! `decide_completed`, replacing the prior stubs that returned
//! `Decision::stay(prev.state)`. The dispatcher tests below pin the
//! real bodies' routing — each picks an input that is unambiguous and
//! unique to the matching arm, so a future regression that misroutes a
//! state arm fails loudly rather than silently misclassifying issues.

use cupola::domain::decide::{DecideConfig, decide};
use cupola::domain::decision::{GitAction, TrackerAction};
use cupola::domain::issue::Issue;
use cupola::domain::snapshot::{
    IssueSnapshot, PrSnapshot, PrState, ProcessesSnapshot, WorldSnapshot,
};
use cupola::domain::state::State;

/// Hand-built [`DecideConfig`] for routing tests. Values are scoped so
/// the rows that read them (`max_retries` for retry-cap rows;
/// `base_branch` / `strip_close_keywords_from_design_pr` for the
/// design / impl post-processing chains) produce deterministic
/// decisions, but the dispatcher tests below intentionally pick row
/// inputs that short-circuit before those fields matter — what we are
/// pinning here is **which arm fires**, not the per-row body.
fn cfg() -> DecideConfig {
    DecideConfig {
        max_retries: 3,
        max_ci_fix_cycles: 3,
        close_issue_on_completed: true,
        base_branch: "main".to_string(),
        strip_close_keywords_from_design_pr: true,
    }
}

fn issue(state: State) -> Issue {
    Issue::new(state, None, 0, "issue-1").with_tracker_issue_number(1)
}

fn open_trusted_ready() -> IssueSnapshot {
    IssueSnapshot::Open {
        has_ready_label: true,
        ready_label_trusted: true,
        weight: None,
    }
}

fn open_untrusted_ready() -> IssueSnapshot {
    IssueSnapshot::Open {
        has_ready_label: true,
        ready_label_trusted: false,
        weight: None,
    }
}

fn snap(issue: IssueSnapshot) -> WorldSnapshot {
    WorldSnapshot::new(issue, None, None, ProcessesSnapshot::default())
}

fn snap_with_design_pr(issue: IssueSnapshot, design_pr: PrSnapshot) -> WorldSnapshot {
    WorldSnapshot::new(issue, Some(design_pr), None, ProcessesSnapshot::default())
}

fn snap_with_impl_pr(issue: IssueSnapshot, impl_pr: PrSnapshot) -> WorldSnapshot {
    WorldSnapshot::new(issue, None, Some(impl_pr), ProcessesSnapshot::default())
}

/// Idle + closed-on-tracker → Closed. The `Idle` arm's row 1 is the
/// only state that produces `Closed` from this snapshot shape, so a
/// dispatcher that misrouted to any other `decide_*` would fail.
#[test]
fn dispatcher_routes_idle_to_decide_idle() {
    let prev = issue(State::Idle);
    let snap = snap(IssueSnapshot::Closed);

    let decision = decide(&prev, &snap, &cfg());

    assert_eq!(decision.next_state, State::Closed);
}

/// Idle + open + ready label + untrusted actor → stay Idle and emit
/// `RejectUntrustedReadyIssue`. Pins not just the dispatch arm but the
/// fact that the routed function's `tracker_actions` emission survives
/// the dispatcher unchanged. A regression that returned an empty
/// `Decision::stay(Idle)` (e.g. by accidentally routing `Idle` to a
/// stubbed arm) would lose the tracker action and fail this assertion.
#[test]
fn dispatcher_idle_carries_tracker_action_through_dispatcher() {
    let prev = issue(State::Idle);
    let snap = snap(open_untrusted_ready());

    let decision = decide(&prev, &snap, &cfg());

    assert_eq!(decision.next_state, State::Idle);
    assert_eq!(
        decision.tracker_actions,
        vec![TrackerAction::RejectUntrustedReadyIssue],
    );
}

/// Paused → stays Paused regardless of snapshot. `decide_paused` ignores
/// `WorldSnapshot` per the spec, so even a closed-on-tracker snapshot
/// must not flip the state — that pins both the dispatch arm and the
/// routed function's behaviour.
#[test]
fn dispatcher_routes_paused_to_decide_paused() {
    let prev = issue(State::Paused);
    let snap = snap(IssueSnapshot::Closed);

    let decision = decide(&prev, &snap, &cfg());

    assert_eq!(decision.next_state, State::Paused);
}

/// Closed → stays Closed regardless of snapshot. Same shape as the
/// `Paused` test above: `decide_closed` is snapshot-blind, so even a
/// reopen on the tracker must not flip the state.
#[test]
fn dispatcher_routes_closed_to_decide_closed() {
    let prev = issue(State::Closed);
    let snap = snap(open_trusted_ready());

    let decision = decide(&prev, &snap, &cfg());

    assert_eq!(decision.next_state, State::Closed);
}

/// DesignRunning + closed-on-tracker → Closed. Row 1 of
/// `decide_design_running` short-circuits to `Closed`, which only that
/// arm produces from this snapshot shape.
#[test]
fn dispatcher_routes_design_running_to_decide_design_running() {
    let prev = issue(State::DesignRunning);
    let snap = snap(IssueSnapshot::Closed);

    let decision = decide(&prev, &snap, &cfg());

    assert_eq!(decision.next_state, State::Closed);
}

/// DesignReviewWaiting + design PR merged → ImplementationRunning. Only
/// the `decide_design_review_waiting` arm advances `Merged` design PRs
/// to `ImplementationRunning`; the dispatcher must route here.
#[test]
fn dispatcher_routes_design_review_waiting_to_decide_design_review_waiting() {
    let prev = issue(State::DesignReviewWaiting);
    let snap = snap_with_design_pr(
        open_trusted_ready(),
        PrSnapshot::new(PrState::Merged, false),
    );

    let decision = decide(&prev, &snap, &cfg());

    assert_eq!(decision.next_state, State::ImplementationRunning);
}

/// ImplementationRunning + impl PR merged → Completed. Row 1 of
/// `decide_impl_running` short-circuits to `Completed`, which only that
/// arm produces from this snapshot shape.
#[test]
fn dispatcher_routes_impl_running_to_decide_impl_running() {
    let prev = issue(State::ImplementationRunning);
    let snap = snap_with_impl_pr(
        open_trusted_ready(),
        PrSnapshot::new(PrState::Merged, false),
    );

    let decision = decide(&prev, &snap, &cfg());

    assert_eq!(decision.next_state, State::Completed);
}

/// ImplementationReviewWaiting + impl PR merged → Completed. Same shape
/// as the `ImplementationRunning` test above — the merge-outranks-everything
/// row 1 of `decide_impl_review_waiting` is the only arm that produces
/// `Completed` from this snapshot.
#[test]
fn dispatcher_routes_impl_review_waiting_to_decide_impl_review_waiting() {
    let prev = issue(State::ImplementationReviewWaiting);
    let snap = snap_with_impl_pr(
        open_trusted_ready(),
        PrSnapshot::new(PrState::Merged, false),
    );

    let decision = decide(&prev, &snap, &cfg());

    assert_eq!(decision.next_state, State::Completed);
}

/// DesignFixing + closed-on-tracker → Closed. Row 1 of
/// `decide_design_fixing` short-circuits to `Closed`, which only that
/// arm produces from this snapshot shape. A regression that left the
/// stub `Decision::stay(prev.state)` would surface here as
/// `next_state = DesignFixing`.
#[test]
fn dispatcher_routes_design_fixing_to_decide_design_fixing() {
    let prev = issue(State::DesignFixing);
    let snap = snap(IssueSnapshot::Closed);

    let decision = decide(&prev, &snap, &cfg());

    assert_eq!(decision.next_state, State::Closed);
}

/// ImplementationFixing + merged impl PR → Completed. Row 1 of
/// `decide_impl_fixing` short-circuits to `Completed` (merge outranks
/// every other row, including the issue-closed short-circuit). Picking
/// the merged-PR snapshot here pins both the dispatch arm and the
/// impl-side priority quirk: a regression that misrouted to
/// `decide_design_fixing` would not produce `Completed` from this
/// shape.
#[test]
fn dispatcher_routes_impl_fixing_to_decide_impl_fixing() {
    let prev = issue(State::ImplementationFixing);
    let snap = snap_with_impl_pr(
        open_trusted_ready(),
        PrSnapshot::new(PrState::Merged, false),
    );

    let decision = decide(&prev, &snap, &cfg());

    assert_eq!(decision.next_state, State::Completed);
}

/// Completed + open-on-tracker + worktree set → stays Completed and
/// emits both `CloseIssue` and `CleanupWorktree`. Pins the dispatch
/// arm and the routed function's full action contract: a regression
/// that left the stub `Decision::stay(prev.state)` (or that misrouted
/// to a snapshot-blind arm) would lose the actions and surface here.
#[test]
fn dispatcher_routes_completed_to_decide_completed() {
    let prev = Issue::new(
        State::Completed,
        Some("/tmp/wt-completed".to_string()),
        0,
        "issue-completed",
    )
    .with_tracker_issue_number(1);
    let snap = snap(open_trusted_ready());

    let decision = decide(&prev, &snap, &cfg());

    assert_eq!(decision.next_state, State::Completed);
    assert_eq!(decision.tracker_actions, vec![TrackerAction::CloseIssue]);
    assert_eq!(
        decision.git_actions,
        vec![GitAction::CleanupWorktree {
            worktree_path: "/tmp/wt-completed".to_string(),
        }],
    );
}
