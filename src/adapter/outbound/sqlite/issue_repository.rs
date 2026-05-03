//! SQLite-backed [`IssueRepository`] implementation for the `issues` table.
//!
//! T2.3 added the Discover insert path; T2.5 adds the read path for the
//! `cupola status` active-issue table. Further state updates and metadata
//! writes will be layered in by T3.* as the corresponding use cases land.

use std::sync::Mutex;

use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use rusqlite::{Connection, params};

use crate::application::port::issue_repository::{ActiveIssueRow, IssueRepository, KnownIssueRef};
use crate::domain::task_weight::TaskWeight;
use crate::domain::tracker::OpenIssueRecord;

/// Workflow states that count as active per `docs/architecture/state-machine.md`.
/// The list is duplicated as a SQL `IN` clause inside [`SqliteIssueRepository::list_active_issues`];
/// keeping the canonical Rust slice here documents intent and makes the SQL
/// rebuild trivial when later slices grow the set.
const ACTIVE_STATES: &[&str] = &[
    "Idle",
    "DesignRunning",
    "DesignReviewWaiting",
    "DesignFixing",
    "ImplementationRunning",
    "ImplementationReviewWaiting",
    "ImplementationFixing",
];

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

    fn list_active_issues(&self) -> Result<Vec<ActiveIssueRow>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        // The `IN` placeholder list is built dynamically so the canonical
        // active-state list lives in one place (`ACTIVE_STATES`) and the SQL
        // grows automatically when new states are added.
        let placeholders = (1..=ACTIVE_STATES.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT tracker_issue_number, state FROM issues \
             WHERE state IN ({placeholders}) \
             ORDER BY tracker_issue_number ASC",
        );

        let mut stmt = conn
            .prepare(&sql)
            .context("preparing list_active_issues query")?;
        let mapped = stmt
            .query_map(rusqlite::params_from_iter(ACTIVE_STATES.iter()), |row| {
                let issue_number: i64 = row.get(0)?;
                let state: String = row.get(1)?;
                Ok((issue_number, state))
            })
            .context("executing list_active_issues query")?;

        let mut out = Vec::new();
        for row in mapped {
            let (issue_number, state) = row.context("reading active issue row")?;
            let tracker_issue_number = u64::try_from(issue_number).with_context(|| {
                format!("tracker_issue_number {issue_number} does not fit in u64")
            })?;
            out.push(ActiveIssueRow {
                tracker_issue_number,
                state,
            });
        }
        Ok(out)
    }

    fn list_known_issues(&self) -> Result<Vec<KnownIssueRef>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let mut stmt = conn
            .prepare(
                "SELECT tracker_issue_number, state FROM issues \
                 ORDER BY tracker_issue_number ASC",
            )
            .context("preparing list_known_issues query")?;
        let mapped = stmt
            .query_map([], |row| {
                let issue_number: i64 = row.get(0)?;
                let state: String = row.get(1)?;
                Ok((issue_number, state))
            })
            .context("executing list_known_issues query")?;

        let mut out = Vec::new();
        for row in mapped {
            let (issue_number, state) = row.context("reading known issue row")?;
            let tracker_issue_number = u64::try_from(issue_number).with_context(|| {
                format!("tracker_issue_number {issue_number} does not fit in u64")
            })?;
            out.push(KnownIssueRef {
                tracker_issue_number,
                state,
            });
        }
        Ok(out)
    }
}
