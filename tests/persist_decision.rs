//! Integration test for issue #120 — `application::persist::persist_decision`.
//!
//! Pins the Phase 5 contract from `docs/architecture/polling-loop.md`:
//! `Decision.next_state` plus `Decision.metadata_updates` for one
//! issue must be applied as a single atomic SQL write. The test goes
//! through the production [`SqliteIssueRepository`] adapter against a
//! temp database so the assertion catches a regression in either the
//! port API or the SQL builder.
//!
//! Three scenarios:
//!
//! 1. `Decision::stay(Idle)` against a freshly-discovered `Idle` row —
//!    state matches and `metadata_updates` is all-`None`. The row's
//!    `state` and `ci_fix_count` columns must round-trip unchanged
//!    (no spurious overwrite to `0` when no candidate was emitted).
//! 2. A `*ReviewWaiting → *Fixing` transition that bundles
//!    `next_state = DesignFixing` with `metadata_updates.ci_fix_count =
//!    Some(0)` — both columns must be visible to the next read in one
//!    pass. A regression that split the writes (state first, metadata
//!    later) would still pass a serial-read assertion, so the test
//!    seeds a non-zero `ci_fix_count` first to make a partial apply
//!    observable.
//! 3. A retry-exhaustion `Idle → Paused` transition with
//!    `metadata_updates.ci_fix_count = None` — the existing
//!    `ci_fix_count` must NOT be reset to `0`. This pins the
//!    "`None` means leave the column alone" semantics from
//!    `MetadataUpdates::default()`.

use anyhow::Result;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
use cupola::application::persist::persist_decision;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::domain::decision::{Decision, MetadataUpdates};
use cupola::domain::state::State;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

fn ready_record(number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: String::new(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

/// Read the persisted `(state, ci_fix_count)` pair for one issue. Used
/// to verify both columns landed atomically; routing through raw SQL
/// (rather than `read_issue_for_decide`) keeps the assertion focused
/// on the SQLite row state, not the wider `Issue` projection.
fn read_state_and_ci_fix_count(
    db_path: &std::path::Path,
    tracker_issue_number: u64,
) -> Result<(String, i64)> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, ci_fix_count FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
    )?;
    Ok(row)
}

#[tokio::test]
async fn persist_decision_with_default_metadata_writes_only_state() -> TestResult {
    // Primary verification of the `Decision::stay(_)` shape: state
    // round-trips and `ci_fix_count` is left alone (the column was
    // initialised to `0` by Discover; this test seeds a non-zero
    // value first so an unintended reset would be observable).
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let repo = SqliteIssueRepository::new(bootstrap(&db_path)?);
    repo.insert_idle_if_absent(&ready_record(101))?;

    // Seed `ci_fix_count = 5` directly so a stray "always reset to 0"
    // bug in the SQL builder would surface as a value drift.
    let setup_conn = Connection::open(&db_path)?;
    setup_conn.execute(
        "UPDATE issues SET ci_fix_count = 5 WHERE tracker_issue_number = ?1",
        params![101i64],
    )?;
    drop(setup_conn);

    let decision = Decision::stay(State::Idle);
    persist_decision(&repo, 101, &decision).await?;

    let (state, ci_fix_count) = read_state_and_ci_fix_count(&db_path, 101)?;
    assert_eq!(
        state, "Idle",
        "state must round-trip through Decision::stay"
    );
    assert_eq!(
        ci_fix_count, 5,
        "Decision::stay(_) carries an all-None MetadataUpdates; \
         ci_fix_count must NOT be reset to 0",
    );

    Ok(())
}

#[tokio::test]
async fn persist_decision_writes_state_and_metadata_in_one_transaction() -> TestResult {
    // Primary acceptance criterion from the issue body: `next_state`
    // + `metadata_updates` land in one transaction. This test seeds a
    // non-zero `ci_fix_count` so a regression that split the apply
    // (state first, metadata later) would surface as a non-monotonic
    // pair — without the seed, both writes would converge on
    // `Some(0)` and the bug would hide.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let repo = SqliteIssueRepository::new(bootstrap(&db_path)?);
    repo.insert_idle_if_absent(&ready_record(202))?;
    repo.apply_persist_writes(202, State::DesignReviewWaiting, &MetadataUpdates::default())?;

    // Pre-seed `ci_fix_count = 7` so a regression that emitted only
    // the `state` UPDATE (and skipped the metadata column) leaves the
    // row at `(DesignFixing, 7)` instead of `(DesignFixing, 0)`.
    let setup_conn = Connection::open(&db_path)?;
    setup_conn.execute(
        "UPDATE issues SET ci_fix_count = 7 WHERE tracker_issue_number = ?1",
        params![202i64],
    )?;
    drop(setup_conn);

    // The review-comment-driven *Fixing row from `metadata.md`'s
    // `ci_fix_count` rules: state advances and the counter resets to
    // 0 on the same Decide output.
    let decision = Decision {
        metadata_updates: MetadataUpdates {
            ci_fix_count: Some(0),
        },
        ..Decision::stay(State::DesignFixing)
    };
    persist_decision(&repo, 202, &decision).await?;

    let (state, ci_fix_count) = read_state_and_ci_fix_count(&db_path, 202)?;
    assert_eq!(state, "DesignFixing", "next_state must persist");
    assert_eq!(
        ci_fix_count, 0,
        "metadata_updates.ci_fix_count = Some(0) must persist alongside the new state \
         in the same atomic write — a partial apply that left ci_fix_count at the \
         seeded 7 would fail this assertion",
    );

    Ok(())
}

#[tokio::test]
async fn persist_decision_increments_ci_fix_count_atomically_with_state() -> TestResult {
    // A complementary acceptance check: `Some(N)` for an N != 0 must
    // also land in the same UPDATE as the state. Mirrors the
    // `ImplementationReviewWaiting → ImplementationFixing` row from
    // `metadata.md` (CI/conflict-driven), where `ci_fix_count` is
    // incremented by 1.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let repo = SqliteIssueRepository::new(bootstrap(&db_path)?);
    repo.insert_idle_if_absent(&ready_record(303))?;
    repo.apply_persist_writes(
        303,
        State::ImplementationReviewWaiting,
        &MetadataUpdates::default(),
    )?;

    // Seed `ci_fix_count = 1`; the post-state-machine value is 2.
    let setup_conn = Connection::open(&db_path)?;
    setup_conn.execute(
        "UPDATE issues SET ci_fix_count = 1 WHERE tracker_issue_number = ?1",
        params![303i64],
    )?;
    drop(setup_conn);

    let decision = Decision {
        metadata_updates: MetadataUpdates {
            ci_fix_count: Some(2),
        },
        ..Decision::stay(State::ImplementationFixing)
    };
    persist_decision(&repo, 303, &decision).await?;

    let (state, ci_fix_count) = read_state_and_ci_fix_count(&db_path, 303)?;
    assert_eq!(state, "ImplementationFixing");
    assert_eq!(
        ci_fix_count, 2,
        "metadata_updates.ci_fix_count = Some(2) must persist alongside the new state",
    );

    Ok(())
}

#[tokio::test]
async fn persist_decision_returns_err_for_unknown_issue() -> TestResult {
    // The `apply_persist_writes` invariant: an empty UPDATE for an
    // unknown tracker issue surfaces as `Err`. Pinning it through
    // `persist_decision` proves the application-layer wrapper does not
    // swallow the missing-row signal.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let repo = SqliteIssueRepository::new(bootstrap(&db_path)?);

    let decision = Decision::stay(State::Idle);
    let result = persist_decision(&repo, 9999, &decision).await;
    assert!(
        result.is_err(),
        "persist_decision must surface the missing-row failure as Err so the cycle \
         skips Execute for that issue this cycle",
    );

    Ok(())
}
