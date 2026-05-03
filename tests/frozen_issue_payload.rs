//! Integration tests for `T2.4 Frozen issue payload persistence`.
//!
//! Two related invariants are documented separately in
//! `docs/architecture/metadata.md` but are both owned exclusively by
//! Discover, so they are pinned together here:
//!
//! - **Frozen issue payload — write-once for the row lifetime**: the
//!   `frozen issue payload` section names `frozen_issue_title`,
//!   `frozen_issue_body`, and `frozen_issue_labels_json` as Discover-owned
//!   first-insert-only fields that must not be overwritten on later cycles.
//! - **Discovery-time weight**: the `weight` section gives Discover the
//!   `INSERT` slot with no MVP `UPDATE` owner (a future weight-refresh
//!   policy is reserved but unused). In practice the column is therefore
//!   also fixed at first insert in the MVP, even though it is not part of
//!   the formal write-once contract above.
//!
//! Together these properties let later slices (T2.5, T3.*) read both the
//! frozen agent-input fields and the control-plane weight without worrying
//! about Discover mutating them on subsequent cycles.

use anyhow::{Result, anyhow};
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
use cupola::application::discover;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::OpenIssueRecord;

type TestResult = Result<()>;

fn discovery_record(
    issue_number: u64,
    title: &str,
    body: &str,
    labels: Vec<String>,
    weight: Option<TaskWeight>,
) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number,
        title: title.to_string(),
        body: body.to_string(),
        labels,
        weight,
        has_ready_label: true,
    }
}

struct FrozenPayload {
    weight: String,
    title: String,
    body: String,
    labels_json: String,
}

fn read_frozen_payload(db_path: &std::path::Path, issue_number: u64) -> Result<FrozenPayload> {
    let issue_number = i64::try_from(issue_number)
        .map_err(|_| anyhow!("issue number {issue_number} does not fit i64"))?;
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT weight, frozen_issue_title, frozen_issue_body, frozen_issue_labels_json \
         FROM issues WHERE tracker_issue_number = ?1",
        params![issue_number],
        |row| {
            Ok(FrozenPayload {
                weight: row.get(0)?,
                title: row.get(1)?,
                body: row.get(2)?,
                labels_json: row.get(3)?,
            })
        },
    )?;
    Ok(row)
}

#[test]
fn first_insert_persists_discovery_time_title_body_labels_and_weight() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola").join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    let labels = vec![
        "agent:ready".to_string(),
        "weight:heavy".to_string(),
        "kind:feature".to_string(),
    ];
    let record = discovery_record(
        101,
        "Original title",
        "Original body",
        labels.clone(),
        Some(TaskWeight::Heavy),
    );

    let inserted = discover::insert_new_ready_issues(&repo, std::slice::from_ref(&record))?;
    assert_eq!(inserted, 1, "the first discovery must insert one row");

    let stored = read_frozen_payload(&db_path, 101)?;
    assert_eq!(stored.title, "Original title");
    assert_eq!(stored.body, "Original body");
    assert_eq!(stored.weight, TaskWeight::Heavy.as_str());
    let stored_labels: Vec<String> = serde_json::from_str(&stored.labels_json)?;
    assert_eq!(stored_labels, labels);
    Ok(())
}

#[test]
fn rediscovery_does_not_overwrite_frozen_payload_or_weight() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola").join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    let original_labels = vec!["agent:ready".to_string(), "weight:light".to_string()];
    let original = discovery_record(
        202,
        "Original title",
        "Original body",
        original_labels.clone(),
        Some(TaskWeight::Light),
    );

    assert!(
        repo.insert_idle_if_absent(&original)?,
        "the first cycle must report a fresh insert",
    );

    let mutated = discovery_record(
        202,
        "EDITED title",
        "EDITED body",
        vec!["agent:ready".to_string(), "weight:heavy".to_string()],
        Some(TaskWeight::Heavy),
    );

    assert!(
        !repo.insert_idle_if_absent(&mutated)?,
        "re-discovering a known issue must not report a fresh insert",
    );

    let stored = read_frozen_payload(&db_path, 202)?;
    assert_eq!(
        stored.title, "Original title",
        "frozen_issue_title is write-once",
    );
    assert_eq!(
        stored.body, "Original body",
        "frozen_issue_body is write-once",
    );
    assert_eq!(
        stored.weight,
        TaskWeight::Light.as_str(),
        "discovery-time weight is set once on first insert",
    );
    let stored_labels: Vec<String> = serde_json::from_str(&stored.labels_json)?;
    assert_eq!(
        stored_labels, original_labels,
        "frozen_issue_labels_json is write-once",
    );
    Ok(())
}

#[test]
fn first_insert_uses_default_weight_when_record_has_none() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola").join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    let record = discovery_record(
        303,
        "Unweighted issue",
        "",
        vec!["agent:ready".to_string()],
        None,
    );

    let inserted = discover::insert_new_ready_issues(&repo, std::slice::from_ref(&record))?;
    assert_eq!(inserted, 1);

    let stored = read_frozen_payload(&db_path, 303)?;
    assert_eq!(
        stored.weight,
        TaskWeight::Medium.as_str(),
        "absent discovery-time weight resolves to the documented default",
    );
    Ok(())
}
