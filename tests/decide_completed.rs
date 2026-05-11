//! Coverage of `decide_completed`'s persistent action emission /
//! non-emission per `docs/architecture/state-machine.md`'s Completed
//! row. The function is snapshot-blind for `next_state` (always
//! `Completed`); the spec's per-cycle work is driven by two cfg / row
//! predicates:
//!
//! - `git_actions += [CleanupWorktree { worktree_path }]` when
//!   `prev.worktree_path.is_some()`.
//! - `tracker_actions += [CloseIssue]` when
//!   `cfg.close_issue_on_completed && snap.issue is Open`.
//!
//! Each test below pins one of the four cells in the
//! (worktree_path, close_issue_on_completed × issue_state) matrix so a
//! regression that flipped a predicate fails loudly here, rather than
//! letting the cycle integration test catch the regression by accident.

use cupola::domain::decide::{DecideConfig, decide_completed};
use cupola::domain::decision::{GitAction, TrackerAction};
use cupola::domain::issue::Issue;
use cupola::domain::snapshot::{IssueSnapshot, ProcessesSnapshot, WorldSnapshot};
use cupola::domain::state::State;

const FEATURE_NAME: &str = "issue-77";

fn cfg(close_issue_on_completed: bool) -> DecideConfig {
    DecideConfig {
        max_retries: 3,
        max_ci_fix_cycles: 3,
        close_issue_on_completed,
        base_branch: "main".to_string(),
        strip_close_keywords_from_design_pr: true,
    }
}

fn completed_issue(worktree_path: Option<&str>) -> Issue {
    Issue::new(
        State::Completed,
        worktree_path.map(str::to_owned),
        0,
        FEATURE_NAME,
    )
    .with_tracker_issue_number(77)
}

fn open_snap() -> WorldSnapshot {
    WorldSnapshot::new(
        IssueSnapshot::Open {
            has_ready_label: false,
            ready_label_trusted: false,
            weight: None,
        },
        None,
        None,
        ProcessesSnapshot::default(),
    )
}

fn closed_snap() -> WorldSnapshot {
    WorldSnapshot::new(
        IssueSnapshot::Closed,
        None,
        None,
        ProcessesSnapshot::default(),
    )
}

/// `Completed` is terminal — `next_state` must always be `Completed`
/// regardless of snapshot or cfg. The spec defines no state-changing
/// rows for this state.
#[test]
fn completed_next_state_is_always_completed() {
    let prev = completed_issue(None);

    let with_open = decide_completed(&prev, &open_snap(), &cfg(true));
    let with_closed = decide_completed(&prev, &closed_snap(), &cfg(true));
    let with_disabled = decide_completed(&prev, &open_snap(), &cfg(false));

    assert_eq!(with_open.next_state, State::Completed);
    assert_eq!(with_closed.next_state, State::Completed);
    assert_eq!(with_disabled.next_state, State::Completed);
}

/// Cell 1: `worktree_path = Some(...)` and
/// `close_issue_on_completed = true` and tracker issue is open →
/// emit BOTH `CleanupWorktree { worktree_path }` and `CloseIssue`.
/// This is the typical first-cycle-after-merge shape.
#[test]
fn completed_emits_cleanup_and_close_when_both_predicates_match() {
    let prev = completed_issue(Some("/tmp/wt-77"));

    let decision = decide_completed(&prev, &open_snap(), &cfg(true));

    assert_eq!(decision.tracker_actions, vec![TrackerAction::CloseIssue]);
    assert_eq!(
        decision.git_actions,
        vec![GitAction::CleanupWorktree {
            worktree_path: "/tmp/wt-77".to_string(),
        }],
    );
}

/// Cell 2: `worktree_path = Some(...)` but
/// `close_issue_on_completed = false` → emit `CleanupWorktree` only.
/// Pinning the disabled-config branch guards against a regression that
/// always emitted `CloseIssue`.
#[test]
fn completed_skips_close_issue_when_config_disabled() {
    let prev = completed_issue(Some("/tmp/wt-77"));

    let decision = decide_completed(&prev, &open_snap(), &cfg(false));

    assert!(decision.tracker_actions.is_empty());
    assert_eq!(
        decision.git_actions,
        vec![GitAction::CleanupWorktree {
            worktree_path: "/tmp/wt-77".to_string(),
        }],
    );
}

/// Cell 3: `worktree_path = Some(...)`, `close_issue_on_completed =
/// true`, but the tracker now reports the issue closed → emit
/// `CleanupWorktree` only. This is the steady-state shape after the
/// previous cycle's `CloseIssue` succeeded — the tracker is closed,
/// so re-emitting `CloseIssue` would be redundant work.
#[test]
fn completed_skips_close_issue_when_tracker_already_closed() {
    let prev = completed_issue(Some("/tmp/wt-77"));

    let decision = decide_completed(&prev, &closed_snap(), &cfg(true));

    assert!(decision.tracker_actions.is_empty());
    assert_eq!(
        decision.git_actions,
        vec![GitAction::CleanupWorktree {
            worktree_path: "/tmp/wt-77".to_string(),
        }],
    );
}

/// Cell 4: `worktree_path = None` (already cleared) and
/// `close_issue_on_completed = true` and tracker open → emit
/// `CloseIssue` only. This is the shape between worktree-cleared and
/// tracker-closed states: the persistent close action stays armed.
#[test]
fn completed_emits_close_only_when_worktree_already_cleared() {
    let prev = completed_issue(None);

    let decision = decide_completed(&prev, &open_snap(), &cfg(true));

    assert_eq!(decision.tracker_actions, vec![TrackerAction::CloseIssue]);
    assert!(decision.git_actions.is_empty());
}

/// Steady-state cell: `worktree_path = None` and the tracker reports
/// the issue closed → no actions. Both persistent re-fires have
/// landed; the row is observably done. A regression that re-emitted
/// either action here would cause the cycle to keep doing redundant
/// work forever.
#[test]
fn completed_emits_nothing_in_steady_state() {
    let prev = completed_issue(None);

    let decision = decide_completed(&prev, &closed_snap(), &cfg(true));

    assert!(decision.tracker_actions.is_empty());
    assert!(decision.git_actions.is_empty());
}

/// `local_actions` / `spawn` / `post_processing` must always stay
/// empty per `decision.md`'s per-`next_state` table for Completed.
/// Pinning the empty-action shape guards against a future regression
/// that accidentally emitted (e.g.) a fresh `Push` from this state.
#[test]
fn completed_emits_no_local_or_spawn_or_post_processing_actions() {
    let prev = completed_issue(Some("/tmp/wt-77"));

    let decision = decide_completed(&prev, &open_snap(), &cfg(true));

    assert!(decision.local_actions.is_empty());
    assert!(decision.spawn.is_none());
    assert!(decision.post_processing.is_empty());
}

/// `metadata_updates.ci_fix_count` stays unchanged across `Completed`
/// per the per-`next_state` table — `Completed` does not sit on the
/// `ci_fix_count` reset/+1 axis. Pinning `None` here keeps a future
/// regression from re-purposing `Completed` as a counter-clearing
/// gate.
#[test]
fn completed_does_not_touch_ci_fix_count_metadata() {
    let prev = completed_issue(Some("/tmp/wt-77"));

    let decision = decide_completed(&prev, &open_snap(), &cfg(true));

    assert_eq!(decision.metadata_updates.ci_fix_count, None);
}
