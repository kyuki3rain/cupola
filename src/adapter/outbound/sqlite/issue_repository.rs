//! SQLite-backed [`IssueRepository`] implementation for the `issues` table.
//!
//! T2.3 only exercises the Discover insert path. Reads, state updates, and
//! metadata writes will be added in T2.5 / T3.* as the corresponding use
//! cases land.

use std::sync::Mutex;

use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use rusqlite::{Connection, params};

use crate::application::port::issue_repository::IssueRepository;
use crate::domain::task_weight::TaskWeight;
use crate::domain::tracker::OpenIssueRecord;

/// Default weight when the discovered issue carries no `weight:*` label.
/// Documented in `docs/architecture/polling-loop.md` as
/// `issue.weight.unwrap_or(Medium)`.
const DEFAULT_WEIGHT: TaskWeight = TaskWeight::Medium;

/// Initial workflow state for every newly discovered ready issue. Stored as
/// the textual variant tag so it round-trips with later `serde`-based reads.
const INITIAL_STATE: &str = "Idle";

pub struct SqliteIssueRepository {
    conn: Mutex<Connection>,
}

impl SqliteIssueRepository {
    pub fn new(conn: Connection) -> Self {
        Self {
            conn: Mutex::new(conn),
        }
    }
}

impl IssueRepository for SqliteIssueRepository {
    fn insert_idle_if_absent(&self, record: &OpenIssueRecord) -> Result<bool> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(record.issue_number).with_context(|| {
            format!(
                "tracker issue number {} does not fit in i64",
                record.issue_number
            )
        })?;
        let feature_name = format!("issue-{}", record.issue_number);
        let weight = record.weight.unwrap_or(DEFAULT_WEIGHT);
        let labels_json =
            serde_json::to_string(&record.labels).context("serializing issue labels to JSON")?;
        let now = Utc::now().to_rfc3339();

        let rows = conn
            .execute(
                "INSERT INTO issues (\
                    tracker_issue_number,\
                    state,\
                    feature_name,\
                    weight,\
                    frozen_issue_title,\
                    frozen_issue_body,\
                    frozen_issue_labels_json,\
                    created_at,\
                    updated_at\
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8) \
                 ON CONFLICT(tracker_issue_number) DO NOTHING",
                params![
                    issue_number,
                    INITIAL_STATE,
                    feature_name,
                    weight.as_str(),
                    record.title,
                    record.body,
                    labels_json,
                    now,
                ],
            )
            .with_context(|| {
                format!(
                    "inserting Idle issue row for tracker issue #{}",
                    record.issue_number
                )
            })?;

        Ok(rows > 0)
    }
}
