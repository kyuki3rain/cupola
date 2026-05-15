//! Integration test for issue #175 — the `IssueRepository` read path
//! must project `frozen_issue_labels_json` into the `Issue` domain
//! struct's `frozen_issue_labels: Vec<String>` field so Design's
//! `build_inputs_for_spawn` can render the `Labels:` section of
//! `issue.md`.
//!
//! Three rows are exercised:
//!
//! 1. A non-empty label list (`["bug","help wanted"]`) round-trips
//!    into `vec!["bug", "help wanted"]`.
//! 2. The empty list (`"[]"`) decodes to `Vec::new()`.
//! 3. Malformed JSON propagates as `Err` (fail-closed) — a regression
//!    that swallowed the error and forged an empty label list would
//!    quietly hand the agent a half-truth instead of crashing the
//!    cycle, so the read path is wired to surface the schema-invariant
//!    violation loudly.

use anyhow::Result;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
use cupola::application::port::issue_repository::IssueRepository;

type TestResult = Result<()>;

/// INSERT one `issues` row with the chosen `frozen_issue_labels_json`
/// literal so the test drives the decoder directly.
fn insert_row_with_labels_json(
    db_path: &std::path::Path,
    tracker_issue_number: u64,
    labels_json: &str,
) -> TestResult {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "INSERT INTO issues ( \
            tracker_issue_number, state, feature_name, weight, \
            init_failure_count, run_generation, ci_fix_count, \
            frozen_issue_title, frozen_issue_body, frozen_issue_labels_json, \
            created_at, updated_at \
         ) VALUES ( \
            ?1, 'Idle', ?2, 'Medium', 0, 0, 0, 't', 'b', ?3, ?4, ?4 \
         )",
        params![
            i64::try_from(tracker_issue_number)?,
            format!("issue-{tracker_issue_number}"),
            labels_json,
            "2026-01-01T00:00:00Z",
        ],
    )?;
    Ok(())
}

#[test]
fn non_empty_labels_json_round_trips_to_vec() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    insert_row_with_labels_json(&db_path, 175, "[\"bug\",\"help wanted\"]")?;

    let issue = repo
        .read_issue_for_decide(175)?
        .ok_or_else(|| anyhow::anyhow!("seeded row must round-trip"))?;
    assert_eq!(
        issue.frozen_issue_labels,
        vec!["bug".to_string(), "help wanted".to_string()],
    );
    Ok(())
}

#[test]
fn empty_labels_json_decodes_to_empty_vec() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    insert_row_with_labels_json(&db_path, 176, "[]")?;

    let issue = repo
        .read_issue_for_decide(176)?
        .ok_or_else(|| anyhow::anyhow!("seeded row must round-trip"))?;
    assert!(
        issue.frozen_issue_labels.is_empty(),
        "empty labels_json must decode to Vec::new(), got {:?}",
        issue.frozen_issue_labels,
    );
    Ok(())
}

#[test]
fn malformed_labels_json_propagates_err() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    insert_row_with_labels_json(&db_path, 177, "{not valid json}")?;

    let result = repo.read_issue_for_decide(177);
    assert!(
        result.is_err(),
        "malformed frozen_issue_labels_json must surface as Err (fail-closed), got {result:?}",
    );
    Ok(())
}
