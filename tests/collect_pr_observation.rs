//! Integration test for the Collect-side PR observation half of issue #119.
//!
//! `tests/collect.rs` already pins the open-vs-closed `IssueSnapshot`
//! distinction and the ready-label trust check. This file pins the
//! complementary widening: `build_world_snapshots` must call
//! `Tracker::observe_pr` for every PR recorded against a persisted
//! issue, project the result into `WorldSnapshot.{design_pr, impl_pr}`,
//! and apply the `trusted_associations` / `trusted_reviewers` filter
//! when computing `has_review_comments`.
//!
//! Three scenarios are covered, each with its own seeded PR and
//! canned `observe_pr` outcome:
//!
//! 1. trusted comment → `has_review_comments = true`
//! 2. only untrusted comments → `has_review_comments = false`
//! 3. observe_pr `Err` for one issue → that issue is dropped from
//!    the snapshot list (the per-issue cycle-skip signal from
//!    `tracker.md`'s failure-semantics table)
//!
//! The mock tracker holds a per-pr-number outcome map so the
//! production code path (open-set lookup → `observe_pr` for each
//! recorded PR) is exercised without any in-test wiring shortcut.
//! `process_runs` rows are inserted directly via SQL because the
//! production write path (`mark_pr_created`) is owned by Execute and
//! is not under test here — what matters is the read shape Collect
//! consumes.

use std::collections::HashMap;
use std::sync::Mutex;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::collect;
use cupola::application::discover;
use cupola::application::port::tracker::Tracker;
use cupola::domain::snapshot::{CiStatus, PrSnapshot, PrState};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, ReviewComment, ReviewThread,
    TrustOutcome,
};
use rusqlite::{Connection, params};
use tempfile::TempDir;

type TestResult = Result<(), Box<dyn std::error::Error>>;

const ISSUE_NUMBER: u64 = 7;
const DESIGN_PR_NUMBER: u64 = 101;
const IMPL_PR_NUMBER: u64 = 102;

/// Open-issue record used both at Discover-seed time (where
/// `has_ready_label = true` is required for the insert to land) and
/// later as the cycle's open-set view. The trust check is gated to
/// open Idle rows with `agent:ready`, but every PR-observation test
/// here promotes the row past `Idle` (or seeds with no labels in the
/// open-set) so that gate stays inert — the focus is the PR
/// observation half, not the trust check.
fn ready_record(number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: String::new(),
        labels: vec!["agent:ready".into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

/// Open-set view used in cycles where the issue should NOT trip the
/// trust check (agent:ready label has been removed upstream after
/// Discover). All PR-observation tests use this for the open-set so
/// `check_label_actor` is never reached.
fn unready_open_record(number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: String::new(),
        labels: Vec::new(),
        weight: Some(TaskWeight::Medium),
        has_ready_label: false,
    }
}

/// Seed one design `process_runs` row carrying `pr_number`. Mirrors
/// the schema columns inserted by `mark_pr_created` plus the
/// admission-time defaults `insert_running` writes; the production
/// write path is not under test here, only the read shape Collect
/// consumes.
fn insert_process_run_with_pr(
    db_path: &std::path::Path,
    issue_id: i64,
    kind: &str,
    pr_number: u64,
) -> Result<()> {
    let conn = Connection::open(db_path)?;
    let pr_i64 = i64::try_from(pr_number).map_err(|_| anyhow!("pr_number does not fit in i64"))?;
    conn.execute(
        "INSERT INTO process_runs (\
            issue_id, kind, idx, run_generation, state, is_stale, \
            pr_number, causes, acted_on_output, delivered_thread_ids, started_at) \
         VALUES (?1, ?2, 0, 0, 'Succeeded', 0, ?3, '[]', 1, '[]', '2025-01-01T00:00:00Z')",
        params![issue_id, kind, pr_i64],
    )?;
    Ok(())
}

/// Outcome the mock tracker returns for a given PR number. `Err`
/// surfaces the per-issue cycle-skip signal Collect is required to
/// honour.
enum MockObserveOutcome {
    Found(PrObservation),
    NotFound,
    Err(String),
}

/// Mock tracker exposing per-pr canned `observe_pr` responses. Every
/// call is recorded so tests can also assert that Collect issued the
/// expected `(pr_number)` calls and no others.
struct MockTracker {
    observe_outcomes: HashMap<u64, MockObserveOutcome>,
    observe_calls: Mutex<Vec<u64>>,
}

impl MockTracker {
    fn new() -> Self {
        Self {
            observe_outcomes: HashMap::new(),
            observe_calls: Mutex::new(Vec::new()),
        }
    }

    fn with_observation(mut self, pr: u64, observation: PrObservation) -> Self {
        self.observe_outcomes
            .insert(pr, MockObserveOutcome::Found(observation));
        self
    }

    fn with_not_found(mut self, pr: u64) -> Self {
        self.observe_outcomes
            .insert(pr, MockObserveOutcome::NotFound);
        self
    }

    fn with_error(mut self, pr: u64, msg: impl Into<String>) -> Self {
        self.observe_outcomes
            .insert(pr, MockObserveOutcome::Err(msg.into()));
        self
    }

    fn observe_calls(&self) -> Vec<u64> {
        self.observe_calls
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

#[async_trait]
impl Tracker for MockTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        panic!("MockTracker::list_open_issues must not be called from collect tests");
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        panic!(
            "MockTracker::check_label_actor unexpectedly called for issue #{}; \
             this test seeds rows that should never trip the trust check",
            ctx.issue_number,
        );
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("MockTracker::create_or_find_pr must not be called from collect tests");
    }

    async fn observe_pr(&self, pr_number: u64) -> Result<Option<PrObservation>> {
        if let Ok(mut g) = self.observe_calls.lock() {
            g.push(pr_number);
        }
        match self.observe_outcomes.get(&pr_number) {
            Some(MockObserveOutcome::Found(obs)) => Ok(Some(obs.clone())),
            Some(MockObserveOutcome::NotFound) => Ok(None),
            Some(MockObserveOutcome::Err(msg)) => Err(anyhow!(msg.clone())),
            None => panic!(
                "MockTracker has no canned observe_pr outcome for pr #{pr_number}: \
                 every test must enumerate the PRs Collect should observe so a \
                 stray call surfaces as a test failure",
            ),
        }
    }

    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        panic!(
            "MockTracker::remove_label unexpectedly called for issue #{issue_number} \
             label {label:?}",
        );
    }
}

/// Build a `PrObservation` carrying one unresolved review thread with
/// one comment. The thread / comment shape is the dimension under
/// test; everything else (state, mergeable, head_sha, ci_status) is
/// pinned as the open-cleanly default unless the caller overrides.
fn observation_with_one_comment(
    state: PrState,
    author: &str,
    association: &str,
    is_resolved: bool,
) -> Result<PrObservation> {
    let comment = ReviewComment {
        id: "PRRC_1".into(),
        author: author.into(),
        association: association.into(),
        body: "please address".into(),
        created_at: chrono::DateTime::<chrono::Utc>::from_timestamp(1768523400, 0)
            .ok_or_else(|| anyhow!("fixed fixture timestamp must be valid"))?,
    };
    let thread = ReviewThread::new("PRRT_1")
        .with_resolved(is_resolved)
        .with_comments(vec![comment]);
    Ok(PrObservation::new(
        state,
        true,
        "abc123",
        vec![thread],
        CiStatus::Ok,
    ))
}

#[tokio::test]
async fn collect_marks_has_review_comments_when_trusted_comment_exists() -> TestResult {
    // Primary verification of the trust-filter rule: a comment from a
    // trusted author-association lights up `has_review_comments=true`.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&repo, &[ready_record(ISSUE_NUMBER)])?;
    // Look up the row's surrogate id so we can attach a process_runs
    // PR reference to it. Discover-only seeding never inserts
    // process_runs, so the test does that directly.
    let conn = Connection::open(&db_path)?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(ISSUE_NUMBER)?],
        |r| r.get(0),
    )?;
    drop(conn);
    insert_process_run_with_pr(&db_path, issue_id, "Design", DESIGN_PR_NUMBER)?;
    insert_process_run_with_pr(&db_path, issue_id, "Impl", IMPL_PR_NUMBER)?;

    // open_set drops `agent:ready` so the trust check is skipped —
    // this test focuses on the PR observation half.
    let open_set = vec![unready_open_record(ISSUE_NUMBER)];

    let trusted_assoc = observation_with_one_comment(PrState::Open, "alice", "MEMBER", false)?;
    let untrusted_assoc = observation_with_one_comment(PrState::Open, "bob", "NONE", false)?;

    let tracker = MockTracker::new()
        .with_observation(DESIGN_PR_NUMBER, trusted_assoc)
        .with_observation(IMPL_PR_NUMBER, untrusted_assoc);

    // `MEMBER` is in `trusted_associations` (case-insensitive); only
    // a comment from a member should mark `has_review_comments`.
    let trusted_associations = vec!["owner".into(), "member".into()];
    let trusted_reviewers: Vec<String> = Vec::new();
    let trust = collect::TrustFilter {
        trusted_associations: &trusted_associations,
        trusted_reviewers: &trusted_reviewers,
    };

    let snapshots =
        collect::build_world_snapshots(&repo, &tracker, &process_run_repo, &open_set, trust, 3)
            .await?
            .snapshots;
    assert_eq!(
        snapshots.len(),
        1,
        "exactly one issue must remain in snapshots"
    );
    let (_, world) = &snapshots[0];

    let design = world
        .design_pr
        .as_ref()
        .ok_or("design PR snapshot must be populated")?;
    assert_eq!(design.state, PrState::Open);
    assert!(
        design.has_review_comments,
        "trusted-association comment must light up has_review_comments=true",
    );
    assert_eq!(design.ci_status, CiStatus::Ok);
    assert!(
        !design.has_conflict,
        "MERGEABLE observation maps to no conflict"
    );

    let impl_ = world
        .impl_pr
        .as_ref()
        .ok_or("impl PR snapshot must be populated")?;
    assert!(
        !impl_.has_review_comments,
        "untrusted-association comment must NOT light up has_review_comments",
    );

    let mut calls = tracker.observe_calls();
    calls.sort_unstable();
    assert_eq!(
        calls,
        vec![DESIGN_PR_NUMBER, IMPL_PR_NUMBER],
        "Collect must call observe_pr exactly once per recorded PR",
    );
    Ok(())
}

#[tokio::test]
async fn collect_drops_resolved_threads_from_has_review_comments() -> TestResult {
    // A resolved thread cannot drive a fix run, so its comments must
    // not light up `has_review_comments` even when otherwise trusted.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&repo, &[ready_record(ISSUE_NUMBER)])?;
    let conn = Connection::open(&db_path)?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(ISSUE_NUMBER)?],
        |r| r.get(0),
    )?;
    drop(conn);
    insert_process_run_with_pr(&db_path, issue_id, "Design", DESIGN_PR_NUMBER)?;

    let resolved_trusted = observation_with_one_comment(PrState::Open, "alice", "MEMBER", true)?;
    let tracker = MockTracker::new().with_observation(DESIGN_PR_NUMBER, resolved_trusted);

    let trusted_associations = vec!["MEMBER".into()];
    let trusted_reviewers: Vec<String> = Vec::new();
    let trust = collect::TrustFilter {
        trusted_associations: &trusted_associations,
        trusted_reviewers: &trusted_reviewers,
    };

    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &process_run_repo,
        &[unready_open_record(ISSUE_NUMBER)],
        trust,
        3,
    )
    .await?
    .snapshots;
    let (_, world) = &snapshots[0];
    let design = world
        .design_pr
        .as_ref()
        .ok_or("design PR snapshot must be populated")?;
    assert!(
        !design.has_review_comments,
        "resolved thread must be dropped from the trust-filter scan",
    );
    Ok(())
}

#[tokio::test]
async fn collect_marks_has_review_comments_via_trusted_reviewer_login() -> TestResult {
    // The trust filter has two halves (`trusted_associations` OR
    // `trusted_reviewers`); the first test pinned the role half.
    // This one pins the per-author-login half so a regression that
    // dropped one of the two checks fails here rather than silently
    // letting the other half compensate.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&repo, &[ready_record(ISSUE_NUMBER)])?;
    let conn = Connection::open(&db_path)?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(ISSUE_NUMBER)?],
        |r| r.get(0),
    )?;
    drop(conn);
    insert_process_run_with_pr(&db_path, issue_id, "Design", DESIGN_PR_NUMBER)?;

    // The author has `NONE` association — so the role half cannot
    // mark this comment trusted. Only the explicit reviewer-login
    // allow-list can.
    let bot_observation =
        observation_with_one_comment(PrState::Open, "copilot-bot", "NONE", false)?;
    let tracker = MockTracker::new().with_observation(DESIGN_PR_NUMBER, bot_observation);

    let trusted_associations: Vec<String> = vec![]; // intentionally empty
    let trusted_reviewers = vec!["copilot-bot".into()];
    let trust = collect::TrustFilter {
        trusted_associations: &trusted_associations,
        trusted_reviewers: &trusted_reviewers,
    };

    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &process_run_repo,
        &[unready_open_record(ISSUE_NUMBER)],
        trust,
        3,
    )
    .await?
    .snapshots;
    let (_, world) = &snapshots[0];
    let design = world
        .design_pr
        .as_ref()
        .ok_or("design PR snapshot must be populated")?;
    assert!(
        design.has_review_comments,
        "trusted reviewer login must mark has_review_comments=true even with NONE association",
    );
    Ok(())
}

#[tokio::test]
async fn collect_skips_issue_when_observe_pr_errors() -> TestResult {
    // Per `docs/architecture/tracker.md`'s failure-semantics table,
    // an `Err` from `observe_pr` is a per-issue cycle-skip — the row
    // is dropped from the world snapshots so `decide` never acts on
    // a partial PR observation.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&repo, &[ready_record(ISSUE_NUMBER), ready_record(8)])?;
    let conn = Connection::open(&db_path)?;
    let issue_id_one: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(ISSUE_NUMBER)?],
        |r| r.get(0),
    )?;
    let issue_id_two: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![8i64],
        |r| r.get(0),
    )?;
    drop(conn);
    insert_process_run_with_pr(&db_path, issue_id_one, "Design", DESIGN_PR_NUMBER)?;
    insert_process_run_with_pr(&db_path, issue_id_two, "Design", 999)?;

    let healthy = observation_with_one_comment(PrState::Open, "alice", "MEMBER", false)?;
    let tracker = MockTracker::new()
        .with_error(DESIGN_PR_NUMBER, "simulated 5xx during observe_pr")
        .with_observation(999, healthy);

    let trusted_associations = vec!["MEMBER".into()];
    let trusted_reviewers: Vec<String> = vec![];
    let trust = collect::TrustFilter {
        trusted_associations: &trusted_associations,
        trusted_reviewers: &trusted_reviewers,
    };

    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &process_run_repo,
        &[unready_open_record(ISSUE_NUMBER), unready_open_record(8)],
        trust,
        3,
    )
    .await?
    .snapshots;

    let numbers: Vec<u64> = snapshots
        .iter()
        .map(|(prev, _)| prev.tracker_issue_number)
        .collect();
    assert_eq!(
        numbers,
        vec![8],
        "issue whose observe_pr returned Err must be dropped; sibling stays",
    );
    Ok(())
}

#[tokio::test]
async fn collect_emits_none_when_pr_observation_returns_not_found() -> TestResult {
    // `Ok(None)` from `observe_pr` (PR no longer exists upstream)
    // maps onto `WorldSnapshot.{design,impl_}_pr = None`, the same
    // value Collect emits for an issue with no PR recorded yet.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&repo, &[ready_record(ISSUE_NUMBER)])?;
    let conn = Connection::open(&db_path)?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(ISSUE_NUMBER)?],
        |r| r.get(0),
    )?;
    drop(conn);
    insert_process_run_with_pr(&db_path, issue_id, "Design", DESIGN_PR_NUMBER)?;

    let tracker = MockTracker::new().with_not_found(DESIGN_PR_NUMBER);
    let trusted_associations: Vec<String> = vec![];
    let trusted_reviewers: Vec<String> = vec![];
    let trust = collect::TrustFilter {
        trusted_associations: &trusted_associations,
        trusted_reviewers: &trusted_reviewers,
    };
    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &process_run_repo,
        &[unready_open_record(ISSUE_NUMBER)],
        trust,
        3,
    )
    .await?
    .snapshots;
    let (_, world) = &snapshots[0];
    assert!(
        world.design_pr.is_none(),
        "Ok(None) from observe_pr must surface as design_pr = None",
    );
    Ok(())
}

#[tokio::test]
async fn collect_populates_unresolved_thread_ids_from_observation() -> TestResult {
    // Issue #277: the PrSnapshot must carry the live observation's
    // unresolved-thread set so the fix-input builder can drop already-
    // resolved threads. A resolved thread must NOT appear in the set even
    // though it is still a thread on the PR.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&repo, &[ready_record(ISSUE_NUMBER)])?;
    let conn = Connection::open(&db_path)?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(ISSUE_NUMBER)?],
        |r| r.get(0),
    )?;
    drop(conn);
    insert_process_run_with_pr(&db_path, issue_id, "Impl", IMPL_PR_NUMBER)?;

    // Two threads: one open, one resolved. Only the open one belongs in
    // unresolved_thread_ids.
    let open = ReviewThread::new("PRRT_open").with_resolved(false);
    let resolved = ReviewThread::new("PRRT_resolved").with_resolved(true);
    let observation = PrObservation::new(
        PrState::Open,
        true,
        "abc123",
        vec![open, resolved],
        CiStatus::Ok,
    );
    let tracker = MockTracker::new().with_observation(IMPL_PR_NUMBER, observation);

    let trusted_associations: Vec<String> = vec![];
    let trusted_reviewers: Vec<String> = vec![];
    let trust = collect::TrustFilter {
        trusted_associations: &trusted_associations,
        trusted_reviewers: &trusted_reviewers,
    };
    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &process_run_repo,
        &[unready_open_record(ISSUE_NUMBER)],
        trust,
        3,
    )
    .await?
    .snapshots;
    let (_, world) = &snapshots[0];
    let impl_ = world
        .impl_pr
        .as_ref()
        .ok_or("impl PR snapshot must be populated")?;
    assert_eq!(
        impl_.unresolved_thread_ids,
        vec!["PRRT_open".to_string()],
        "only the unresolved thread belongs in unresolved_thread_ids; resolved must be excluded",
    );
    Ok(())
}

#[tokio::test]
async fn collect_drops_closed_pr_to_none() -> TestResult {
    // Issue #274: a Closed PR is not resumable. `find_latest_pr_numbers`
    // is deliberately cross-generation, so a prior-generation impl PR the
    // operator closed keeps surfacing. If Collect passed it through as
    // `Some(Closed)`, Decide's `*Running`-succeeded "closed PR → re-spawn"
    // row would loop forever instead of creating a fresh PR from the new
    // run's draft (the run 15–49 loop on issue #262). Collect must drop a
    // Closed observation to `None` — even one carrying a trusted comment,
    // so review-snapshot gathering is skipped too.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&repo, &[ready_record(ISSUE_NUMBER)])?;
    let conn = Connection::open(&db_path)?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(ISSUE_NUMBER)?],
        |r| r.get(0),
    )?;
    drop(conn);
    insert_process_run_with_pr(&db_path, issue_id, "Impl", IMPL_PR_NUMBER)?;

    // Closed PR with an unresolved trusted comment — must still become
    // None (the trusted comment must not keep it alive).
    let closed_with_trusted =
        observation_with_one_comment(PrState::Closed, "alice", "MEMBER", false)?;
    let tracker = MockTracker::new().with_observation(IMPL_PR_NUMBER, closed_with_trusted);

    let trusted_associations = vec!["MEMBER".into()];
    let trusted_reviewers: Vec<String> = vec![];
    let trust = collect::TrustFilter {
        trusted_associations: &trusted_associations,
        trusted_reviewers: &trusted_reviewers,
    };
    let output = collect::build_world_snapshots(
        &repo,
        &tracker,
        &process_run_repo,
        &[unready_open_record(ISSUE_NUMBER)],
        trust,
        3,
    )
    .await?;
    let (_, world) = &output.snapshots[0];
    assert!(
        world.impl_pr.is_none(),
        "issue #274: a Closed PR must surface as impl_pr = None so Decide creates a fresh PR",
    );
    // The dropped Closed PR must also skip review-snapshot gathering — its
    // trusted comment must NOT be frozen, since a closed PR cannot drive a
    // fix run.
    assert!(
        output.trusted_review_snapshot_candidates.is_empty(),
        "issue #274: a Closed PR must not contribute trusted-review snapshot \
         candidates, got {:?}",
        output.trusted_review_snapshot_candidates,
    );
    // observe_pr was still called (closed-ness is only knowable post-observe).
    assert_eq!(
        tracker.observe_calls(),
        vec![IMPL_PR_NUMBER],
        "Collect must observe the PR before deciding it is Closed",
    );
    Ok(())
}

#[tokio::test]
async fn collect_marks_has_review_comments_regardless_of_pr_state() -> TestResult {
    // Per `docs/architecture/world-snapshot.md`, `has_review_comments`
    // is defined purely by unresolved + trusted comments — the PR's
    // `state` is not a guard. A `Merged` PR with an unresolved
    // trusted thread must still surface the trust-filter verdict so
    // future Decide rows or diagnostics can read it; folding
    // `state == Open` into the rule here would silently zero the
    // field for every Merged / Closed PR with outstanding review
    // signal.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&repo, &[ready_record(ISSUE_NUMBER)])?;
    let conn = Connection::open(&db_path)?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(ISSUE_NUMBER)?],
        |r| r.get(0),
    )?;
    drop(conn);
    insert_process_run_with_pr(&db_path, issue_id, "Design", DESIGN_PR_NUMBER)?;

    // Merged PR carrying one unresolved comment from a trusted role.
    let merged_with_trusted =
        observation_with_one_comment(PrState::Merged, "alice", "MEMBER", false)?;
    let tracker = MockTracker::new().with_observation(DESIGN_PR_NUMBER, merged_with_trusted);

    let trusted_associations = vec!["MEMBER".into()];
    let trusted_reviewers: Vec<String> = vec![];
    let trust = collect::TrustFilter {
        trusted_associations: &trusted_associations,
        trusted_reviewers: &trusted_reviewers,
    };
    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &process_run_repo,
        &[unready_open_record(ISSUE_NUMBER)],
        trust,
        3,
    )
    .await?
    .snapshots;
    let (_, world) = &snapshots[0];
    let design = world
        .design_pr
        .as_ref()
        .ok_or("design PR snapshot must be populated")?;
    assert_eq!(
        design.state,
        PrState::Merged,
        "PR state must round-trip from observation to snapshot",
    );
    assert!(
        design.has_review_comments,
        "Merged PR with unresolved trusted comment must report has_review_comments=true; \
         the trust-filter rule is not state-gated per world-snapshot.md",
    );
    Ok(())
}

#[tokio::test]
async fn collect_passes_through_ci_status_and_conflict_from_observation() -> TestResult {
    // PrSnapshot's `ci_status` and `has_conflict` flow through from
    // the observation: collect must invert `mergeable -> has_conflict`
    // and forward `ci_status` verbatim. Pinning this end-to-end
    // (rather than only in `tests/observe_pr_full.rs`) keeps the
    // application-side mapping honest if the parser shape ever moves.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&repo, &[ready_record(ISSUE_NUMBER)])?;
    let conn = Connection::open(&db_path)?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(ISSUE_NUMBER)?],
        |r| r.get(0),
    )?;
    drop(conn);
    insert_process_run_with_pr(&db_path, issue_id, "Impl", IMPL_PR_NUMBER)?;

    // CONFLICTING + FAILURE represent the worst case the
    // `decide_impl_review_waiting` CI/conflict rows are designed to
    // route. The observation is otherwise empty.
    let observation = PrObservation::new(PrState::Open, false, "abc123", vec![], CiStatus::Failure);
    let tracker = MockTracker::new().with_observation(IMPL_PR_NUMBER, observation);

    let trusted_associations: Vec<String> = vec![];
    let trusted_reviewers: Vec<String> = vec![];
    let trust = collect::TrustFilter {
        trusted_associations: &trusted_associations,
        trusted_reviewers: &trusted_reviewers,
    };
    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &process_run_repo,
        &[unready_open_record(ISSUE_NUMBER)],
        trust,
        3,
    )
    .await?
    .snapshots;
    let (_, world) = &snapshots[0];
    let impl_ = world
        .impl_pr
        .as_ref()
        .ok_or("impl PR snapshot must be populated")?;
    let expected = PrSnapshot::new(PrState::Open, false)
        .with_ci_status(CiStatus::Failure)
        .with_has_conflict(true)
        .with_pr_number(102);
    assert_eq!(
        impl_, &expected,
        "ci_status, has_conflict, and pr_number must round-trip from observation to snapshot",
    );
    Ok(())
}
