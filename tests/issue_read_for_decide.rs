//! Integration test for issue #115 `IssueRepository::read_issue_for_decide`.
//!
//! Per `docs/architecture/data-model.md`, `Issue` has 15 columns. The
//! Decide phase reads a strict subset of them: `state`,
//! `tracker_issue_number`, `worktree_path`, `init_failure_count`,
//! `last_init_error`, `run_generation`, `feature_name`, `ci_fix_count`,
//! `frozen_issue_title`, `frozen_issue_body`. Issue #115 introduces
//! `read_issue_for_decide` as the SQLite read path that builds the
//! widened `Issue` domain struct from one persisted row, projecting
//! every Decide-input column.
//!
//! The test seeds one row whose every decode-relevant column carries a
//! distinguishable, non-default value:
//!
//! - `state = "DesignRunning"` so the textual variant tag exercises
//!   the `State::from_persisted` round-trip rather than the trivial
//!   `Idle` literal Discover writes.
//! - `worktree_path = Some("/tmp/wt")` — a `Some` value pinning the
//!   `Option<String>` decoding (the `None` half is implicit in the
//!   missing-row branch covered by `returns_none_when_absent`).
//! - `init_failure_count = 4` so a regression that hard-coded `0`
//!   would fail loudly.
//! - `last_init_error = Some("previous boom")` so the `Option<String>`
//!   decoding is exercised on a non-default value.
//! - `run_generation = 3` so a regression that defaulted the column
//!   would fail. The reset-driven generation fence depends on this.
//! - `ci_fix_count = 2` so the `decide_impl_review_waiting` row that
//!   reads it sees the right starting count.
//! - `frozen_issue_title` / `frozen_issue_body` carry distinguishable
//!   strings so a regression that swapped the column order would
//!   produce a body where the title belongs (or vice versa).
//!
//! `feature_name` is overridden to a non-Discover-default ("custom-feat")
//! so a regression that hard-coded `format!("issue-{N}")` would fail.
//!
//! The full-row INSERT is performed against the live schema. A second
//! test asserts the missing-row case maps to `Ok(None)` rather than
//! `Err`, matching how the application layer distinguishes "no such
//! issue" from a database-level failure.

use anyhow::Result;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
use cupola::application::port::issue_repository::IssueRepository;
use cupola::domain::state::State;

type TestResult = Result<()>;

const TRACKER_ISSUE_NUMBER: u64 = 115;

/// INSERT one fully-populated `issues` row. The repository's own
/// `insert_idle_if_absent` writes only Discover-time defaults, so the
/// test goes through the raw connection to plant non-default values
/// for every Decide-input column.
fn insert_full_issue_row(db_path: &std::path::Path) -> TestResult {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "INSERT INTO issues ( \
            tracker_issue_number, state, feature_name, weight, \
            worktree_path, init_failure_count, last_init_error, \
            run_generation, ci_fix_count, \
            frozen_issue_title, frozen_issue_body, frozen_issue_labels_json, \
            created_at, updated_at \
         ) VALUES ( \
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13 \
         )",
        params![
            i64::try_from(TRACKER_ISSUE_NUMBER)?,
            "DesignRunning",
            "custom-feat",
            "Heavy",
            "/tmp/wt",
            4i64,
            "previous boom",
            3i64,
            2i64,
            "frozen title",
            "frozen body",
            "[\"ready\"]",
            "2026-01-01T00:00:00Z",
        ],
    )?;
    Ok(())
}

/// Primary verification: every Decide-input column round-trips through
/// the live SQLite schema.
#[test]
fn read_issue_for_decide_returns_full_projection() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    insert_full_issue_row(&db_path)?;

    let issue = repo
        .read_issue_for_decide(TRACKER_ISSUE_NUMBER)?
        .ok_or_else(|| {
            anyhow::anyhow!("seeded row must round-trip through read_issue_for_decide")
        })?;

    assert_eq!(issue.tracker_issue_number, TRACKER_ISSUE_NUMBER);
    assert_eq!(issue.state, State::DesignRunning);
    assert_eq!(issue.worktree_path.as_deref(), Some("/tmp/wt"));
    assert_eq!(issue.init_failure_count, 4);
    assert_eq!(issue.last_init_error.as_deref(), Some("previous boom"));
    assert_eq!(issue.run_generation, 3);
    assert_eq!(issue.feature_name, "custom-feat");
    assert_eq!(issue.ci_fix_count, 2);
    assert_eq!(issue.frozen_issue_title, "frozen title");
    assert_eq!(issue.frozen_issue_body, "frozen body");
    assert_eq!(issue.frozen_issue_labels, vec!["ready".to_string()]);

    Ok(())
}

/// A missing row must surface as `Ok(None)`, not `Err`. The application
/// layer relies on this branching to distinguish "no such issue" (e.g.
/// before Discover has seen it) from a database-level failure.
#[test]
fn read_issue_for_decide_returns_none_when_absent() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    let result = repo.read_issue_for_decide(9999)?;
    assert!(
        result.is_none(),
        "missing row must collapse to Ok(None), got {result:?}",
    );

    Ok(())
}

/// An `Idle` row planted via `insert_idle_if_absent` must decode with
/// the Discover-time defaults: `worktree_path = None`,
/// `init_failure_count = 0`, `last_init_error = None`,
/// `run_generation = 0`, `ci_fix_count = 0`. The frozen title / body
/// snapshots come from the `OpenIssueRecord`, so they round-trip the
/// non-empty values Discover wrote. This complements the full-row test
/// by pinning the defaults the production write path produces — a
/// regression that defaulted a column to a non-zero value during INSERT
/// would surface here, not as a downstream Decide misroute.
#[test]
fn read_issue_for_decide_decodes_discover_defaults() -> TestResult {
    use cupola::domain::task_weight::TaskWeight;
    use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    let record = OpenIssueRecord {
        issue_number: 200,
        title: "discover title".into(),
        body: "discover body".into(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    };
    let inserted = repo.insert_idle_if_absent(&record)?;
    assert!(
        inserted,
        "test precondition: Discover must seed a fresh row"
    );

    let issue = repo
        .read_issue_for_decide(200)?
        .ok_or_else(|| anyhow::anyhow!("Discover-seeded row must round-trip"))?;

    assert_eq!(issue.tracker_issue_number, 200);
    assert_eq!(issue.state, State::Idle);
    assert_eq!(issue.worktree_path, None);
    assert_eq!(issue.init_failure_count, 0);
    assert_eq!(issue.last_init_error, None);
    assert_eq!(issue.run_generation, 0);
    assert_eq!(issue.feature_name, "issue-200");
    assert_eq!(issue.ci_fix_count, 0);
    assert_eq!(issue.frozen_issue_title, "discover title");
    assert_eq!(issue.frozen_issue_body, "discover body");
    assert_eq!(issue.frozen_issue_labels, vec![READY_LABEL.to_string()]);

    Ok(())
}
