//! Integration test for T7.3 `Fix input materialization from frozen
//! snapshots`.
//!
//! Primary verification per `docs/tasks.md` (T7.3) and the issue body:
//! `Integration`. The goal of the slice is:
//!
//! > generate `review_threads.json` from persisted snapshots only.
//!
//! `docs/architecture/agent-runner.md`'s per-skill input contract is the
//! load-bearing invariant this slice protects:
//!
//! > `review_threads.json` is materialized from persisted trusted review
//! > snapshots, not live tracker text.
//!
//! and `docs/architecture/polling-loop.md`:
//!
//! > When fix input is later materialized, `review_threads.json` is built
//! > from the persisted trusted review snapshots gathered through this
//! > path, not from live tracker comment text.
//!
//! The integration test therefore drives the full contract:
//!
//! 1. seed `trusted_review_snapshots` rows through the
//!    Persist-owned write surface ([`TrustedReviewSnapshotRepository::insert_if_absent`]),
//! 2. read them back through the new
//!    [`TrustedReviewSnapshotRepository::list_by_issue_and_pr_kind`]
//!    surface introduced by this slice,
//! 3. transform the rows into `review_threads.json` bytes via the new
//!    pure [`materialize_review_threads_json`] function,
//! 4. assert the JSON shape, isolation between PR kinds, and the
//!    grouping / ordering invariants the agent skill relies on.
//!
//! [`TrustedReviewSnapshotRepository::insert_if_absent`]: cupola::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository::insert_if_absent
//! [`TrustedReviewSnapshotRepository::list_by_issue_and_pr_kind`]: cupola::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository::list_by_issue_and_pr_kind
//! [`materialize_review_threads_json`]: cupola::application::fix_input::materialize_review_threads_json

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, params};
use serde_json::Value;
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteTrustedReviewSnapshotRepository, bootstrap,
};
use cupola::application::fix_input::materialize_review_threads_json;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository;
use cupola::domain::review_snapshot::{NewTrustedReviewSnapshot, PrKind};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

fn ready_record(issue_number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number,
        title: format!("issue {issue_number}"),
        body: String::new(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

fn issue_id_for(db_path: &std::path::Path, tracker_issue_number: u64) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

/// Build a `NewTrustedReviewSnapshot` whose timestamp is offset from a
/// fixed epoch second. Distinct offsets per comment make the chronological
/// ordering invariant testable: the materialized JSON must order comments
/// inside a thread by `comment_created_at`, regardless of the order they
/// were inserted.
fn sample_new(
    issue_id: i64,
    pr_kind: PrKind,
    thread_id: &str,
    comment_id: &str,
    author_login: &str,
    body: &str,
    created_at_offset_secs: i64,
) -> Result<NewTrustedReviewSnapshot> {
    // 1768523400 = 2026-01-15T12:30:00Z. Same anchor the T7.1 fixture
    // uses so a manual debugging session can read both files with the
    // same mental clock.
    const ANCHOR_SECS: i64 = 1768523400;
    let comment_created_at =
        DateTime::<Utc>::from_timestamp(ANCHOR_SECS + created_at_offset_secs, 0)
            .ok_or_else(|| anyhow!("fixed sample timestamp must be valid"))?;
    Ok(NewTrustedReviewSnapshot {
        issue_id,
        pr_kind,
        thread_id: thread_id.to_string(),
        comment_id: comment_id.to_string(),
        author_login: author_login.to_string(),
        author_association: "Member".to_string(),
        body: body.to_string(),
        comment_created_at,
    })
}

/// Primary T7.3 verification.
///
/// Persists snapshots that exercise every grouping / ordering invariant
/// the skill input contract relies on:
///
/// - thread A has two comments inserted out of chronological order
///   (insertion order: A2 then A1, but A1's `comment_created_at` is
///   earlier) to pin the within-thread sort by `comment_created_at`,
/// - thread B carries one comment to pin the between-thread order:
///   the contract is lexicographic `thread_id`, so `PRRT_A` must
///   appear before `PRRT_B` regardless of which thread's oldest
///   comment is older. The B comment is set to an earlier timestamp
///   than thread A's oldest comment specifically so a regression that
///   reorders threads by oldest-comment timestamp would surface here
///   as an inverted assertion;
/// - one Design-PR snapshot is also persisted to pin the `pr_kind`
///   isolation: a regression that ignored the predicate would leak the
///   Design comment into the Impl materialization.
///
/// The assertion is on the parsed JSON value (not raw text) so a future
/// formatting tweak (whitespace, key order in the writer) does not
/// require touching this test, while the structural contract — which is
/// what the agent actually reads — stays pinned.
#[test]
fn materialize_review_threads_json_groups_and_orders_persisted_snapshots() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(701))?);
    }
    let issue_id = issue_id_for(&db_path, 701)?;

    let conn = bootstrap(&db_path)?;
    let snap_repo = SqliteTrustedReviewSnapshotRepository::new(conn);

    // Thread A second comment first (offset +60), then thread A first
    // comment (offset +30): out-of-order insertion that the
    // chronological sort must straighten out.
    snap_repo.insert_if_absent(&sample_new(
        issue_id,
        PrKind::Impl,
        "PRRT_A",
        "PRRC_A2",
        "reviewer-bot",
        "second on A",
        60,
    )?)?;
    snap_repo.insert_if_absent(&sample_new(
        issue_id,
        PrKind::Impl,
        "PRRT_A",
        "PRRC_A1",
        "owner-actor",
        "first on A",
        30,
    )?)?;
    // Thread B's only comment is older than thread A's oldest comment.
    // The contract is lexicographic `thread_id`, so `PRRT_A` must still
    // appear before `PRRT_B` in the materialized JSON; this row exists
    // specifically to catch a regression that ordered threads by
    // oldest-comment timestamp instead.
    snap_repo.insert_if_absent(&sample_new(
        issue_id,
        PrKind::Impl,
        "PRRT_B",
        "PRRC_B1",
        "reviewer-bot",
        "only on B",
        0,
    )?)?;
    // Design-side snapshot must NOT appear in the Impl materialization.
    snap_repo.insert_if_absent(&sample_new(
        issue_id,
        PrKind::Design,
        "PRRT_D",
        "PRRC_D1",
        "reviewer-bot",
        "design-side comment",
        45,
    )?)?;

    let snapshots = snap_repo.list_by_issue_and_pr_kind(issue_id, PrKind::Impl)?;
    assert_eq!(
        snapshots.len(),
        3,
        "list_by_issue_and_pr_kind must scope to the requested pr_kind: \
         expected 3 Impl rows, got {}",
        snapshots.len(),
    );
    assert!(
        snapshots.iter().all(|s| matches!(s.pr_kind, PrKind::Impl)),
        "every returned snapshot must match the requested pr_kind",
    );

    let bytes = materialize_review_threads_json(&snapshots)?;
    let value: Value = serde_json::from_slice(&bytes)?;

    let threads = value
        .as_array()
        .ok_or_else(|| anyhow!("review_threads.json root must be an array, got {value}"))?;
    assert_eq!(
        threads.len(),
        2,
        "two distinct thread_ids in the persisted Impl snapshots must produce two thread entries",
    );

    // Between-thread order: lexicographic `thread_id`. `PRRT_A`
    // sorts before `PRRT_B` even though thread B's only comment is
    // chronologically older — a regression to "order by oldest
    // comment" would invert the two assertions below and fail here.
    assert_eq!(
        threads[0]["thread_id"], "PRRT_A",
        "threads must be ordered by lexicographic thread_id, not by oldest comment timestamp",
    );
    assert_eq!(threads[1]["thread_id"], "PRRT_B");

    // Thread A has two comments in chronological order despite the
    // out-of-order insertion above.
    let a_comments = threads[0]["comments"].as_array().ok_or_else(|| {
        anyhow!(
            "thread entry must carry a `comments` array, got {}",
            threads[0]
        )
    })?;
    assert_eq!(a_comments.len(), 2);
    assert_eq!(
        a_comments[0]["body"], "first on A",
        "within-thread comments must be ordered by comment_created_at",
    );
    assert_eq!(a_comments[0]["author"], "owner-actor");
    assert_eq!(a_comments[1]["body"], "second on A");
    assert_eq!(a_comments[1]["author"], "reviewer-bot");

    // Thread B has its single comment intact.
    let b_comments = threads[1]["comments"].as_array().ok_or_else(|| {
        anyhow!(
            "thread entry must carry a `comments` array, got {}",
            threads[1]
        )
    })?;
    assert_eq!(b_comments.len(), 1);
    assert_eq!(b_comments[0]["author"], "reviewer-bot");
    assert_eq!(b_comments[0]["body"], "only on B");

    Ok(())
}

/// Empty persistence is the agent-runner contract's "no review threads"
/// case: `review_threads.json` for that pr_kind is the empty array, not
/// missing or `null`. Per the agent-runner doc the file may be absent
/// when there's nothing to fix, but if the materialization function is
/// called with no snapshots it must not panic and must produce a value
/// the agent can parse without surprising shape changes.
#[test]
fn materialize_review_threads_json_with_no_snapshots_is_empty_array() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(702))?);
    }
    let issue_id = issue_id_for(&db_path, 702)?;

    let conn = bootstrap(&db_path)?;
    let snap_repo = SqliteTrustedReviewSnapshotRepository::new(conn);

    let snapshots = snap_repo.list_by_issue_and_pr_kind(issue_id, PrKind::Impl)?;
    assert!(snapshots.is_empty());

    let bytes = materialize_review_threads_json(&snapshots)?;
    let value: Value = serde_json::from_slice(&bytes)?;
    assert_eq!(
        value,
        Value::Array(Vec::new()),
        "no persisted snapshots must materialize as `[]`, not `null` or a missing key",
    );

    Ok(())
}
