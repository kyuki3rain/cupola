//! Row-by-row coverage of the `ImplementationFixing` transition table
//! in `docs/architecture/state-machine.md`. Mirrors the
//! `decide_design_fixing` row tests with two impl-side specifics
//! asserted explicitly: (1) merge outranks issue close (per the spec
//! note "Merge outranks issue close here and in every
//! implementation-phase state"), and (2) the merge-mid-fix transition
//! drives `Completed`, not `ImplementationRunning`.
//!
//! Per the issue body, `decide_impl_fixing` owns `next_state` and
//! `metadata_updates.ci_fix_count` only — the spawn / reply emission
//! halves of rows 6, 7, and 9 are owned by the slice that wires the
//! `SpawnAction::Process { ImplFix, .. }` and
//! `Push + ReplyAndResolveThread*` chains.

use cupola::domain::decide::decide_impl_fixing;
use cupola::domain::decision::SpawnAction;
use cupola::domain::issue::Issue;
use cupola::domain::process_run::{
    FixingCause, ParsedOutput, ProcessRunKind, ProcessRunState, ThreadReply,
};
use cupola::domain::session::SessionMode;
use cupola::domain::snapshot::{
    IssueSnapshot, PrSnapshot, PrState, ProcessSnapshot, ProcessesSnapshot, WorldSnapshot,
};
use cupola::domain::state::State;

const FEATURE_NAME: &str = "issue-37";
const MAX_RETRIES: u32 = 3;

fn impl_fixing_issue() -> Issue {
    Issue::new(
        State::ImplementationFixing,
        Some("/tmp/wt".to_string()),
        0,
        FEATURE_NAME,
    )
    .with_tracker_issue_number(37)
}

fn open_trusted() -> IssueSnapshot {
    IssueSnapshot::Open {
        has_ready_label: true,
        ready_label_trusted: true,
        weight: None,
    }
}

fn open_pr_with_review() -> PrSnapshot {
    PrSnapshot::new(PrState::Open, true)
}

fn snap_with_open_impl_pr_and_fix(fix: Option<ProcessSnapshot>) -> WorldSnapshot {
    let mut processes = ProcessesSnapshot::default();
    if let Some(fix) = fix {
        processes = processes.with_impl_fix(fix);
    }
    WorldSnapshot::new(open_trusted(), None, Some(open_pr_with_review()), processes)
}

fn impl_fix_process(state: ProcessRunState, consecutive_failures: u32) -> ProcessSnapshot {
    ProcessSnapshot::new(202, state, false, false, None, consecutive_failures)
}

/// Row 1: merged impl PR mid-fix → `Completed` and reset
/// `ci_fix_count` to 0. Merge outranks issue-close per the spec note;
/// check before the issue-closed short-circuit.
#[test]
fn impl_fixing_row_1_merged_pr_goes_completed_with_reset() {
    let prev = impl_fixing_issue().with_ci_fix_count(2);
    let snap = WorldSnapshot::new(
        open_trusted(),
        None,
        Some(PrSnapshot::new(PrState::Merged, false)),
        ProcessesSnapshot::default(),
    );

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::Completed);
    assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
}

/// Row 1 supersedes Row 2: a merged impl PR must drive `Completed`
/// even when the tracker now reports the issue closed. Pins the
/// impl-side priority quirk.
#[test]
fn impl_fixing_row_1_merged_pr_beats_closed_issue() {
    let prev = impl_fixing_issue();
    let snap = WorldSnapshot::new(
        IssueSnapshot::Closed,
        None,
        Some(PrSnapshot::new(PrState::Merged, false)),
        ProcessesSnapshot::default(),
    );

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::Completed);
    assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
}

/// Row 2: tracker close (no merged PR) → `Closed`, `ci_fix_count`
/// unchanged.
#[test]
fn impl_fixing_row_2_closed_issue_goes_to_closed() {
    let prev = impl_fixing_issue();
    let snap = WorldSnapshot::new(
        IssueSnapshot::Closed,
        None,
        Some(open_pr_with_review()),
        ProcessesSnapshot::default(),
    );

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::Closed);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
}

/// Row 3: impl PR closed mid-fix → `ImplementationRunning` and reset
/// `ci_fix_count` to 0.
#[test]
fn impl_fixing_row_3_pr_closed_goes_impl_running_with_reset() {
    let prev = impl_fixing_issue().with_ci_fix_count(2);
    let snap = WorldSnapshot::new(
        open_trusted(),
        None,
        Some(PrSnapshot::new(PrState::Closed, false)),
        ProcessesSnapshot::default(),
    );

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::ImplementationRunning);
    assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
}

/// Row 4: impl PR observation vanished → `ImplementationRunning`,
/// `ci_fix_count` unchanged.
#[test]
fn impl_fixing_row_4_no_pr_goes_impl_running() {
    let prev = impl_fixing_issue().with_ci_fix_count(2);
    let snap = WorldSnapshot::new(open_trusted(), None, None, ProcessesSnapshot::default());

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::ImplementationRunning);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
}

/// Row 5: `consecutive_failures >= max_retries` on `impl_fix` →
/// `Paused`. Boundary: `>=` matches the spec.
#[test]
fn impl_fixing_row_5_retry_exhausted_goes_paused() {
    let prev = impl_fixing_issue();
    let snap = snap_with_open_impl_pr_and_fix(Some(impl_fix_process(ProcessRunState::Failed, 3)));

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::Paused);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
}

/// Row 6: `impl_fix.state == Failed` under the cap → stay in
/// `ImplementationFixing` and re-emit `ImplFix` so the spawn-pool
/// admits a fresh attempt with the prior run's `causes`.
#[test]
fn impl_fixing_row_6_failed_under_cap_emits_impl_fix_spawn_with_prev_causes() {
    let prev = impl_fixing_issue();
    let prev_causes = vec![FixingCause::CiFailure];
    let process = impl_fix_process(ProcessRunState::Failed, 1).with_causes(prev_causes.clone());
    let snap = snap_with_open_impl_pr_and_fix(Some(process));

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::ImplementationFixing);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
    assert_eq!(
        decision.spawn,
        Some(SpawnAction::Process {
            kind: ProcessRunKind::ImplFix,
            causes: prev_causes,
            session: SessionMode::New,
        }),
    );
}

/// Row 7: `impl_fix.state == Succeeded` with pending replies remaining
/// → stay in `ImplementationFixing`.
#[test]
fn impl_fixing_row_7_succeeded_with_pending_replies_stays_impl_fixing() {
    let prev = impl_fixing_issue();
    let process = ProcessSnapshot::new(
        202,
        ProcessRunState::Succeeded,
        false,
        false,
        Some(ParsedOutput::ThreadReplies(vec![
            ThreadReply {
                thread_id: "T1".into(),
                body: "fix1".into(),
                resolved: true,
            },
            ThreadReply {
                thread_id: "T2".into(),
                body: "fix2".into(),
                resolved: false,
            },
        ])),
        0,
    )
    .with_delivered_thread_ids(vec!["T1".into()]);
    let snap = snap_with_open_impl_pr_and_fix(Some(process));

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::ImplementationFixing);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
}

/// Row 8: `impl_fix.state == Succeeded` and every parsed thread id
/// has been delivered → `ImplementationReviewWaiting`. `ci_fix_count`
/// unchanged.
#[test]
fn impl_fixing_row_8_succeeded_with_all_replies_done_goes_impl_review_waiting() {
    let prev = impl_fixing_issue();
    let process = ProcessSnapshot::new(
        202,
        ProcessRunState::Succeeded,
        false,
        false,
        Some(ParsedOutput::ThreadReplies(vec![ThreadReply {
            thread_id: "T1".into(),
            body: "fix".into(),
            resolved: true,
        }])),
        0,
    )
    .with_delivered_thread_ids(vec!["T1".into()]);
    let snap = snap_with_open_impl_pr_and_fix(Some(process));

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::ImplementationReviewWaiting);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
}

/// Row 9: no `impl_fix` process recorded yet → stay in
/// `ImplementationFixing` and emit `ImplFix` so the spawn-pool admits
/// the initial run. Causes are derived from the still-open PR — the
/// fixture below carries `has_review_comments=true`, so the emitted
/// causes contain `[ReviewComments]`.
#[test]
fn impl_fixing_row_9_no_process_emits_impl_fix_spawn() {
    let prev = impl_fixing_issue();
    let snap = snap_with_open_impl_pr_and_fix(None);

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::ImplementationFixing);
    assert_eq!(
        decision.spawn,
        Some(SpawnAction::Process {
            kind: ProcessRunKind::ImplFix,
            causes: vec![FixingCause::ReviewComments],
            session: SessionMode::New,
        }),
    );
}

/// Implicit Running fall-through: a still-running `impl_fix` holds in
/// `ImplementationFixing` without emitting actions.
#[test]
fn impl_fixing_running_process_stays_impl_fixing() {
    let prev = impl_fixing_issue();
    let snap = snap_with_open_impl_pr_and_fix(Some(impl_fix_process(ProcessRunState::Running, 0)));

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::ImplementationFixing);
    assert!(decision.spawn.is_none());
}

/// Stale-run guard: a `Succeeded` run flagged `is_stale=true` must not
/// advance to `ImplementationReviewWaiting`.
#[test]
fn impl_fixing_stale_succeeded_run_stays_impl_fixing() {
    let prev = impl_fixing_issue();
    let process = ProcessSnapshot::new(
        202,
        ProcessRunState::Succeeded,
        true,
        false,
        Some(ParsedOutput::Empty),
        0,
    );
    let snap = snap_with_open_impl_pr_and_fix(Some(process));

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::ImplementationFixing);
}

/// Priority guard: merge mid-fix outranks `consecutive_failures >=
/// max_retries`. Without this guard a regression that reordered the
/// rows could let a budget-spent fix overwrite the merge transition,
/// landing the issue in `Paused` when the spec requires `Completed`.
#[test]
fn impl_fixing_priority_merge_beats_retry_exhausted() {
    let prev = impl_fixing_issue();
    let snap = WorldSnapshot::new(
        open_trusted(),
        None,
        Some(PrSnapshot::new(PrState::Merged, false)),
        ProcessesSnapshot::default().with_impl_fix(impl_fix_process(ProcessRunState::Failed, 9)),
    );

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::Completed);
    assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
}
