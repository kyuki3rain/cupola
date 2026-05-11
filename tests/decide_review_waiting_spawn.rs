//! Acceptance test for issue #125: `*ReviewWaiting` rows that route to
//! `*Fixing` must now also emit a `SpawnAction::Process { *Fix, causes,
//! New }` so the spawn-pool admits a fresh fix run this cycle. The
//! `causes` set is derived from the snapshot conditions per
//! `docs/architecture/state-machine.md`.
//!
//! Per the issue body's primary acceptance criterion:
//! > `DesignReviewWaiting` で `has_review_comments=true` →
//! > `DesignFixing` + `SpawnAction::Process { DesignFix, causes:
//! > [ReviewComments] }` が emit されることを確認。
//!
//! The impl-side rows are pinned alongside the design-side row so a
//! regression that wired one direction but not the other surfaces here
//! rather than later in the cycle integration test.

use cupola::domain::decide::{decide_design_review_waiting, decide_impl_review_waiting};
use cupola::domain::decision::SpawnAction;
use cupola::domain::issue::Issue;
use cupola::domain::process_run::{FixingCause, ProcessRunKind};
use cupola::domain::session::SessionMode;
use cupola::domain::snapshot::{
    CiStatus, IssueSnapshot, PrSnapshot, PrState, ProcessesSnapshot, WorldSnapshot,
};
use cupola::domain::state::State;

const FEATURE_NAME: &str = "issue-125";

fn open_trusted() -> IssueSnapshot {
    IssueSnapshot::Open {
        has_ready_label: true,
        ready_label_trusted: true,
        weight: None,
    }
}

fn design_review_waiting_issue() -> Issue {
    Issue::new(
        State::DesignReviewWaiting,
        Some("/tmp/wt-125".to_string()),
        0,
        FEATURE_NAME,
    )
    .with_tracker_issue_number(125)
}

fn impl_review_waiting_issue(ci_fix_count: u32) -> Issue {
    Issue::new(
        State::ImplementationReviewWaiting,
        Some("/tmp/wt-125".to_string()),
        0,
        FEATURE_NAME,
    )
    .with_tracker_issue_number(125)
    .with_ci_fix_count(ci_fix_count)
}

/// Primary acceptance criterion: a `DesignReviewWaiting` row with an
/// open design PR carrying trusted review comments must produce
/// `next_state = DesignFixing` AND emit
/// `SpawnAction::Process { DesignFix, [ReviewComments], New }`. The
/// `next_state` half is preserved from before #125; the spawn half
/// is what this slice lands.
#[test]
fn design_review_waiting_review_comments_emits_design_fix_spawn() {
    let prev = design_review_waiting_issue();
    let snap = WorldSnapshot::new(
        open_trusted(),
        Some(PrSnapshot::new(PrState::Open, true).with_pr_number(42)),
        None,
        ProcessesSnapshot::default(),
    );

    let decision = decide_design_review_waiting(&prev, &snap);

    assert_eq!(decision.next_state, State::DesignFixing);
    assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    assert_eq!(
        decision.spawn,
        Some(SpawnAction::Process {
            kind: ProcessRunKind::DesignFix,
            causes: vec![FixingCause::ReviewComments],
            session: SessionMode::New,
        }),
    );
}

/// Mirror for the impl-side review-comments row. The cause set is the
/// same single-element `[ReviewComments]` because review outranks
/// CI/conflict in the priority chain — even though the same PR also
/// reports `ci_status=Failure`, the spawn carries only `ReviewComments`
/// per the row 4 of `state-machine.md`'s `ImplementationReviewWaiting`
/// table.
#[test]
fn impl_review_waiting_review_comments_emits_impl_fix_spawn() {
    let prev = impl_review_waiting_issue(0);
    let snap = WorldSnapshot::new(
        open_trusted(),
        None,
        Some(
            PrSnapshot::new(PrState::Open, true)
                .with_pr_number(99)
                .with_ci_status(CiStatus::Failure),
        ),
        ProcessesSnapshot::default(),
    );

    let decision = decide_impl_review_waiting(&prev, &snap);

    assert_eq!(decision.next_state, State::ImplementationFixing);
    assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    assert_eq!(
        decision.spawn,
        Some(SpawnAction::Process {
            kind: ProcessRunKind::ImplFix,
            causes: vec![FixingCause::ReviewComments],
            session: SessionMode::New,
        }),
    );
}

/// CI failure with conflict (and no review comments) → causes set
/// includes both `CiFailure` and `Conflict`. Pinning both at once
/// guards against a regression that emits only one when both signals
/// fire.
#[test]
fn impl_review_waiting_ci_and_conflict_emits_impl_fix_spawn_with_both_causes() {
    let prev = impl_review_waiting_issue(0);
    let snap = WorldSnapshot::new(
        open_trusted(),
        None,
        Some(
            PrSnapshot::new(PrState::Open, false)
                .with_pr_number(99)
                .with_ci_status(CiStatus::Failure)
                .with_has_conflict(true),
        ),
        ProcessesSnapshot::default(),
    );

    let decision = decide_impl_review_waiting(&prev, &snap);

    assert_eq!(decision.next_state, State::ImplementationFixing);
    assert_eq!(decision.metadata_updates.ci_fix_count, Some(1));
    assert_eq!(
        decision.spawn,
        Some(SpawnAction::Process {
            kind: ProcessRunKind::ImplFix,
            causes: vec![FixingCause::CiFailure, FixingCause::Conflict],
            session: SessionMode::New,
        }),
    );
}

/// Exhausted CI/conflict budget MUST NOT emit a spawn — the row
/// collapses to "stay in `ImplementationReviewWaiting` with no
/// metadata write" per the `ci_fix_exhausted=true` branch in
/// `state-machine.md`.
#[test]
fn impl_review_waiting_ci_failure_with_exhausted_budget_emits_no_spawn() {
    let prev = impl_review_waiting_issue(3);
    let snap = WorldSnapshot::new(
        open_trusted(),
        None,
        Some(
            PrSnapshot::new(PrState::Open, false)
                .with_pr_number(99)
                .with_ci_status(CiStatus::Failure),
        ),
        ProcessesSnapshot::default(),
    )
    .with_ci_fix_exhausted(true);

    let decision = decide_impl_review_waiting(&prev, &snap);

    assert_eq!(decision.next_state, State::ImplementationReviewWaiting);
    assert!(decision.spawn.is_none());
}
