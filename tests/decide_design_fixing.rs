//! Row-by-row coverage of the `DesignFixing` transition table in
//! `docs/architecture/state-machine.md`. Each test pins one row of the
//! per-state spec table so a future regression that reorders the
//! priority chain or drops a row surfaces here, not deep in the cycle
//! integration test surface.
//!
//! Per the issue body, `decide_design_fixing` owns `next_state` and
//! `metadata_updates.ci_fix_count` only — the spawn / reply emission
//! halves of rows 6, 7, and 9 are owned by the slice that wires the
//! `SpawnAction::Process { DesignFix, .. }` and
//! `Push + ReplyAndResolveThread*` chains. The "stay in DesignFixing"
//! shape these rows produce here is the conservative observable: the
//! per-cycle pipeline stays in the same state until the spawn slice
//! lands.

use cupola::domain::decide::decide_design_fixing;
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

fn design_fixing_issue() -> Issue {
    Issue::new(
        State::DesignFixing,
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

fn snap_with_open_design_pr_and_fix(fix: Option<ProcessSnapshot>) -> WorldSnapshot {
    let mut processes = ProcessesSnapshot::default();
    if let Some(fix) = fix {
        processes = processes.with_design_fix(fix);
    }
    WorldSnapshot::new(open_trusted(), Some(open_pr_with_review()), None, processes)
}

fn design_fix_process(state: ProcessRunState, consecutive_failures: u32) -> ProcessSnapshot {
    ProcessSnapshot::new(101, state, false, false, None, consecutive_failures)
}

/// Row 1: tracker close beats every other row. `ci_fix_count` is
/// unchanged per the per-row table.
#[test]
fn design_fixing_row_1_closed_issue_goes_to_closed() {
    let prev = design_fixing_issue();
    let snap = WorldSnapshot::new(
        IssueSnapshot::Closed,
        Some(open_pr_with_review()),
        None,
        ProcessesSnapshot::default(),
    );

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::Closed);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
    assert!(decision.tracker_actions.is_empty());
    assert!(decision.git_actions.is_empty());
}

/// Row 1 supersedes every other row. Even with a merged design PR (Row
/// 2) the close-on-tracker short-circuit must win because the spec
/// orders `issue is Closed` first.
#[test]
fn design_fixing_row_1_closed_issue_beats_merged_pr() {
    let prev = design_fixing_issue();
    let snap = WorldSnapshot::new(
        IssueSnapshot::Closed,
        Some(PrSnapshot::new(PrState::Merged, false)),
        None,
        ProcessesSnapshot::default(),
    );

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::Closed);
}

/// Row 2: design PR merged mid-fix → `ImplementationRunning` and
/// reset `ci_fix_count` to 0. Reset matches the spec table so the
/// follow-up impl-side budget is not pre-burned.
#[test]
fn design_fixing_row_2_pr_merged_goes_impl_running_with_reset() {
    let prev = design_fixing_issue().with_ci_fix_count(2);
    let snap = WorldSnapshot::new(
        open_trusted(),
        Some(PrSnapshot::new(PrState::Merged, false)),
        None,
        ProcessesSnapshot::default(),
    );

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::ImplementationRunning);
    assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
}

/// Row 3: design PR closed mid-fix → `DesignRunning` and reset
/// `ci_fix_count` to 0. The next cycle's design-side spawn slice
/// re-emits a fresh `Design` run.
#[test]
fn design_fixing_row_3_pr_closed_goes_design_running_with_reset() {
    let prev = design_fixing_issue().with_ci_fix_count(2);
    let snap = WorldSnapshot::new(
        open_trusted(),
        Some(PrSnapshot::new(PrState::Closed, false)),
        None,
        ProcessesSnapshot::default(),
    );

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::DesignRunning);
    assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
}

/// Row 4: design PR observation vanished → `DesignRunning`,
/// `ci_fix_count` unchanged.
#[test]
fn design_fixing_row_4_no_pr_goes_design_running() {
    let prev = design_fixing_issue().with_ci_fix_count(2);
    let snap = WorldSnapshot::new(open_trusted(), None, None, ProcessesSnapshot::default());

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::DesignRunning);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
}

/// Row 5: `consecutive_failures >= max_retries` on `design_fix` →
/// `Paused`. Boundary: `>=` matches the spec, so `count == limit`
/// pauses, mirroring every other retry-cap row in the codebase.
#[test]
fn design_fixing_row_5_retry_exhausted_goes_paused() {
    let prev = design_fixing_issue();
    let snap =
        snap_with_open_design_pr_and_fix(Some(design_fix_process(ProcessRunState::Failed, 3)));

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::Paused);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
}

/// Row 6: `design_fix.state == Failed` under the cap → stay in
/// `DesignFixing` and re-emit `DesignFix` so the spawn-pool admits a
/// fresh attempt. Issue #125 wired the spawn emission, preserving the
/// prior run's `causes` so the new row records the same trigger.
#[test]
fn design_fixing_row_6_failed_under_cap_emits_design_fix_spawn_with_prev_causes() {
    let prev = design_fixing_issue();
    let prev_causes = vec![FixingCause::ReviewComments];
    let process = design_fix_process(ProcessRunState::Failed, 1).with_causes(prev_causes.clone());
    let snap = snap_with_open_design_pr_and_fix(Some(process));

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::DesignFixing);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
    assert_eq!(
        decision.spawn,
        Some(SpawnAction::Process {
            kind: ProcessRunKind::DesignFix,
            causes: prev_causes,
            session: SessionMode::New,
        }),
    );
    assert!(decision.post_processing.is_empty());
}

/// Row 7: `design_fix.state == Succeeded` with pending replies remaining
/// → stay in `DesignFixing`. The reply-emission slice will attach the
/// `Push + ReplyAndResolveThread*` chain. `ci_fix_count` unchanged.
#[test]
fn design_fixing_row_7_succeeded_with_pending_replies_stays_design_fixing() {
    let prev = design_fixing_issue();
    let process = ProcessSnapshot::new(
        101,
        ProcessRunState::Succeeded,
        false,
        false,
        Some(ParsedOutput::ThreadReplies(vec![
            ThreadReply {
                thread_id: "T1".into(),
                body: "fix1".into(),
                resolved: false,
            },
            ThreadReply {
                thread_id: "T2".into(),
                body: "fix2".into(),
                resolved: true,
            },
        ])),
        0,
    )
    .with_delivered_thread_ids(vec!["T1".into()]);
    let snap = snap_with_open_design_pr_and_fix(Some(process));

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::DesignFixing);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
    assert!(decision.post_processing.is_empty());
}

/// Row 8: `design_fix.state == Succeeded` and every parsed thread id
/// has been delivered → `DesignReviewWaiting`. `ci_fix_count`
/// unchanged.
#[test]
fn design_fixing_row_8_succeeded_with_all_replies_done_goes_design_review_waiting() {
    let prev = design_fixing_issue();
    let process = ProcessSnapshot::new(
        101,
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
    let snap = snap_with_open_design_pr_and_fix(Some(process));

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::DesignReviewWaiting);
    assert_eq!(decision.metadata_updates.ci_fix_count, None);
}

/// Row 8 boundary: a `Succeeded` run whose parsed output is *not*
/// `ThreadReplies` (e.g. `Empty`) is treated as "no pending replies"
/// and routes to `DesignReviewWaiting`. Pinning this guards against a
/// regression that confused "no parsed replies" with "stay" for
/// non-ThreadReplies outputs.
#[test]
fn design_fixing_row_8_succeeded_with_empty_output_goes_design_review_waiting() {
    let prev = design_fixing_issue();
    let process = ProcessSnapshot::new(
        101,
        ProcessRunState::Succeeded,
        false,
        false,
        Some(ParsedOutput::Empty),
        0,
    );
    let snap = snap_with_open_design_pr_and_fix(Some(process));

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::DesignReviewWaiting);
}

/// Row 9: no `design_fix` process recorded yet → stay in
/// `DesignFixing` and emit `DesignFix` so the spawn-pool admits the
/// initial run. Causes are derived from the still-open PR — the
/// design side only ever triggers on review comments per the spec,
/// so a PR that still has trusted unresolved threads attaches
/// `[ReviewComments]`.
#[test]
fn design_fixing_row_9_no_process_emits_design_fix_spawn() {
    let prev = design_fixing_issue();
    let snap = snap_with_open_design_pr_and_fix(None);

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::DesignFixing);
    assert_eq!(
        decision.spawn,
        Some(SpawnAction::Process {
            kind: ProcessRunKind::DesignFix,
            causes: vec![FixingCause::ReviewComments],
            session: SessionMode::New,
        }),
    );
    assert!(decision.post_processing.is_empty());
}

/// Implicit Running fall-through: a still-running `design_fix` process
/// holds in `DesignFixing` without emitting actions. Not a numbered
/// spec row but the documented "wait for Resolve" shape.
#[test]
fn design_fixing_running_process_stays_design_fixing() {
    let prev = design_fixing_issue();
    let snap =
        snap_with_open_design_pr_and_fix(Some(design_fix_process(ProcessRunState::Running, 0)));

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::DesignFixing);
    assert!(decision.spawn.is_none());
    assert!(decision.post_processing.is_empty());
}

/// Stale-run guard: a `Succeeded` run flagged `is_stale=true` must not
/// advance to `DesignReviewWaiting` even when its parsed output looks
/// like all-replies-delivered. Per `decision.md`'s "Stale runs are
/// ignored" rule, the explicit guard keeps Decide self-consistent.
#[test]
fn design_fixing_stale_succeeded_run_stays_design_fixing() {
    let prev = design_fixing_issue();
    let process = ProcessSnapshot::new(
        101,
        ProcessRunState::Succeeded,
        true,
        false,
        Some(ParsedOutput::Empty),
        0,
    );
    let snap = snap_with_open_design_pr_and_fix(Some(process));

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::DesignFixing);
}

/// Priority guard: merge outranks closed outranks PR-vanished outranks
/// retry-exhausted. Without this guard a regression that reordered the
/// rows could let a budget-spent row overwrite the merge transition.
#[test]
fn design_fixing_priority_merge_beats_retry_exhausted() {
    let prev = design_fixing_issue();
    let snap = WorldSnapshot::new(
        open_trusted(),
        Some(PrSnapshot::new(PrState::Merged, false)),
        None,
        ProcessesSnapshot::default()
            .with_design_fix(design_fix_process(ProcessRunState::Failed, 9)),
    );

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::ImplementationRunning);
    assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
}
