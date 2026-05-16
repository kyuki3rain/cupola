//! Integration test for T4.6 `Init retry exhaustion to Paused`.
//!
//! Primary verification per `docs/tasks.md` (T4.6) and the issue body:
//! `Integration` multi-cycle test demonstrating that repeated init failure
//! drives a trusted-ready uninitialized `Idle` issue across the
//! `init_failure_count >= max_retries` boundary defined by row 4 of the
//! `Idle` transition table in `docs/architecture/state-machine.md`.
//!
//! ## What this test pins that the existing slices do not
//!
//! - T3.4 already covers the row 4 `Paused` boundary as a unit test against
//!   a hand-built `Issue` value. That test cannot prove anything about the
//!   *persisted* path: the `init_failure_count` value comes from a struct
//!   literal, not from a real `record_init_failure` write, and the
//!   `Decision::next_state` it produces is not actually applied to any
//!   row.
//! - T4.5 covers the `record_init_failure` row write in isolation, but it
//!   exercises a single failure cycle and stops at the column write — the
//!   row's `state` is never reconsidered by `decide_idle` against the
//!   updated counter.
//!
//! T4.6 is the first slice where those two halves are observed together
//! across multiple cycles: each cycle's failure write feeds the next
//! cycle's decide input, and the persisted `state` column actually flips
//! once the budget is spent. A regression in any of the four moving parts
//! (the failure-count increment, the `>=` boundary in `decide_idle`, the
//! retention of `state = "Idle"` while under cap, or the `Persist` write
//! that flips `state` to `"Paused"`) would surface here, not just in a
//! row-level unit test that cannot observe persistence.
//!
//! ## Multi-cycle shape
//!
//! Each `cycle` block models one polling pass for the same issue:
//!
//! 1. Simulate the `InitializeWorkspace` failure path: call the existing
//!    `record_init_failure` write directly. The T4.5 integration test
//!    already proves that write covers the real `GitCli`/`workspace::initialize_workspace`
//!    error route, so this slice does not re-derive a forced git failure
//!    on every loop iteration. The captured error string is constant
//!    because the row's *most recent* error overwrites the previous one,
//!    not the test's concern this cycle.
//! 2. Build the per-issue `WorldSnapshot` through the production
//!    `collect::build_world_snapshots` entry point against a mock
//!    `Tracker` that returns `Trusted`. Going through Collect (rather than
//!    a hand-constructed `WorldSnapshot`) keeps the test honest about the
//!    fact that `WorldSnapshot` is `#[non_exhaustive]` and only Collect
//!    is its intended constructor — a future widening of the snapshot
//!    will not silently bypass this test's view of "the input shape
//!    `decide_idle` consumes".
//! 3. Read the post-write columns out of the DB (`state`, `worktree_path`,
//!    `init_failure_count`) and rebuild the `Issue` value `decide_idle`
//!    consumes today. The read is deliberately a raw `rusqlite` query
//!    rather than a port call — the production read path is exercised
//!    end-to-end by `tests/cycle_wiring.rs`; this test only needs the
//!    minimal Issue projection to drive `decide_idle` directly.
//! 4. Feed `(prev, snap, max_retries)` into `decide_idle` and assert the
//!    transition matches the spec's `>=` boundary: under cap → `Idle`,
//!    at-or-above cap → `Paused`.
//! 5. Apply `decision.next_state` through `IssueRepository::apply_persist_writes`
//!    (the production Persist write surface, called here with default
//!    metadata to mirror Persist's setup-time shape) so the next cycle
//!    (and the post-loop assertion below) observes the flipped `state`
//!    column instead of a stale `Idle`.
//!
//! After `MAX_RETRIES` cycles the persisted `state` column must read
//! `"Paused"`. Reading it back through the same SQL projection as the
//! per-cycle reads (rather than only relying on the in-loop `assert_eq!`)
//! catches a regression where `apply_persist_writes` returns `Ok` but
//! writes the wrong column or no row at all.

mod common;

use std::path::Path;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use common::TestResult;
use rusqlite::Connection;
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::port::tracker::Tracker;
// `IssueRepository` must be in scope at the call site so trait methods
// (`record_init_failure`, `apply_persist_writes`) resolve on the concrete
// `SqliteIssueRepository`.
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::{collect, discover};
use cupola::domain::decide::decide_idle;
use cupola::domain::decision::MetadataUpdates;
use cupola::domain::issue::Issue;
use cupola::domain::state::State;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome,
};

/// `max_retries` value the test pins the boundary against. Kept low (`3`)
/// so the loop body reads as a literal restatement of the spec's
/// `>= max_retries` rule without burning extra cycles. The
/// `decide_idle(_, _, max_retries)` argument carries the same value, so a
/// mismatch between the seed cap and the decide cap would still surface
/// the regression rather than masking it.
const MAX_RETRIES: u32 = 3;

/// Tracker issue number used throughout the test. Picked arbitrarily and
/// kept as a single constant so every row/SQL helper agrees on the same
/// `tracker_issue_number` without re-passing it through every helper
/// signature.
const ISSUE_NUMBER: u64 = 42;

/// Constant error string written by every simulated failure cycle. The
/// value itself is not the contract under test (T4.5 already covers
/// `last_init_error` overwrite semantics), so a fixed string keeps the
/// loop body focused on the count/state transitions T4.6 owns.
const SIMULATED_ERROR: &str = "simulated init failure";

/// Mock [`Tracker`] used by the multi-cycle Collect path. Always reports
/// `Trusted` for the issue under test so Collect produces the same
/// trusted-ready snapshot every cycle. The other two methods panic so a
/// future regression that widens Collect's tracker surface (e.g. a
/// re-fetch of `list_open_issues` mid-cycle, or a `remove_label` from
/// the trusted-ready row) is caught loudly rather than silently masked.
struct AlwaysTrustedTracker;

#[async_trait]
impl Tracker for AlwaysTrustedTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        // The test threads the open-set in directly the same way
        // `tests/collect.rs` and `tests/reject_untrusted_ready.rs` do;
        // reaching this method would mean the cycle drifted into a tracker
        // re-fetch that the polling-loop spec forbids.
        panic!("AlwaysTrustedTracker::list_open_issues must not be called from T4.6 test");
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        if ctx.issue_number == ISSUE_NUMBER && ctx.label == READY_LABEL {
            Ok(TrustOutcome::Trusted)
        } else {
            // An unexpected `(issue_number, label)` pair would mean the
            // test's Collect input drifted from `ready_record()`; surface
            // it as a hard error rather than silently routing it through
            // the trusted branch.
            Err(anyhow!(
                "AlwaysTrustedTracker has no canned outcome for ({}, {:?})",
                ctx.issue_number,
                ctx.label,
            ))
        }
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        // The trusted-ready row 5 must NOT emit
        // `RejectUntrustedReadyIssue`, so Execute must never call this.
        // T3.6 already covers the negative path; this panic guards against
        // a future regression that emitted the action unconditionally.
        panic!("AlwaysTrustedTracker::remove_label must not be called from T4.6 test");
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        // T4.6 only exercises the init retry-exhaustion path, which never
        // reaches post-processing. A panic surfaces a future regression
        // rather than a silently-forged PR number.
        panic!("AlwaysTrustedTracker::create_or_find_pr must not be called from T4.6 test");
    }
}

fn ready_record() -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: ISSUE_NUMBER,
        title: format!("issue {ISSUE_NUMBER}"),
        body: String::new(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

/// Columns the test reads back to rebuild `decide_idle`'s prev `Issue`
/// input. Kept as a focused projection (not the full `issues` row) so a
/// future column addition does not force a coordinated test update.
#[derive(Debug)]
struct DecideRow {
    state: String,
    worktree_path: Option<String>,
    init_failure_count: u32,
}

fn read_decide_row(db_path: &Path) -> Result<DecideRow> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, worktree_path, init_failure_count FROM issues \
         WHERE tracker_issue_number = ?1",
        rusqlite::params![i64::try_from(ISSUE_NUMBER)?],
        |row| {
            let state: String = row.get(0)?;
            let worktree_path: Option<String> = row.get(1)?;
            let count: i64 = row.get(2)?;
            Ok((state, worktree_path, count))
        },
    )?;
    let (state, worktree_path, count) = row;
    Ok(DecideRow {
        state,
        worktree_path,
        init_failure_count: u32::try_from(count)?,
    })
}

/// Project just the `state` column for the post-loop assertion. The
/// per-cycle read uses `read_decide_row`; this helper exists so the final
/// assertion does not also pull in the `worktree_path` /
/// `init_failure_count` columns it does not branch on.
fn read_state(db_path: &Path) -> Result<String> {
    let conn = Connection::open(db_path)?;
    let state: String = conn.query_row(
        "SELECT state FROM issues WHERE tracker_issue_number = ?1",
        rusqlite::params![i64::try_from(ISSUE_NUMBER)?],
        |row| row.get(0),
    )?;
    Ok(state)
}

/// Primary T4.6 verification: a trusted-ready uninitialized `Idle` issue
/// must hold in `Idle` while `init_failure_count < max_retries` and flip
/// to `Paused` once the boundary is crossed, with the persisted `state`
/// column reflecting the transition end-to-end.
#[tokio::test]
async fn idle_transitions_to_paused_after_max_retries_init_failures() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola").join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);
    let tracker = AlwaysTrustedTracker;

    // Seed exactly one ready-labelled `Idle` row through the production
    // Discover entry point. Going through Discover (rather than a hand
    // INSERT) means the test exercises the same initial-row shape every
    // cycle of the daemon would see — `init_failure_count = 0`,
    // `worktree_path = NULL`, `last_init_error = NULL` — without
    // re-asserting that contract here (T2.x already pins it).
    let inserted = discover::insert_new_ready_issues(&repo, &[ready_record()])?;
    assert_eq!(
        inserted, 1,
        "test setup must seed exactly one Idle row for tracker issue #{ISSUE_NUMBER}",
    );

    // The open-set is identical every cycle: the production daemon would
    // re-call `list_open_issues` per cycle, but T4.6 cares about the
    // *issue's* per-cycle state transitions, not the tracker payload's
    // mutability. Holding it constant keeps the loop body focused on the
    // bookkeeping/decide/persist contract.
    let open_set = vec![ready_record()];

    // Drive `MAX_RETRIES` failure cycles end-to-end. Each iteration is one
    // polling pass: failure-write → collect → re-read → decide → persist.
    // The loop index `cycle` doubles as the post-write
    // `init_failure_count` expectation so a regression in the increment
    // side surfaces inside the loop, not just at the post-loop state
    // check.
    for cycle in 1..=MAX_RETRIES {
        // (1) Failure write — the same call the future Execute path will
        //     make when `workspace::initialize_workspace` returns Err.
        repo.record_init_failure(ISSUE_NUMBER, SIMULATED_ERROR)?;

        // (2) Collect produces the per-issue WorldSnapshot through the
        //     production path so the snapshot shape this test feeds into
        //     `decide_idle` matches what the daemon would see.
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
        assert_eq!(
            snapshots.len(),
            1,
            "cycle {cycle}: Collect must produce exactly one snapshot for the seeded row",
        );
        let (snap_prev, snap) = snapshots
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("snapshot vector unexpectedly empty"))?;
        assert_eq!(snap_prev.tracker_issue_number, ISSUE_NUMBER);

        // (3) Read the columns decide consumes. State should still be
        //     "Idle" at this point in *every* iteration (Persist has not
        //     yet run for this cycle), so we can safely build the prev
        //     `Issue` with `State::Idle` after asserting it.
        let row = read_decide_row(&db_path)?;
        assert_eq!(
            row.state, "Idle",
            "cycle {cycle}: state must remain Idle until Persist applies decide's verdict",
        );
        assert_eq!(
            row.init_failure_count, cycle,
            "cycle {cycle}: init_failure_count must equal the number of failures observed so far",
        );
        assert!(
            row.worktree_path.is_none(),
            "cycle {cycle}: worktree_path must remain NULL across failure cycles \
             (only successful InitializeWorkspace sets it, per T4.4)",
        );
        let prev = Issue::new(
            State::Idle,
            row.worktree_path,
            row.init_failure_count,
            "issue-9",
        );

        // (4) Decide for this cycle. The `>=` boundary is the contract
        //     under test: cycles 1..MAX_RETRIES stay `Idle` (under cap);
        //     cycle MAX_RETRIES (where count == cap) goes `Paused`.
        let decision = decide_idle(&prev, &snap, MAX_RETRIES);
        let expected_next = if cycle < MAX_RETRIES {
            State::Idle
        } else {
            State::Paused
        };
        assert_eq!(
            decision.next_state,
            expected_next,
            "cycle {cycle}: decide_idle must produce {expected_next:?} when \
             init_failure_count={count} and max_retries={cap}",
            count = cycle,
            cap = MAX_RETRIES,
        );

        // (5) Persist: apply the decided next state. The cycles that stay
        //     `Idle` are intentionally also routed through
        //     `apply_persist_writes` even though the value does not
        //     change — that mirrors what the production Persist phase
        //     does (apply `next_state` unconditionally) and guards
        //     against a regression that only accepts strictly-different
        //     transitions. `MetadataUpdates::default()` is the
        //     setup-time shape: leave every metadata column alone so
        //     the per-cycle `init_failure_count` increments from
        //     `record_init_failure` round-trip untouched.
        repo.apply_persist_writes(
            ISSUE_NUMBER,
            decision.next_state,
            &MetadataUpdates::default(),
        )?;
    }

    // The loop's last iteration applied `Paused`; a fresh read must agree.
    // Done as a final assertion (rather than only the per-cycle one) so a
    // regression where `apply_persist_writes` returns Ok without persisting
    // anything still fails the test.
    assert_eq!(
        read_state(&db_path)?,
        "Paused",
        "after {MAX_RETRIES} consecutive init failures the persisted state must be Paused",
    );

    Ok(())
}
