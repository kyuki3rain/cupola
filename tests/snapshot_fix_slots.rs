//! Integration test for issue #116 — `ProcessSnapshot` /
//! `ProcessesSnapshot` widening.
//!
//! Issue #116 completes the snapshot shape against
//! `docs/architecture/world-snapshot.md`:
//!
//! - `ProcessSnapshot` gains `index`, `session_id`, and
//!   `delivered_thread_ids` (the spec's pending-reply input).
//! - `ProcessesSnapshot` gains the two fix slots `design_fix` and
//!   `impl_fix`, plus the matching builders `with_design_fix` /
//!   `with_impl_fix`.
//!
//! The acceptance criterion in the issue body is "fix スロットがセットされ
//! `decide_*` に渡せることを確認" — so this test owns two things:
//!
//! 1. a constructor-level pin that the new builders actually populate
//!    the fields they advertise (so future fix-state decide rows can
//!    rely on them), and
//! 2. a decide-side pin that a `WorldSnapshot` carrying populated
//!    `design_fix` / `impl_fix` slots is still consumed unchanged by
//!    today's `decide_design_running` / `decide_impl_running`. This is
//!    not a no-op assertion: it locks in the contract that landing the
//!    fix slots ahead of their reader does not perturb any existing
//!    row, which is the whole reason the read-side adapter wiring is
//!    deferred to the slice that introduces the fix-state decide
//!    functions.
//!
//! Cross-crate verification matters here because `ProcessSnapshot` and
//! `ProcessesSnapshot` are `#[non_exhaustive]`: the builder call shapes
//! are the only construction surface external code (including tests
//! under `tests/`) can exercise. The in-crate row tests in
//! `src/domain/decide.rs` already cover the same decide rows via
//! struct literals; this file is the boundary-side mirror.

use cupola::domain::issue::Issue;
use cupola::domain::process_run::{ParsedOutput, ProcessRunState};
use cupola::domain::snapshot::{IssueSnapshot, ProcessSnapshot, ProcessesSnapshot, WorldSnapshot};
use cupola::domain::state::State;

const MAX_RETRIES: u32 = 3;
const BASE_BRANCH: &str = "main";
const FEATURE_NAME: &str = "issue-116";
const STRIP_CLOSE_KEYWORDS: bool = true;

fn open_idle_issue() -> IssueSnapshot {
    IssueSnapshot::Open {
        has_ready_label: true,
        ready_label_trusted: true,
        weight: None,
    }
}

fn design_running_issue(state: State) -> Issue {
    Issue::new(state, None, 0, FEATURE_NAME)
}

/// Constructor-level pin: the new `ProcessSnapshot` builders set the
/// fields they advertise, and unrelated fields stay at their defaults.
/// Pinning the defaults guards against a future widening that quietly
/// flips one of them — `delivered_thread_ids` in particular feeds the
/// pending-reply set, so a stray non-empty default would mask delivered
/// IDs in fix-state decide.
#[test]
fn process_snapshot_builders_populate_only_their_fields() {
    let snap = ProcessSnapshot::new(
        42,
        ProcessRunState::Succeeded,
        false,
        false,
        Some(ParsedOutput::PrDraft {
            pr_title: "ignored".into(),
            pr_body: "ignored".into(),
        }),
        0,
    )
    .with_index(7)
    .with_session_id("session-abc")
    .with_delivered_thread_ids(vec!["thread-1".into(), "thread-2".into()]);

    assert_eq!(snap.index, Some(7));
    assert_eq!(snap.session_id.as_deref(), Some("session-abc"));
    assert_eq!(snap.delivered_thread_ids, vec!["thread-1", "thread-2"]);
    // The new builders do not perturb the pre-existing fields the
    // existing row tests rely on.
    assert_eq!(snap.run_id, 42);
    assert_eq!(snap.state, ProcessRunState::Succeeded);
    assert!(!snap.is_stale);
    assert!(!snap.acted_on_output);
    assert_eq!(snap.consecutive_failures, 0);

    let bare = ProcessSnapshot::new(1, ProcessRunState::Running, false, false, None, 0);
    assert_eq!(bare.index, None);
    assert_eq!(bare.session_id, None);
    assert!(bare.delivered_thread_ids.is_empty());
}

/// Constructor-level pin for `ProcessesSnapshot::with_design_fix` /
/// `with_impl_fix`. The two fix builders must be composable with the
/// pre-existing `with_design` / `with_impl` so a single envelope can
/// carry both the latest run and its in-flight fix run, which is the
/// shape the spec's pending-reply path consumes.
#[test]
fn processes_snapshot_with_fix_slots_compose_with_existing_builders() {
    let design = ProcessSnapshot::new(100, ProcessRunState::Succeeded, false, true, None, 0);
    let design_fix = ProcessSnapshot::new(101, ProcessRunState::Running, false, false, None, 0)
        .with_index(1)
        .with_session_id("design-fix-session")
        .with_delivered_thread_ids(vec!["thr-design-1".into()]);
    let impl_run = ProcessSnapshot::new(200, ProcessRunState::Succeeded, false, true, None, 0);
    let impl_fix = ProcessSnapshot::new(201, ProcessRunState::Running, false, false, None, 0)
        .with_index(2)
        .with_session_id("impl-fix-session")
        .with_delivered_thread_ids(vec!["thr-impl-1".into(), "thr-impl-2".into()]);

    let processes = ProcessesSnapshot::with_design(design.clone())
        .with_design_fix(design_fix.clone())
        .with_impl_fix(impl_fix.clone());

    assert_eq!(processes.design.as_ref(), Some(&design));
    assert_eq!(processes.design_fix.as_ref(), Some(&design_fix));
    assert!(processes.impl_.is_none());
    assert_eq!(processes.impl_fix.as_ref(), Some(&impl_fix));

    let processes_impl = ProcessesSnapshot::with_impl(impl_run.clone()).with_impl_fix(impl_fix);
    assert!(processes_impl.design.is_none());
    assert!(processes_impl.design_fix.is_none());
    assert_eq!(processes_impl.impl_.as_ref(), Some(&impl_run));
    assert!(processes_impl.impl_fix.is_some());
}

/// Decide-side pin for the design path: a `WorldSnapshot` carrying a
/// populated `design_fix` slot is consumed unchanged by
/// `decide_design_running`. The current row table does not read
/// `design_fix`, so the decision must be byte-identical to the same
/// snapshot with `design_fix = None`. Without this pin a future change
/// that starts reading `design_fix` from `decide_design_running`
/// (instead of from a new `decide_design_fixing` row) could silently
/// perturb the pre-fix-state slices that already shipped.
#[test]
fn world_snapshot_with_design_fix_slot_passes_through_decide_design_running() {
    use cupola::domain::decide::decide_design_running;

    let prev = design_running_issue(State::DesignRunning);
    let design = ProcessSnapshot::new(
        4242,
        ProcessRunState::Succeeded,
        false,
        false,
        Some(ParsedOutput::PrDraft {
            pr_title: "Design: #116".into(),
            pr_body: "closes #116".into(),
        }),
        0,
    );
    let design_fix = ProcessSnapshot::new(4343, ProcessRunState::Running, false, false, None, 0)
        .with_index(1)
        .with_session_id("ignored-by-design-running")
        .with_delivered_thread_ids(vec!["thread-x".into()]);

    let processes_with_fix =
        ProcessesSnapshot::with_design(design.clone()).with_design_fix(design_fix);
    let processes_without_fix = ProcessesSnapshot::with_design(design);

    let snap_with_fix = WorldSnapshot::new(open_idle_issue(), None, None, processes_with_fix);
    let snap_without_fix = WorldSnapshot::new(open_idle_issue(), None, None, processes_without_fix);

    let decision_with_fix = decide_design_running(
        &prev,
        &snap_with_fix,
        MAX_RETRIES,
        BASE_BRANCH,
        STRIP_CLOSE_KEYWORDS,
    );
    let decision_without_fix = decide_design_running(
        &prev,
        &snap_without_fix,
        MAX_RETRIES,
        BASE_BRANCH,
        STRIP_CLOSE_KEYWORDS,
    );

    assert_eq!(
        decision_with_fix, decision_without_fix,
        "design_fix slot must be inert for decide_design_running until a future fix-state decide row reads it",
    );
}

/// Decide-side pin for the impl path. Mirrors
/// `world_snapshot_with_design_fix_slot_passes_through_decide_design_running`
/// for `decide_impl_running`: the slot is reachable, the decision is
/// unchanged.
#[test]
fn world_snapshot_with_impl_fix_slot_passes_through_decide_impl_running() {
    use cupola::domain::decide::decide_impl_running;

    let prev = design_running_issue(State::ImplementationRunning);
    let impl_run = ProcessSnapshot::new(5151, ProcessRunState::Running, false, false, None, 0);
    let impl_fix = ProcessSnapshot::new(5252, ProcessRunState::Running, false, false, None, 0)
        .with_index(2)
        .with_session_id("ignored-by-impl-running")
        .with_delivered_thread_ids(vec!["thread-y".into(), "thread-z".into()]);

    let processes_with_fix = ProcessesSnapshot::with_impl(impl_run.clone()).with_impl_fix(impl_fix);
    let processes_without_fix = ProcessesSnapshot::with_impl(impl_run);

    let snap_with_fix = WorldSnapshot::new(open_idle_issue(), None, None, processes_with_fix);
    let snap_without_fix = WorldSnapshot::new(open_idle_issue(), None, None, processes_without_fix);

    let decision_with_fix = decide_impl_running(&prev, &snap_with_fix, MAX_RETRIES, BASE_BRANCH);
    let decision_without_fix =
        decide_impl_running(&prev, &snap_without_fix, MAX_RETRIES, BASE_BRANCH);

    assert_eq!(
        decision_with_fix, decision_without_fix,
        "impl_fix slot must be inert for decide_impl_running until a future fix-state decide row reads it",
    );
}
