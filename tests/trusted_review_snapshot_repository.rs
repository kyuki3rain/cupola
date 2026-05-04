//! Integration test for T7.1 `Trusted review snapshot table`.
//!
//! Primary verification per `docs/tasks.md` (T7.1) and the issue body:
//! `Integration` with temp SQLite.
//!
//! `docs/architecture/data-model.md` defines the `trusted_review_snapshots`
//! row and `docs/architecture/metadata.md` names Persist as the sole writer
//! with `INSERT OR IGNORE` semantics on `(issue_id, pr_kind, comment_id)`:
//!
//! > Re-observation may append newly trusted comments, but it must not
//! > overwrite the text of an already snapshotted `comment_id`.
//!
//! T7.1 lays down the schema and the single write surface Persist needs:
//! [`TrustedReviewSnapshotRepository::insert_if_absent`]. Read paths are
//! deferred to the slices that consume them — Collect's "already
//! snapshotted" filter and T7.3's input materialization — so this test
//! verifies persistence by reading the table directly with raw SQL, the
//! same pattern `frozen_issue_payload.rs` uses for its own write-once
//! invariant.

use anyhow::{Result, anyhow};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteTrustedReviewSnapshotRepository, bootstrap,
};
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

/// Read every column of the snapshot row keyed by
/// `(issue_id, pr_kind, comment_id)`. Mirrors `frozen_issue_payload.rs`
/// — the read path that consumes this table is owned by future slices
/// (Collect's "already snapshotted" filter and T7.3 input materialization),
/// so the integration test goes through raw SQL rather than introducing a
/// repository read surface this slice does not need.
struct SnapshotRow {
    issue_id: i64,
    pr_kind: String,
    thread_id: String,
    comment_id: String,
    author_login: String,
    author_association: String,
    body: String,
    comment_created_at: DateTime<Utc>,
    trusted_at: DateTime<Utc>,
}

fn read_snapshot(
    db_path: &std::path::Path,
    issue_id: i64,
    pr_kind: &str,
    comment_id: &str,
) -> Result<SnapshotRow> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT issue_id, pr_kind, thread_id, comment_id, author_login, \
                author_association, body, comment_created_at, trusted_at \
         FROM trusted_review_snapshots \
         WHERE issue_id = ?1 AND pr_kind = ?2 AND comment_id = ?3",
        params![issue_id, pr_kind, comment_id],
        |r| {
            let comment_created_at: String = r.get(7)?;
            let trusted_at: String = r.get(8)?;
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                comment_created_at,
                trusted_at,
            ))
        },
    )?;
    let comment_created_at = DateTime::parse_from_rfc3339(&row.7)
        .map_err(|e| anyhow!("invalid comment_created_at: {e}"))?
        .with_timezone(&Utc);
    let trusted_at = DateTime::parse_from_rfc3339(&row.8)
        .map_err(|e| anyhow!("invalid trusted_at: {e}"))?
        .with_timezone(&Utc);
    Ok(SnapshotRow {
        issue_id: row.0,
        pr_kind: row.1,
        thread_id: row.2,
        comment_id: row.3,
        author_login: row.4,
        author_association: row.5,
        body: row.6,
        comment_created_at,
        trusted_at,
    })
}

fn count_snapshots(db_path: &std::path::Path) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM trusted_review_snapshots", [], |r| {
        r.get(0)
    })?;
    Ok(n)
}

/// Fixed past timestamp used for the round-trip assertions. Built from
/// a Unix epoch second count rather than `Utc.with_ymd_and_hms(...)` so
/// the constructor returns `Option<DateTime<Utc>>` once and we can
/// surface a `None` as a test failure via `?`, keeping clear of clippy's
/// repo-wide `unwrap_used = "deny"` / `expect_used = "deny"` lints.
///
/// 1768523400 = 2026-01-15T12:30:00Z.
const COMMENT_CREATED_AT_SECS: i64 = 1768523400;

fn sample_new(
    issue_id: i64,
    pr_kind: PrKind,
    thread_id: &str,
    comment_id: &str,
    body: &str,
) -> Result<NewTrustedReviewSnapshot> {
    let comment_created_at = DateTime::<Utc>::from_timestamp(COMMENT_CREATED_AT_SECS, 0)
        .ok_or_else(|| anyhow!("fixed sample timestamp must be valid"))?;
    Ok(NewTrustedReviewSnapshot {
        issue_id,
        pr_kind,
        thread_id: thread_id.to_string(),
        comment_id: comment_id.to_string(),
        author_login: "reviewer-bot".to_string(),
        author_association: "Member".to_string(),
        body: body.to_string(),
        comment_created_at,
    })
}

/// Primary T7.1 verification. A first-time `insert_if_absent` must persist
/// every column declared in `docs/architecture/data-model.md`'s "Trusted
/// review snapshots" table and stamp `trusted_at` from the adapter clock.
/// A regression that mis-ordered the parameter binding (e.g. swapped
/// `author_login` and `author_association`, both `TEXT NOT NULL`) would
/// silently pass a `Some(...)`-shape check; the explicit per-column
/// equality below rules that out.
#[test]
fn insert_if_absent_persists_full_row_on_first_observation() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(101))?);
    }
    let issue_id = issue_id_for(&db_path, 101)?;

    let conn = bootstrap(&db_path)?;
    let snap_repo = SqliteTrustedReviewSnapshotRepository::new(conn);

    let new = sample_new(issue_id, PrKind::Design, "PRRT_1", "PRRC_1", "looks good")?;

    let before_insert = Utc::now();
    let inserted = snap_repo.insert_if_absent(&new)?;
    let after_insert = Utc::now();

    assert!(
        inserted,
        "insert_if_absent must report true on a brand-new (issue_id, pr_kind, comment_id)",
    );

    let stored = read_snapshot(&db_path, issue_id, "Design", "PRRC_1")?;
    assert_eq!(stored.issue_id, issue_id);
    assert_eq!(stored.pr_kind, "Design");
    assert_eq!(stored.thread_id, "PRRT_1");
    assert_eq!(stored.comment_id, "PRRC_1");
    assert_eq!(stored.author_login, "reviewer-bot");
    assert_eq!(stored.author_association, "Member");
    assert_eq!(stored.body, "looks good");
    assert_eq!(stored.comment_created_at, new.comment_created_at);
    assert!(
        stored.trusted_at >= before_insert && stored.trusted_at <= after_insert,
        "trusted_at must be stamped from the adapter clock during INSERT: \
         expected within [{before_insert}, {after_insert}], got {}",
        stored.trusted_at,
    );

    Ok(())
}

/// `(issue_id, pr_kind, comment_id)` must be unique and a re-observation
/// of the same comment_id must not overwrite the previously stored body.
/// Per `docs/architecture/data-model.md`:
///
/// > Re-observation may append newly trusted comments, but it must not
/// > overwrite the text of an already snapshotted `comment_id`.
///
/// Per `docs/architecture/metadata.md`:
///
/// > UPDATE existing row | never | snapshot text is immutable once
/// > written
///
/// A regression that used `INSERT OR REPLACE` instead of `INSERT OR
/// IGNORE` (or a trigger that touched `body` on conflict) would let the
/// second body win — the assertion against `original body` rules that
/// out.
#[test]
fn insert_if_absent_is_idempotent_and_preserves_original_body() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(202))?);
    }
    let issue_id = issue_id_for(&db_path, 202)?;

    let conn = bootstrap(&db_path)?;
    let snap_repo = SqliteTrustedReviewSnapshotRepository::new(conn);

    let original = sample_new(issue_id, PrKind::Impl, "PRRT_2", "PRRC_2", "original body")?;
    assert!(snap_repo.insert_if_absent(&original)?);

    // Same (issue_id, pr_kind, comment_id), different body / author / thread.
    let mut second = sample_new(issue_id, PrKind::Impl, "PRRT_2", "PRRC_2", "MUTATED body")?;
    second.author_login = "different-actor".to_string();
    second.author_association = "Owner".to_string();

    let inserted = snap_repo.insert_if_absent(&second)?;
    assert!(
        !inserted,
        "second insert with the same (issue_id, pr_kind, comment_id) must report false",
    );

    let stored = read_snapshot(&db_path, issue_id, "Impl", "PRRC_2")?;
    assert_eq!(
        stored.body, "original body",
        "body must remain the originally persisted text — INSERT OR IGNORE, not REPLACE",
    );
    assert_eq!(
        stored.author_login, "reviewer-bot",
        "author_login must not be overwritten on duplicate insert",
    );
    assert_eq!(
        stored.author_association, "Member",
        "author_association must not be overwritten on duplicate insert",
    );
    assert_eq!(
        count_snapshots(&db_path)?,
        1,
        "duplicate insert must not produce a second row",
    );

    Ok(())
}

/// The unique key is `(issue_id, pr_kind, comment_id)`. The same
/// `comment_id` value (which a tracker may reuse across PRs) must coexist
/// when it belongs to a different `pr_kind` for the same issue. A
/// regression that scoped uniqueness to `(issue_id, comment_id)` only
/// would silently drop the second row.
#[test]
fn insert_if_absent_treats_pr_kind_as_part_of_unique_key() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(303))?);
    }
    let issue_id = issue_id_for(&db_path, 303)?;

    let conn = bootstrap(&db_path)?;
    let snap_repo = SqliteTrustedReviewSnapshotRepository::new(conn);

    let design = sample_new(issue_id, PrKind::Design, "PRRT_D", "PRRC_X", "design body")?;
    let impl_ = sample_new(issue_id, PrKind::Impl, "PRRT_I", "PRRC_X", "impl body")?;

    assert!(snap_repo.insert_if_absent(&design)?);
    assert!(
        snap_repo.insert_if_absent(&impl_)?,
        "same comment_id under a different pr_kind must be a fresh row",
    );

    assert_eq!(count_snapshots(&db_path)?, 2);

    let design_row = read_snapshot(&db_path, issue_id, "Design", "PRRC_X")?;
    let impl_row = read_snapshot(&db_path, issue_id, "Impl", "PRRC_X")?;
    assert_eq!(design_row.body, "design body");
    assert_eq!(impl_row.body, "impl body");

    Ok(())
}

/// `trusted_review_snapshots.issue_id REFERENCES issues(id)` is enforced
/// because `bootstrap` enables `PRAGMA foreign_keys = ON`. Mirroring the
/// process_runs guard test: a regression that dropped the FK declaration
/// would let orphan snapshot rows accumulate against deleted / never-seen
/// issues and silently mis-route input materialization later. Pinning the
/// FK contract here surfaces such a regression as a failing test, not as
/// quietly inserted orphans.
#[test]
fn insert_if_absent_rejects_unknown_issue_id() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let conn = bootstrap(&db_path)?;
    let snap_repo = SqliteTrustedReviewSnapshotRepository::new(conn);

    let new = sample_new(9999, PrKind::Design, "PRRT_O", "PRRC_O", "orphan body")?;
    let result = snap_repo.insert_if_absent(&new);
    assert!(
        result.is_err(),
        "FK to issues(id) must reject orphan trusted_review_snapshots INSERTs",
    );

    assert_eq!(
        count_snapshots(&db_path)?,
        0,
        "no row must persist when the FK constraint rejects the INSERT",
    );

    Ok(())
}
