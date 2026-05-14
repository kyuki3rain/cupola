//! Integration tests for the Collect phase of the polling loop.
//!
//! T3.1 owns producing the open-vs-closed `IssueSnapshot` distinction needed
//! by the `Idle` rows of `decide`; the `weight` and `has_ready_label` fields
//! ride along from the open-set record as documented in
//! `docs/architecture/world-snapshot.md`.
//!
//! T3.2 layers the ready-label trust check on top: for every open `Idle`
//! row whose tracker-side record carries `agent:ready`, Collect calls
//! `Tracker::check_label_actor` and propagates the verdict into
//! `ready_label_trusted`. The trust check must NOT run for closed issues,
//! issues without `agent:ready`, or rows whose persisted state has already
//! moved past `Idle`; on `check_label_actor` Err the affected issue is
//! dropped from the snapshots so `decide` never sees a forged verdict
//! (`docs/architecture/tracker.md`).

mod common;

use std::collections::HashMap;
use std::sync::Mutex;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use common::TestResult;
use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
use cupola::application::port::tracker::Tracker;
use cupola::application::{collect, discover};
use cupola::domain::snapshot::{IssueSnapshot, WorldSnapshot};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome,
};
use rusqlite::{Connection, params};
use tempfile::TempDir;

fn ready_record(number: u64, weight: Option<TaskWeight>) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: String::new(),
        labels: vec!["agent:ready".into()],
        weight,
        has_ready_label: true,
    }
}

fn unready_record(number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: String::new(),
        labels: vec!["kind:bug".into()],
        weight: None,
        has_ready_label: false,
    }
}

/// Mock [`Tracker`] for Collect's trust-check seam.
///
/// Holds a number-keyed map of canned `check_label_actor` outcomes. Only the
/// trust-check path is exercised here; the remaining trait methods either
/// panic (so any accidental future call gets a loud failure) or stub out
/// with a no-op result that is safe for tests that thread the mock through
/// helpers that never touch them.
///
/// Every `check_label_actor` invocation is recorded in `calls` so tests can
/// assert that the trust check is called only for the issues the spec
/// requires (open + Idle + ready) and never for the others.
struct MockTracker {
    outcomes: HashMap<u64, MockTrustOutcome>,
    calls: Mutex<Vec<LabelActorCtx>>,
}

#[derive(Clone)]
enum MockTrustOutcome {
    Ok(TrustOutcome),
    Err(String),
}

impl MockTracker {
    fn new() -> Self {
        Self {
            outcomes: HashMap::new(),
            calls: Mutex::new(Vec::new()),
        }
    }

    fn with_outcome(mut self, issue_number: u64, outcome: TrustOutcome) -> Self {
        self.outcomes
            .insert(issue_number, MockTrustOutcome::Ok(outcome));
        self
    }

    fn with_error(mut self, issue_number: u64, message: impl Into<String>) -> Self {
        self.outcomes
            .insert(issue_number, MockTrustOutcome::Err(message.into()));
        self
    }

    fn calls(&self) -> Vec<LabelActorCtx> {
        self.calls
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

#[async_trait]
impl Tracker for MockTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        // Collect tests pass the open-set in directly; reaching this method
        // would mean the production code path drifted, so panic loudly.
        panic!("MockTracker::list_open_issues must not be called from Collect tests");
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        if let Ok(mut guard) = self.calls.lock() {
            guard.push(ctx.clone());
        }
        match self.outcomes.get(&ctx.issue_number) {
            Some(MockTrustOutcome::Ok(outcome)) => Ok(*outcome),
            Some(MockTrustOutcome::Err(msg)) => Err(anyhow!(msg.clone())),
            None => panic!(
                "MockTracker has no canned trust outcome for issue #{}: \
                 every test must enumerate which issues the trust check is \
                 expected to ask about so a stray call is a test failure, \
                 not silently absorbed",
                ctx.issue_number
            ),
        }
    }

    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        // Collect never writes back to the tracker; only T3.6's Execute
        // path does. A panic surfaces a future regression where Collect
        // accidentally drives label removal.
        panic!(
            "Collect MockTracker received an unexpected remove_label call \
             for issue #{issue_number}, label {label:?}",
        );
    }

    async fn create_or_find_pr(&self, req: CreatePrRequest) -> Result<u64> {
        // Same regression-guard rationale as `remove_label` — Collect must
        // not drive any tracker writes.
        panic!(
            "Collect MockTracker received an unexpected create_or_find_pr call \
             (head {:?})",
            req.head,
        );
    }
}

/// Tracker that refuses every `check_label_actor` call. Used by the T3.1
/// regression tests where the seeded rows have `has_ready_label = false` (or
/// are absent from the open set entirely) so the trust check must never
/// fire — a panic here surfaces the regression immediately instead of via a
/// downstream snapshot mismatch.
struct NoTrustCheckTracker;

#[async_trait]
impl Tracker for NoTrustCheckTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        panic!("NoTrustCheckTracker::list_open_issues must not be called from Collect tests");
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        panic!(
            "NoTrustCheckTracker::check_label_actor was called for issue #{}; \
             this test seeds rows that should never trip the trust check",
            ctx.issue_number,
        );
    }

    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        panic!(
            "NoTrustCheckTracker::remove_label was called for issue #{issue_number}, \
             label {label:?}; Collect must not drive any tracker writes",
        );
    }

    async fn create_or_find_pr(&self, req: CreatePrRequest) -> Result<u64> {
        panic!(
            "NoTrustCheckTracker::create_or_find_pr was called (head {:?}); \
             Collect must not drive any tracker writes",
            req.head,
        );
    }
}

#[tokio::test]
async fn collect_builds_open_or_closed_issue_snapshot_per_persisted_row() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    // Seed three persisted issues via Discover so the test exercises the
    // same insert path the daemon uses. All three start as `Idle`.
    let seed = vec![
        ready_record(7, Some(TaskWeight::Light)),
        ready_record(42, Some(TaskWeight::Medium)),
        ready_record(100, Some(TaskWeight::Heavy)),
    ];
    let inserted = discover::insert_new_ready_issues(&repo, &seed)?;
    assert_eq!(inserted, 3, "test seeding must report three fresh inserts");

    // Tracker view this cycle:
    //   #7   open, still has agent:ready (trust check returns Untrusted to
    //                                     keep the T3.1 expectation that
    //                                     ready_label_trusted is `false`).
    //   #42  open, but ready label was removed (no trust check; weight gone)
    //   #100 absent → tracker reports the issue closed (no trust check)
    let open_set = vec![ready_record(7, Some(TaskWeight::Light)), unready_record(42)];

    // Only #7 should reach the trust check, so it is the only outcome the
    // mock needs to enumerate. The MockTracker panics on any other lookup.
    let tracker = MockTracker::new().with_outcome(7, TrustOutcome::Untrusted);

    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &common::EmptyProcessRunRepo,
        &open_set,
        collect::TrustFilter {
            trusted_associations: &[],
            trusted_reviewers: &[],
        },
        3,
    )
    .await?
    .snapshots;

    let by_num: HashMap<u64, WorldSnapshot> = snapshots
        .into_iter()
        .map(|(prev, snap)| (prev.tracker_issue_number, snap))
        .collect();
    assert_eq!(
        by_num.len(),
        3,
        "every persisted issue must appear exactly once in the collected snapshots",
    );

    assert_eq!(
        by_num[&7].issue,
        IssueSnapshot::Open {
            has_ready_label: true,
            ready_label_trusted: false,
            weight: Some(TaskWeight::Light),
        },
        "issue still open with agent:ready must surface as Open(has_ready_label=true)",
    );
    assert_eq!(
        by_num[&42].issue,
        IssueSnapshot::Open {
            has_ready_label: false,
            ready_label_trusted: false,
            weight: None,
        },
        "issue open without agent:ready must surface as Open(has_ready_label=false)",
    );
    assert_eq!(
        by_num[&100].issue,
        IssueSnapshot::Closed,
        "persisted issue absent from list_open_issues must surface as Closed",
    );

    let calls = tracker.calls();
    let trust_check_targets: Vec<u64> = calls.iter().map(|c| c.issue_number).collect();
    assert_eq!(
        trust_check_targets,
        vec![7],
        "check_label_actor must run only for open Idle rows that carry agent:ready",
    );

    Ok(())
}

#[tokio::test]
async fn collect_includes_terminal_state_rows() -> TestResult {
    // Regression guard for `list_issues_for_decide`: it must return every
    // persisted row, including terminal `Completed` / `Paused` ones. The
    // earlier `list_active_issues` query intentionally filters to active
    // states; if Collect's read accidentally inherits that filter, terminal
    // rows would silently drop out of the world snapshot and persistent
    // cleanup actions for `Completed` issues would never re-fire.
    //
    // The test seeds one row through Discover (which only ever writes
    // `Idle`), then promotes it to a terminal state with raw SQL so the
    // schema's column defaults still apply. Discover-only seeding cannot
    // exercise this case because no use case in this slice writes terminal
    // states.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    let seed = vec![
        ready_record(7, Some(TaskWeight::Light)),
        ready_record(42, Some(TaskWeight::Medium)),
    ];
    discover::insert_new_ready_issues(&repo, &seed)?;

    // Promote #42 to a terminal state directly. Using a fresh connection
    // sidesteps the repo's `Mutex<Connection>` and matches the pattern in
    // `tests/discover.rs` for verification-side SQL.
    let promote = Connection::open(&db_path)?;
    let updated = promote.execute(
        "UPDATE issues SET state = ?1 WHERE tracker_issue_number = ?2",
        params!["Completed", 42i64],
    )?;
    assert_eq!(updated, 1, "test setup must promote exactly one row");
    drop(promote);

    // Tracker no longer reports #42 — it is closed upstream too — so the
    // row must surface as `Closed`. The behaviour under test is *that it
    // surfaces at all*: a state-filtered query would drop it entirely and
    // `by_num.len()` would fall to 1.
    //
    // Both remaining rows must skip the trust check (#7 is included in
    // the open set without agent:ready; #42 is closed), so the strict
    // `NoTrustCheckTracker` is appropriate: any spurious trust check would
    // panic and surface the regression immediately.
    let open_set = vec![unready_record(7)];
    let snapshots = collect::build_world_snapshots(
        &repo,
        &NoTrustCheckTracker,
        &common::EmptyProcessRunRepo,
        &open_set,
        collect::TrustFilter {
            trusted_associations: &[],
            trusted_reviewers: &[],
        },
        3,
    )
    .await?
    .snapshots;

    let by_num: HashMap<u64, WorldSnapshot> = snapshots
        .into_iter()
        .map(|(prev, snap)| (prev.tracker_issue_number, snap))
        .collect();
    assert_eq!(
        by_num.len(),
        2,
        "terminal-state rows must remain in the snapshot list",
    );
    assert!(
        by_num.contains_key(&42),
        "the promoted Completed row must still appear in collected snapshots",
    );
    assert_eq!(
        by_num[&42].issue,
        IssueSnapshot::Closed,
        "tracker no longer lists #42, so its snapshot must be Closed",
    );

    Ok(())
}

#[tokio::test]
async fn collect_propagates_ready_label_trust_outcome_for_idle_rows() -> TestResult {
    // T3.2 primary verification.
    //
    // Seeds three persisted rows that each exercise one trust-check path,
    // plus a control row that must skip the trust check entirely:
    //
    //   #7   Idle, open, agent:ready, trust = Trusted   → ready_label_trusted = true
    //   #42  Idle, open, agent:ready, trust = Untrusted → ready_label_trusted = false
    //   #100 Idle, open, NO agent:ready                 → trust check skipped
    //   #200 promoted to DesignRunning, open, agent:ready
    //                                                    → trust check skipped
    //
    // The trust-check mock panics on any unexpected call, so #100 and #200
    // can be asserted by absence (they cannot accidentally pass): if Collect
    // ever invoked `check_label_actor` for them, the mock would explode.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    let seed = vec![
        ready_record(7, Some(TaskWeight::Light)),
        ready_record(42, Some(TaskWeight::Medium)),
        ready_record(100, Some(TaskWeight::Heavy)),
        ready_record(200, Some(TaskWeight::Medium)),
    ];
    let inserted = discover::insert_new_ready_issues(&repo, &seed)?;
    assert_eq!(inserted, 4, "test seeding must report four fresh inserts");

    // Promote #200 past Idle so the trust check must be skipped for it
    // even though the open-set entry still carries agent:ready. Discover
    // only writes Idle rows, so raw SQL is the only way to reach this state
    // until the slice that writes state transitions lands.
    let promote = Connection::open(&db_path)?;
    let updated = promote.execute(
        "UPDATE issues SET state = ?1 WHERE tracker_issue_number = ?2",
        params!["DesignRunning", 200i64],
    )?;
    assert_eq!(
        updated, 1,
        "test setup must promote exactly one row past Idle",
    );
    drop(promote);

    let open_set = vec![
        ready_record(7, Some(TaskWeight::Light)),
        ready_record(42, Some(TaskWeight::Medium)),
        unready_record(100),
        ready_record(200, Some(TaskWeight::Medium)),
    ];

    let tracker = MockTracker::new()
        .with_outcome(7, TrustOutcome::Trusted)
        .with_outcome(42, TrustOutcome::Untrusted);

    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &common::EmptyProcessRunRepo,
        &open_set,
        collect::TrustFilter {
            trusted_associations: &[],
            trusted_reviewers: &[],
        },
        3,
    )
    .await?
    .snapshots;

    let by_num: HashMap<u64, WorldSnapshot> = snapshots
        .into_iter()
        .map(|(prev, snap)| (prev.tracker_issue_number, snap))
        .collect();
    assert_eq!(
        by_num.len(),
        4,
        "every seeded row must appear in the snapshots",
    );

    assert_eq!(
        by_num[&7].issue,
        IssueSnapshot::Open {
            has_ready_label: true,
            ready_label_trusted: true,
            weight: Some(TaskWeight::Light),
        },
        "open Idle row with agent:ready and Trusted verdict must surface ready_label_trusted=true",
    );
    assert_eq!(
        by_num[&42].issue,
        IssueSnapshot::Open {
            has_ready_label: true,
            ready_label_trusted: false,
            weight: Some(TaskWeight::Medium),
        },
        "open Idle row with agent:ready and Untrusted verdict must surface ready_label_trusted=false",
    );
    assert_eq!(
        by_num[&100].issue,
        IssueSnapshot::Open {
            has_ready_label: false,
            ready_label_trusted: false,
            weight: None,
        },
        "open Idle row without agent:ready must skip the trust check and stay false",
    );
    assert_eq!(
        by_num[&200].issue,
        IssueSnapshot::Open {
            has_ready_label: true,
            ready_label_trusted: false,
            weight: Some(TaskWeight::Medium),
        },
        "promoted-past-Idle row must skip the trust check even with agent:ready",
    );

    let calls = tracker.calls();
    let mut targets: Vec<u64> = calls.iter().map(|c| c.issue_number).collect();
    targets.sort_unstable();
    assert_eq!(
        targets,
        vec![7, 42],
        "check_label_actor must run for the two open Idle rows with agent:ready and no other",
    );
    for ctx in &calls {
        assert_eq!(
            ctx.label, READY_LABEL,
            "trust check must always be scoped to the agent:ready label",
        );
    }

    Ok(())
}

#[tokio::test]
async fn collect_skips_issue_when_trust_check_errors() -> TestResult {
    // Per `docs/architecture/tracker.md`, an Err from `check_label_actor`
    // MUST NOT be folded into Untrusted. Collect drops the row from the
    // returned snapshots so `decide` never sees a forged verdict; the other
    // persisted rows still flow through unaffected.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    let seed = vec![
        ready_record(7, Some(TaskWeight::Light)),
        ready_record(42, Some(TaskWeight::Medium)),
    ];
    discover::insert_new_ready_issues(&repo, &seed)?;

    let open_set = vec![
        ready_record(7, Some(TaskWeight::Light)),
        ready_record(42, Some(TaskWeight::Medium)),
    ];

    // #7 succeeds; #42's trust check fails. The expected outcome is that
    // only #7 appears in the snapshots — #42 is silently sat out this cycle.
    let tracker = MockTracker::new()
        .with_outcome(7, TrustOutcome::Trusted)
        .with_error(42, "simulated GitHub 5xx during label-actor check");

    let snapshots = collect::build_world_snapshots(
        &repo,
        &tracker,
        &common::EmptyProcessRunRepo,
        &open_set,
        collect::TrustFilter {
            trusted_associations: &[],
            trusted_reviewers: &[],
        },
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
        vec![7],
        "issue with check_label_actor Err must be dropped from the snapshot list",
    );

    let by_num: HashMap<u64, WorldSnapshot> = snapshots
        .into_iter()
        .map(|(prev, snap)| (prev.tracker_issue_number, snap))
        .collect();
    assert_eq!(
        by_num[&7].issue,
        IssueSnapshot::Open {
            has_ready_label: true,
            ready_label_trusted: true,
            weight: Some(TaskWeight::Light),
        },
        "the unaffected row must still surface its real trust verdict",
    );

    Ok(())
}
