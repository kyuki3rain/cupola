//! Integration test for T3.6 `RejectUntrustedReadyIssue`.
//!
//! Primary verification per `docs/tasks.md` (T3.6) and the issue body:
//! `Integration` with mock tracker and one `Idle` issue. The full
//! Collect → Decide → Execute chain is exercised so the test pins the
//! end-to-end "emit and execute" contract — not just the decide-side
//! emission or the adapter-side label removal in isolation.
//!
//! Layout:
//!
//! - `MockTracker` records every `remove_label` call so the test asserts
//!   *what* was sent, not just that something was. It also services the
//!   trust check Collect issues for open `Idle` rows with `agent:ready`.
//! - The primary test seeds one untrusted-ready Idle issue, runs the chain,
//!   and asserts the label removal happened with `agent:ready`.
//! - Two boundary tests pin the negative paths (trusted ready, no ready
//!   label) so a future regression that drops the trust gate or fires the
//!   action unconditionally would surface as a test failure rather than a
//!   silent label deletion against a real tracker.
//!
//! Mirrors the `MockTracker` shape used in `tests/collect.rs` so future
//! slices that compose Collect with Execute can copy the same scaffolding.

mod common;

use std::collections::HashMap;
use std::sync::Mutex;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use common::TestResult;
use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::port::tracker::Tracker;
use cupola::application::{collect, discover, execute};
use cupola::domain::decide::decide_idle;
use cupola::domain::decision::TrackerAction;
use cupola::domain::issue::Issue;
use cupola::domain::snapshot::IssueSnapshot;
use cupola::domain::state::State;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome,
};
use std::path::Path;
use tempfile::TempDir;

/// Stub `GitWorktree` for tests below. Row 5 of `decide_idle` is the
/// trusted-ready *uninitialized* row that emits
/// `LocalAction::InitializeWorkspace`; this test suite stays clear of
/// it by exercising rows that cannot reach Execute's worktree path:
/// the untrusted-ready test hits row 3 (security short-circuit,
/// `local_actions` is empty), the row-2 test hits row 2 (no
/// `agent:ready`, no actions), and the trusted-ready test seeds an
/// *already-initialized* issue (`worktree_path = Some(_)`) so Decide
/// skips row 5 and falls through to the smart-route rows, none of
/// which emit a local action either.
///
/// Any worktree call from these tests therefore signals a Decide
/// regression that started leaking init actions onto these rows.
/// Panicking surfaces the regression at the failing test site rather
/// than as a downstream side effect.
struct StubWorktree;

impl GitWorktree for StubWorktree {
    fn fetch(&self) -> Result<()> {
        panic!("StubWorktree::fetch must not be reached from this test");
    }

    fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("StubWorktree::merge must not be reached from this test");
    }

    fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
        panic!("StubWorktree::create_worktree must not be reached from this test");
    }

    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("StubWorktree::create_branch must not be reached from this test");
    }

    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("StubWorktree::checkout_branch must not be reached from this test");
    }

    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
        panic!("StubWorktree::commit_all_if_dirty must not be reached from this test");
    }

    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("StubWorktree::push must not be reached from this test");
    }

    fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
        panic!("StubWorktree::cleanup_worktree must not be reached from this test");
    }

    fn delete_local_branch(&self, _branch: &str) -> Result<()> {
        panic!("StubWorktree::delete_local_branch must not be reached from this test");
    }

    fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
        panic!("StubWorktree::delete_remote_branch must not be reached from this test");
    }
}

const MAX_RETRIES: u32 = 3;

/// Mock [`Tracker`] for the T3.6 emit-and-execute integration test.
///
/// Holds canned trust outcomes per issue number (used by Collect) and
/// records every `remove_label` invocation (used by Execute). Only those
/// two methods are exercised; `list_open_issues` panics so any accidental
/// future call surfaces loudly rather than silently widening the test's
/// trust surface.
struct MockTracker {
    trust_outcomes: HashMap<u64, TrustOutcome>,
    label_removals: Mutex<Vec<(u64, String)>>,
}

impl MockTracker {
    fn new() -> Self {
        Self {
            trust_outcomes: HashMap::new(),
            label_removals: Mutex::new(Vec::new()),
        }
    }

    fn with_trust_outcome(mut self, issue_number: u64, outcome: TrustOutcome) -> Self {
        self.trust_outcomes.insert(issue_number, outcome);
        self
    }

    fn label_removals(&self) -> Vec<(u64, String)> {
        self.label_removals
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

#[async_trait]
impl Tracker for MockTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        // The T3.6 test threads the open-set in directly the same way
        // `tests/collect.rs` does; reaching this method would mean the
        // Collect path drifted, so panic loudly.
        panic!("MockTracker::list_open_issues must not be called from T3.6 tests");
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        match self.trust_outcomes.get(&ctx.issue_number) {
            Some(outcome) => Ok(*outcome),
            None => Err(anyhow!(
                "T3.6 MockTracker has no canned trust outcome for issue #{}: \
                 each test must enumerate which issues will be trust-checked",
                ctx.issue_number,
            )),
        }
    }

    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        if let Ok(mut guard) = self.label_removals.lock() {
            guard.push((issue_number, label.to_string()));
        }
        Ok(())
    }

    async fn create_or_find_pr(&self, req: CreatePrRequest) -> Result<u64> {
        // T3.6 only exercises the `RejectUntrustedReadyIssue` write path;
        // post-processing must not run for an untrusted-ready row, so a
        // panic here surfaces a future regression rather than a silently
        // created PR.
        panic!(
            "T3.6 MockTracker received an unexpected create_or_find_pr call \
             (head {:?})",
            req.head,
        );
    }
}

fn ready_record(issue_number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number,
        title: format!("issue {issue_number}"),
        body: String::new(),
        labels: vec![READY_LABEL.into()],
        weight: None,
        has_ready_label: true,
    }
}

fn unready_record(issue_number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number,
        title: format!("issue {issue_number}"),
        body: String::new(),
        labels: vec!["kind:bug".into()],
        weight: None,
        has_ready_label: false,
    }
}

fn idle_issue() -> Issue {
    // Discover writes Idle rows with no worktree path and zero failure
    // counts; the integration test mirrors that initial shape so every
    // case here exercises the same row 3 / row 5 boundary in `decide_idle`.
    Issue::new(State::Idle, None, 0, "issue-7")
}

/// Same row shape as [`idle_issue`] but already initialised
/// (`worktree_path = Some(_)`). Used by the trusted-ready boundary
/// test to skip `decide_idle` row 5's
/// `LocalAction::InitializeWorkspace` emission so the test stays
/// focused on the `tracker_actions` contract — without this, the
/// stubbed `GitWorktree` adapter would be reached during Execute and
/// panic.
fn initialized_idle_issue() -> Issue {
    Issue::new(
        State::Idle,
        Some("/tmp/cupola/test-worktree".into()),
        0,
        "issue-7",
    )
}

/// Primary T3.6 verification: one untrusted-ready `Idle` issue must drive
/// Collect → Decide → Execute through to a real `remove_label` call against
/// the tracker port.
#[tokio::test]
async fn untrusted_ready_idle_issue_emits_and_executes_label_removal() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    let inserted = discover::insert_new_ready_issues(&repo, &[ready_record(7)])?;
    assert_eq!(inserted, 1, "test setup must seed exactly one Idle row");

    let open_set = vec![ready_record(7)];
    let tracker = MockTracker::new().with_trust_outcome(7, TrustOutcome::Untrusted);

    // 1. Collect builds the per-issue snapshot. The trust outcome from the
    //    mock flows into `ready_label_trusted = false`.
    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &process_run_repo,
        &open_set,
        collect::TrustFilter {
            trusted_associations: &[],
            trusted_reviewers: &[],
        },
        3,
    )
    .await?
    .snapshots;
    assert_eq!(snapshots.len(), 1, "exactly one snapshot must be produced");
    let (prev, world) = snapshots
        .first()
        .ok_or("snapshot vector unexpectedly empty")?;
    assert_eq!(prev.tracker_issue_number, 7);
    match &world.issue {
        IssueSnapshot::Open {
            has_ready_label,
            ready_label_trusted,
            ..
        } => {
            assert!(*has_ready_label, "open set carries agent:ready");
            assert!(!*ready_label_trusted, "Untrusted verdict must propagate");
        }
        other => panic!("expected Open snapshot, got {other:?}"),
    }

    // 2. Decide for the untrusted-ready Idle row: stay in Idle and emit
    //    the rejection action. This is the half T3.6 newly owns on the
    //    `decide_idle` side.
    let decision = decide_idle(&idle_issue(), world, MAX_RETRIES);
    assert_eq!(
        decision.next_state,
        State::Idle,
        "untrusted-ready row must stay in Idle (security short-circuit)",
    );
    assert_eq!(
        decision.tracker_actions,
        vec![TrackerAction::RejectUntrustedReadyIssue],
        "decide_idle must emit RejectUntrustedReadyIssue for the untrusted-ready row",
    );
    assert!(decision.local_actions.is_empty());
    assert!(decision.spawn.is_none());
    assert!(decision.post_processing.is_empty());
    assert!(decision.git_actions.is_empty());

    // 3. Execute carries out the tracker-action half. The chain itself is
    //    fail-fast for spawn/post_processing but best-effort for
    //    tracker_actions, so the call returns Ok even when individual
    //    actions log a warning. The mock returns Ok, so we additionally
    //    assert *what* was removed.
    execute::execute_decision(
        &StubWorktree,
        &repo,
        &tracker,
        Path::new("/repo"),
        "main",
        prev,
        &decision,
    )
    .await?;

    let removals = tracker.label_removals();
    assert_eq!(
        removals,
        vec![(7, READY_LABEL.to_string())],
        "Execute must remove the agent:ready label exactly once for this issue",
    );

    Ok(())
}

/// Boundary: a trusted-ready `Idle` issue must NOT emit
/// `RejectUntrustedReadyIssue`, so Execute must not call `remove_label`.
/// Without this guard a future regression that emitted the action
/// unconditionally would silently strip valid labels from real issues.
///
/// The seeded issue is *already initialized* (`worktree_path = Some`)
/// so `decide_idle` skips row 5's `LocalAction::InitializeWorkspace`
/// emission and falls through to the smart-route rows; with no PRs in
/// the snapshot the row routes to `Decision::stay(DesignRunning)`,
/// which carries neither tracker nor local actions. Keeping the seed
/// initialized here is what lets the `StubWorktree` stay panicking —
/// the assertion under test is "no `remove_label` for trusted rows",
/// not "execute the init flow", so the worktree adapter must remain
/// out of bounds.
#[tokio::test]
async fn trusted_ready_idle_issue_does_not_remove_label() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&repo, &[ready_record(42)])?;

    let open_set = vec![ready_record(42)];
    let tracker = MockTracker::new().with_trust_outcome(42, TrustOutcome::Trusted);

    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &process_run_repo,
        &open_set,
        collect::TrustFilter {
            trusted_associations: &[],
            trusted_reviewers: &[],
        },
        3,
    )
    .await?
    .snapshots;
    let (prev, world) = snapshots
        .first()
        .ok_or("snapshot vector unexpectedly empty")?;

    let decision = decide_idle(&initialized_idle_issue(), world, MAX_RETRIES);
    assert!(
        decision.tracker_actions.is_empty(),
        "trusted-ready row must not emit RejectUntrustedReadyIssue",
    );
    assert!(
        decision.local_actions.is_empty(),
        "initialized trusted-ready row must skip `InitializeWorkspace` so this \
         test stays focused on the tracker-action contract",
    );

    execute::execute_decision(
        &StubWorktree,
        &repo,
        &tracker,
        Path::new("/repo"),
        "main",
        prev,
        &decision,
    )
    .await?;

    assert!(
        tracker.label_removals().is_empty(),
        "trusted-ready row must not drive any remove_label call",
    );

    Ok(())
}

/// Boundary: an open `Idle` issue without `agent:ready` (row 2) must NOT
/// emit `RejectUntrustedReadyIssue`. The trust check is also skipped per
/// `world-snapshot.md`, so the mock tracker's trust outcome map stays
/// empty; an attempt to look up an unknown issue would return `Err` and
/// surface as a test failure.
#[tokio::test]
async fn open_idle_without_ready_label_does_not_remove_label() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    // Discover only persists rows that carry agent:ready, so the Idle row
    // must come from a tracker view that *did* have the label at first
    // sight. The cycle under test is the next one, where the open-set no
    // longer carries the label.
    discover::insert_new_ready_issues(&repo, &[ready_record(100)])?;

    let open_set = vec![unready_record(100)];
    let tracker = MockTracker::new();

    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &process_run_repo,
        &open_set,
        collect::TrustFilter {
            trusted_associations: &[],
            trusted_reviewers: &[],
        },
        3,
    )
    .await?
    .snapshots;
    let (prev, world) = snapshots
        .first()
        .ok_or("snapshot vector unexpectedly empty")?;

    let decision = decide_idle(&idle_issue(), world, MAX_RETRIES);
    assert!(
        decision.tracker_actions.is_empty(),
        "row 2 (no ready label) must not emit RejectUntrustedReadyIssue",
    );

    execute::execute_decision(
        &StubWorktree,
        &repo,
        &tracker,
        Path::new("/repo"),
        "main",
        prev,
        &decision,
    )
    .await?;

    assert!(
        tracker.label_removals().is_empty(),
        "row 2 must not drive any remove_label call",
    );

    Ok(())
}
