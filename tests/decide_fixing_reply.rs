//! Acceptance test for issue #125: a `*Fixing` row whose `*_fix`
//! process has succeeded with pending replies must emit `Push +
//! ReplyAndResolveThread*` for every still-undelivered `thread_id`.
//!
//! Per the issue body's primary acceptance criterion:
//! > fix succeeded + pending threads → `Push` + `ReplyAndResolveThread`
//! > が emit されることを確認。
//!
//! The chain shape per `docs/architecture/decision.md`'s "Per
//! next_state" table for `DesignFixing` and `ImplementationFixing`:
//! > `Push + ReplyAndResolveThread*` for pending `thread_id`s
//!
//! Pending replies are computed per the spec's
//! `pending_thread_ids = parsed_output.ThreadReplies.thread_ids \ delivered_thread_ids`
//! definition; threads already in `delivered_thread_ids` MUST NOT
//! re-fire. Stale runs are excluded — pinned in
//! `tests/decide_design_fixing.rs` already, so this test focuses on
//! the new emission shape.

use cupola::domain::decide::{decide_design_fixing, decide_impl_fixing};
use cupola::domain::decision::PostProcessingAction;
use cupola::domain::issue::Issue;
use cupola::domain::process_run::{ParsedOutput, ProcessRunState, ThreadReply};
use cupola::domain::snapshot::{
    IssueSnapshot, PrSnapshot, PrState, ProcessSnapshot, ProcessesSnapshot, WorldSnapshot,
};
use cupola::domain::state::State;

const FEATURE_NAME: &str = "issue-125";
const MAX_RETRIES: u32 = 3;
const DESIGN_PR: u64 = 42;
const IMPL_PR: u64 = 99;

fn open_trusted() -> IssueSnapshot {
    IssueSnapshot::Open {
        has_ready_label: true,
        ready_label_trusted: true,
        weight: None,
    }
}

fn design_fixing_issue() -> Issue {
    Issue::new(
        State::DesignFixing,
        Some("/tmp/wt-125".to_string()),
        0,
        FEATURE_NAME,
    )
    .with_tracker_issue_number(125)
}

fn impl_fixing_issue() -> Issue {
    Issue::new(
        State::ImplementationFixing,
        Some("/tmp/wt-125".to_string()),
        0,
        FEATURE_NAME,
    )
    .with_tracker_issue_number(125)
}

/// Primary acceptance criterion: a successful design-fix run with a
/// `ThreadReplies` parsed output and one already-delivered + one
/// still-pending thread must emit `Push` followed by exactly one
/// `ReplyAndResolveThread` for the still-pending thread. The
/// already-delivered thread MUST NOT re-fire — the
/// `pending_thread_ids = thread_ids \ delivered_thread_ids`
/// computation is the security boundary that prevents duplicated
/// reviewer notifications.
#[test]
fn design_fixing_succeeded_with_pending_replies_emits_push_and_one_reply() {
    let prev = design_fixing_issue();
    let process = ProcessSnapshot::new(
        301,
        ProcessRunState::Succeeded,
        false,
        false,
        Some(ParsedOutput::ThreadReplies(vec![
            ThreadReply {
                thread_id: "T_DELIVERED".into(),
                body: "stale reply".into(),
                resolved: false,
            },
            ThreadReply {
                thread_id: "T_PENDING".into(),
                body: "fresh reply".into(),
                resolved: true,
            },
        ])),
        0,
    )
    .with_delivered_thread_ids(vec!["T_DELIVERED".into()]);
    let snap = WorldSnapshot::new(
        open_trusted(),
        Some(PrSnapshot::new(PrState::Open, true).with_pr_number(DESIGN_PR)),
        None,
        ProcessesSnapshot::default().with_design_fix(process),
    );

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::DesignFixing);
    assert!(decision.spawn.is_none());
    assert_eq!(
        decision.post_processing,
        vec![
            PostProcessingAction::Push {
                run_id: 301,
                branch: format!("cupola/{FEATURE_NAME}/design"),
            },
            PostProcessingAction::ReplyAndResolveThread {
                run_id: 301,
                pr_number: DESIGN_PR,
                thread_id: "T_PENDING".into(),
                body: "fresh reply".into(),
                resolved: true,
            },
        ],
    );
}

/// Mirror for the impl-side fixing row. The branch convention is
/// `cupola/{feature_name}/main` per the spec, distinguishing it from
/// the design-side `/design` branch. Pinning the branch shape catches
/// a regression that swapped the impl branch for the design one.
#[test]
fn impl_fixing_succeeded_with_pending_replies_emits_push_and_one_reply() {
    let prev = impl_fixing_issue();
    let process = ProcessSnapshot::new(
        302,
        ProcessRunState::Succeeded,
        false,
        false,
        Some(ParsedOutput::ThreadReplies(vec![ThreadReply {
            thread_id: "T_NEW".into(),
            body: "impl fix reply".into(),
            resolved: false,
        }])),
        0,
    );
    let snap = WorldSnapshot::new(
        open_trusted(),
        None,
        Some(PrSnapshot::new(PrState::Open, true).with_pr_number(IMPL_PR)),
        ProcessesSnapshot::default().with_impl_fix(process),
    );

    let decision = decide_impl_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.next_state, State::ImplementationFixing);
    assert!(decision.spawn.is_none());
    assert_eq!(
        decision.post_processing,
        vec![
            PostProcessingAction::Push {
                run_id: 302,
                branch: format!("cupola/{FEATURE_NAME}/main"),
            },
            PostProcessingAction::ReplyAndResolveThread {
                run_id: 302,
                pr_number: IMPL_PR,
                thread_id: "T_NEW".into(),
                body: "impl fix reply".into(),
                resolved: false,
            },
        ],
    );
}

/// Multiple pending replies fire as multiple `ReplyAndResolveThread`
/// actions in the order the agent surfaced them, sandwiched by a
/// single `Push` at the head of the chain. The single-Push shape is
/// load-bearing: the spec says "Push + ReplyAndResolveThread*" — one
/// push per chain, not per reply.
#[test]
fn fixing_succeeded_emits_single_push_then_one_reply_per_pending_thread() {
    let prev = design_fixing_issue();
    let process = ProcessSnapshot::new(
        303,
        ProcessRunState::Succeeded,
        false,
        false,
        Some(ParsedOutput::ThreadReplies(vec![
            ThreadReply {
                thread_id: "A".into(),
                body: "reply A".into(),
                resolved: false,
            },
            ThreadReply {
                thread_id: "B".into(),
                body: "reply B".into(),
                resolved: true,
            },
        ])),
        0,
    );
    let snap = WorldSnapshot::new(
        open_trusted(),
        Some(PrSnapshot::new(PrState::Open, true).with_pr_number(DESIGN_PR)),
        None,
        ProcessesSnapshot::default().with_design_fix(process),
    );

    let decision = decide_design_fixing(&prev, &snap, MAX_RETRIES);

    assert_eq!(decision.post_processing.len(), 3);
    assert!(matches!(
        decision.post_processing[0],
        PostProcessingAction::Push { run_id: 303, .. },
    ));
    let expected_threads: Vec<(&str, bool)> = vec![("A", false), ("B", true)];
    for (i, (expected_id, expected_resolved)) in expected_threads.into_iter().enumerate() {
        match &decision.post_processing[i + 1] {
            PostProcessingAction::ReplyAndResolveThread {
                thread_id,
                resolved,
                ..
            } => {
                assert_eq!(thread_id, expected_id);
                assert_eq!(*resolved, expected_resolved);
            }
            other => panic!(
                "expected ReplyAndResolveThread at index {}, got {other:?}",
                i + 1
            ),
        }
    }
}
