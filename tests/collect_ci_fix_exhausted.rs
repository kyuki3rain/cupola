//! Integration test for issue #173 — Collect derives
//! `WorldSnapshot.ci_fix_exhausted` from
//! `Issue.ci_fix_count >= max_ci_fix_cycles`.
//!
//! Before #173 the flag was hard-coded `false` in
//! `application::collect::build_world_snapshots`, which silently
//! disabled R-SM.12 (`decide_impl_review_waiting` rows 7-8): once the
//! CI fix budget was meant to be spent, Decide kept re-emitting
//! `ImplementationFixing` transitions forever because the predicate
//! it gates on never flipped to `true`.
//!
//! This test pins the new read seam at the boundary explicitly called
//! out in the issue's acceptance criteria:
//!   - `ci_fix_count = max_ci_fix_cycles - 1` → `ci_fix_exhausted = false`
//!   - `ci_fix_count = max_ci_fix_cycles`     → `ci_fix_exhausted = true`
//!   - `ci_fix_count = max_ci_fix_cycles + 1` → `ci_fix_exhausted = true`
//!
//! The middle row is the load-bearing one: a regression that swapped
//! `>=` for `>` would still pass the other two but fail the boundary.

mod common;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
use cupola::application::collect;
use cupola::application::discover;
use cupola::application::port::tracker::Tracker;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, TrustOutcome,
};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const ISSUE_NUMBER: u64 = 173;
const MAX_CI_FIX_CYCLES: u32 = 3;

/// Tracker mock whose every surface panics. This test seeds an open
/// issue without the `agent:ready` label so the trust-check gate in
/// Collect never fires; no `process_runs` are seeded, so the PR
/// observation path never runs either. A regression that started
/// calling either surface from this code path surfaces here as a
/// loud panic rather than a silent pass.
struct UnusedTracker;

#[async_trait]
impl Tracker for UnusedTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        panic!("UnusedTracker::list_open_issues must not be reached from this test");
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        panic!(
            "UnusedTracker::check_label_actor unexpectedly called for issue #{}",
            ctx.issue_number,
        );
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("UnusedTracker::create_or_find_pr must not be reached from this test");
    }

    async fn observe_pr(&self, pr_number: u64) -> Result<Option<PrObservation>> {
        panic!("UnusedTracker::observe_pr unexpectedly called for pr #{pr_number}");
    }

    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        panic!(
            "UnusedTracker::remove_label unexpectedly called for issue #{issue_number} \
             label {label:?}",
        );
    }
}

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

/// Overwrite the persisted `ci_fix_count` for the seeded issue. The
/// SQLite adapter persists `ci_fix_count` as part of the `issues`
/// row, and `read_issue_for_decide` projects it directly into
/// `Issue.ci_fix_count`, which is what `build_world_snapshots` reads
/// when deriving the new flag.
fn set_ci_fix_count(
    db_path: &std::path::Path,
    tracker_issue_number: u64,
    count: u32,
) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET ci_fix_count = ?2 WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?, i64::from(count)],
    )?;
    Ok(())
}

/// Drive `build_world_snapshots` with one seeded issue carrying the
/// given persisted `ci_fix_count` and return the
/// `WorldSnapshot.ci_fix_exhausted` it derives. The Collect entry
/// point reads `Issue.ci_fix_count` and compares against the
/// `max_ci_fix_cycles` argument; this helper keeps the per-row
/// assertion in the test bodies focused on that single boolean.
async fn collect_ci_fix_exhausted_for(ci_fix_count: u32) -> Result<bool> {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let issue_repo = SqliteIssueRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(
        &issue_repo,
        &[OpenIssueRecord {
            issue_number: ISSUE_NUMBER,
            title: format!("issue {ISSUE_NUMBER}"),
            body: String::new(),
            labels: vec!["agent:ready".into()],
            weight: Some(TaskWeight::Medium),
            has_ready_label: true,
        }],
    )?;
    set_ci_fix_count(&db_path, ISSUE_NUMBER, ci_fix_count)?;

    let open_set = vec![unready_open_record(ISSUE_NUMBER)];
    let collected = collect::build_world_snapshots(
        &issue_repo,
        &UnusedTracker,
        &common::EmptyProcessRunRepo,
        &open_set,
        collect::TrustFilter {
            trusted_associations: &[],
            trusted_reviewers: &[],
        },
        MAX_CI_FIX_CYCLES,
    )
    .await?;

    let (_, world) = collected
        .snapshots
        .into_iter()
        .next()
        .ok_or_else(|| anyhow!("snapshot vector unexpectedly empty for the seeded issue"))?;
    Ok(world.ci_fix_exhausted)
}

#[tokio::test]
async fn ci_fix_exhausted_is_false_below_threshold() -> TestResult {
    let exhausted = collect_ci_fix_exhausted_for(MAX_CI_FIX_CYCLES - 1).await?;
    assert!(
        !exhausted,
        "ci_fix_count < max_ci_fix_cycles must leave the CI fix budget unspent",
    );
    Ok(())
}

#[tokio::test]
async fn ci_fix_exhausted_is_true_at_threshold_boundary() -> TestResult {
    // Boundary case: a regression that picked `>` instead of `>=` for
    // the comparison would still let one more `ImplementationFixing`
    // turn slip through here, so this row is the load-bearing one.
    let exhausted = collect_ci_fix_exhausted_for(MAX_CI_FIX_CYCLES).await?;
    assert!(
        exhausted,
        "ci_fix_count == max_ci_fix_cycles must mark the budget exhausted (R-SM.12)",
    );
    Ok(())
}

#[tokio::test]
async fn ci_fix_exhausted_is_true_above_threshold() -> TestResult {
    let exhausted = collect_ci_fix_exhausted_for(MAX_CI_FIX_CYCLES + 1).await?;
    assert!(
        exhausted,
        "ci_fix_count > max_ci_fix_cycles must keep the budget exhausted",
    );
    Ok(())
}
