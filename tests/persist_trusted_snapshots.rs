//! Integration test for issue #120 —
//! `application::persist::persist_trusted_snapshots`.
//!
//! Pins the Phase 5a contract from `docs/architecture/polling-loop.md`:
//! every snapshot candidate Collect produces is written through
//! `insert_if_absent`, idempotent on the unique key
//! `(issue_id, pr_kind, comment_id)`. The test goes through the
//! production [`SqliteTrustedReviewSnapshotRepository`] adapter against
//! a temp database so the assertion catches a regression in either
//! the application-layer wrapper or the SQL `INSERT OR IGNORE`
//! semantics.
//!
//! Per `docs/architecture/metadata.md`'s "Trusted review snapshots"
//! row: snapshot text is immutable once written. Re-running
//! `persist_trusted_snapshots` against an already-persisted candidate
//! (same `comment_id`, different `body`) must NOT overwrite the
//! original text — that is the property `tests/persist_trusted_snapshots.rs`
//! pins from the application layer's perspective; the adapter-level
//! version of the assertion lives in
//! `tests/trusted_review_snapshot_repository.rs`.

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteTrustedReviewSnapshotRepository, bootstrap,
};
use cupola::application::persist::persist_trusted_snapshots;
use cupola::application::port::issue_repository::IssueRepository;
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

fn count_snapshots(db_path: &std::path::Path) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM trusted_review_snapshots", [], |r| {
        r.get(0)
    })?;
    Ok(n)
}

fn read_body(
    db_path: &std::path::Path,
    issue_id: i64,
    pr_kind: &str,
    comment_id: &str,
) -> Result<String> {
    let conn = Connection::open(db_path)?;
    let body: String = conn.query_row(
        "SELECT body FROM trusted_review_snapshots \
         WHERE issue_id = ?1 AND pr_kind = ?2 AND comment_id = ?3",
        params![issue_id, pr_kind, comment_id],
        |r| r.get(0),
    )?;
    Ok(body)
}

fn fixture_timestamp() -> Result<DateTime<Utc>> {
    DateTime::<Utc>::from_timestamp(1768523400, 0)
        .ok_or_else(|| anyhow!("fixed sample timestamp must be valid"))
}

fn candidate(
    issue_id: i64,
    pr_kind: PrKind,
    comment_id: &str,
    body: &str,
) -> Result<NewTrustedReviewSnapshot> {
    Ok(NewTrustedReviewSnapshot {
        issue_id,
        pr_kind,
        thread_id: format!("PRRT_{comment_id}"),
        comment_id: comment_id.into(),
        author_login: "alice".into(),
        author_association: "MEMBER".into(),
        body: body.into(),
        comment_created_at: fixture_timestamp()?,
    })
}

#[tokio::test]
async fn persist_trusted_snapshots_writes_every_candidate_in_order() -> TestResult {
    // Primary verification: each candidate goes through
    // `insert_if_absent` and lands as a row in the table. Mixing
    // `Design` and `Impl` candidates pins that the loop does not
    // accidentally project to one PR kind.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let issue_repo = SqliteIssueRepository::new(bootstrap(&db_path)?);
        issue_repo.insert_idle_if_absent(&ready_record(401))?;
    }
    let issue_id = issue_id_for(&db_path, 401)?;

    let snap_repo = SqliteTrustedReviewSnapshotRepository::new(bootstrap(&db_path)?);

    let candidates = vec![
        candidate(issue_id, PrKind::Design, "PRRC_D1", "design first")?,
        candidate(issue_id, PrKind::Design, "PRRC_D2", "design second")?,
        candidate(issue_id, PrKind::Impl, "PRRC_I1", "impl first")?,
    ];

    persist_trusted_snapshots(&snap_repo, &candidates).await?;

    assert_eq!(
        count_snapshots(&db_path)?,
        3,
        "every candidate must produce one row",
    );
    assert_eq!(
        read_body(&db_path, issue_id, "Design", "PRRC_D1")?,
        "design first",
    );
    assert_eq!(
        read_body(&db_path, issue_id, "Design", "PRRC_D2")?,
        "design second",
    );
    assert_eq!(
        read_body(&db_path, issue_id, "Impl", "PRRC_I1")?,
        "impl first",
    );

    Ok(())
}

#[tokio::test]
async fn persist_trusted_snapshots_is_idempotent_on_re_observation() -> TestResult {
    // Primary acceptance criterion from the issue body:
    // `insert_if_absent` idempotency — re-observing the same comment
    // must not overwrite the previously persisted body. Routes
    // through the application-layer wrapper so the test surfaces a
    // regression where `persist_trusted_snapshots` started doing an
    // explicit "delete-then-insert" that bypasses the unique-key
    // short-circuit in the SQL adapter.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let issue_repo = SqliteIssueRepository::new(bootstrap(&db_path)?);
        issue_repo.insert_idle_if_absent(&ready_record(402))?;
    }
    let issue_id = issue_id_for(&db_path, 402)?;

    let snap_repo = SqliteTrustedReviewSnapshotRepository::new(bootstrap(&db_path)?);

    // First observation: commit the original body.
    let original = vec![candidate(
        issue_id,
        PrKind::Design,
        "PRRC_DUP",
        "original body",
    )?];
    persist_trusted_snapshots(&snap_repo, &original).await?;

    // Second observation: same `(issue_id, pr_kind, comment_id)`, different body.
    // `insert_if_absent` must short-circuit and leave the original
    // body untouched.
    let second = vec![candidate(
        issue_id,
        PrKind::Design,
        "PRRC_DUP",
        "MUTATED body",
    )?];
    persist_trusted_snapshots(&snap_repo, &second).await?;

    assert_eq!(
        count_snapshots(&db_path)?,
        1,
        "duplicate (issue_id, pr_kind, comment_id) must not produce a second row",
    );
    assert_eq!(
        read_body(&db_path, issue_id, "Design", "PRRC_DUP")?,
        "original body",
        "snapshot text is immutable once written; the second observation must NOT \
         overwrite the originally persisted body",
    );

    Ok(())
}

#[tokio::test]
async fn persist_trusted_snapshots_skips_when_candidates_are_empty() -> TestResult {
    // The cycle calls `persist_trusted_snapshots` unconditionally,
    // even on cycles with zero trusted comments. The empty-slice
    // case must be a clean no-op (no `Err`, no rows written).
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let snap_repo = SqliteTrustedReviewSnapshotRepository::new(bootstrap(&db_path)?);

    persist_trusted_snapshots(&snap_repo, &[]).await?;

    assert_eq!(
        count_snapshots(&db_path)?,
        0,
        "empty candidate slice must not produce any rows",
    );
    Ok(())
}

#[tokio::test]
async fn persist_trusted_snapshots_propagates_err_from_underlying_repo() -> TestResult {
    // The fail-closed boundary: a snapshot persist failure must be
    // surfaced as `Err` so the cycle wiring above can abort Execute
    // for the affected issue per `polling-loop.md`'s "If either
    // write fails for an issue, Execute is skipped for that issue
    // this cycle". The simplest production-shape failure is the FK
    // violation (`issue_id` does not reference an existing
    // `issues.id`) — pinned to a value the adapter will reject so
    // the test does not need a custom fault-injection fake.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let snap_repo = SqliteTrustedReviewSnapshotRepository::new(bootstrap(&db_path)?);

    let orphan = vec![candidate(9999, PrKind::Design, "PRRC_ORPHAN", "no parent")?];

    let result = persist_trusted_snapshots(&snap_repo, &orphan).await;
    assert!(
        result.is_err(),
        "FK violation against the parent issue must surface as Err so the cycle aborts \
         the affected issue's Execute leg per the fail-closed rule",
    );

    assert_eq!(
        count_snapshots(&db_path)?,
        0,
        "no snapshot row must persist when the FK constraint rejects the INSERT",
    );

    Ok(())
}
