//! SQLite-backed [`IssueRepository`] implementation for the `issues` table.
//!
//! T2.3 added the Discover insert path; T2.5 adds the read path for the
//! `cupola status` active-issue table. T4.4 added the Execute-owned
//! init-success write; T4.5 adds its symmetric failure-side counterpart.
//! T4.6 adds `update_state`, the Persist-owned write that applies
//! `Decision.next_state` to a row and is what makes the retry-exhausted
//! `Idle -> Paused` transition observably persisted. Further state updates
//! and metadata writes will be layered in by later slices as the
//! corresponding use cases land.

use std::path::Path;
use std::sync::Mutex;

use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, params};

use crate::application::port::issue_repository::{ActiveIssueRow, IssueRepository, KnownIssueRef};
use crate::domain::state::State;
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

    fn record_init_success(&self, tracker_issue_number: u64, worktree_path: &Path) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;
        // SQLite stores TEXT as UTF-8, so the persisted `worktree_path` is
        // constrained to UTF-8 by this column's encoding — even though Unix
        // paths are arbitrary bytes at the OS level and may legitimately be
        // non-UTF-8. We route the conversion through `to_str()` and surface
        // a real error rather than silently lossy-converting so a future
        // regression that synthesises a non-UTF-8 worktree path surfaces
        // here, not as a mojibake row that downstream `cupola status` would
        // render incorrectly.
        let worktree_path_str = worktree_path.to_str().ok_or_else(|| {
            anyhow!(
                "worktree_path {} is not valid UTF-8 and cannot be persisted as TEXT",
                worktree_path.display(),
            )
        })?;
        let now = Utc::now().to_rfc3339();

        // The three writes share one UPDATE so a partial success cannot
        // leave the row in a state where Decide sees `worktree_path`
        // populated but the failure footprint still in place. RETURNING is
        // avoided to keep the SQL portable across the rusqlite versions
        // pinned today; the row-count check below provides the same "row
        // existed" guard.
        let updated = conn
            .execute(
                "UPDATE issues SET \
                    worktree_path = ?1, \
                    init_failure_count = 0, \
                    last_init_error = NULL, \
                    updated_at = ?2 \
                 WHERE tracker_issue_number = ?3",
                params![worktree_path_str, now, issue_number],
            )
            .with_context(|| {
                format!("recording init success for tracker issue #{tracker_issue_number}",)
            })?;

        if updated == 0 {
            // Reaching this branch means Execute fired against an issue
            // number that has no persisted row — i.e. the orchestrator
            // raced ahead of Discover, or the row was deleted under us.
            // Surface it loudly rather than silently swallowing the write
            // so the regression is caught at the integration boundary,
            // not weeks later when a smart-route row mis-classifies an
            // unknown issue.
            return Err(anyhow!(
                "no issues row found for tracker issue #{tracker_issue_number}; \
                 cannot record init success",
            ));
        }
        Ok(())
    }

    fn record_init_failure(&self, tracker_issue_number: u64, error_message: &str) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;
        let now = Utc::now().to_rfc3339();

        // Both writes share one UPDATE so a partial success cannot leave
        // the row with the counter bumped but the error string still
        // pointing at a stale previous attempt. The increment is computed
        // in SQL (`init_failure_count + 1`) rather than in application
        // code so a concurrent cycle that read-then-wrote could not lose
        // an increment — even though the single-writer SQLite rule makes
        // that race unreachable in the current daemon, this keeps the
        // statement self-consistent under future concurrency relaxations.
        let updated = conn
            .execute(
                "UPDATE issues SET \
                    init_failure_count = init_failure_count + 1, \
                    last_init_error = ?1, \
                    updated_at = ?2 \
                 WHERE tracker_issue_number = ?3",
                params![error_message, now, issue_number],
            )
            .with_context(|| {
                format!("recording init failure for tracker issue #{tracker_issue_number}",)
            })?;

        if updated == 0 {
            // Same rationale as `record_init_success`: an empty UPDATE
            // here means Execute fired against an issue number with no
            // persisted row. Surface it loudly so the regression is
            // caught at the integration boundary, not weeks later when a
            // smart-route row mis-classifies an unknown issue.
            return Err(anyhow!(
                "no issues row found for tracker issue #{tracker_issue_number}; \
                 cannot record init failure",
            ));
        }
        Ok(())
    }

    fn update_state(&self, tracker_issue_number: u64, state: State) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;
        let now = Utc::now().to_rfc3339();

        // The persisted vocabulary comes from `State::as_str` so this
        // write agrees with Discover's INSERT (which writes the same
        // textual variant tag) and so SQLite never sees a string that
        // could not round-trip back through the typed enum. A future
        // `serde`-based read path on top of the same `state` column will
        // therefore not need a translation table.
        let updated = conn
            .execute(
                "UPDATE issues SET state = ?1, updated_at = ?2 \
                 WHERE tracker_issue_number = ?3",
                params![state.as_str(), now, issue_number],
            )
            .with_context(|| format!("updating state for tracker issue #{tracker_issue_number}"))?;

        if updated == 0 {
            // Same rationale as `record_init_success` / `record_init_failure`:
            // an empty UPDATE here means Persist fired against an issue
            // number with no persisted row. Surface it loudly so the
            // regression is caught at the integration boundary, not weeks
            // later when a smart-route row mis-classifies an unknown
            // issue.
            return Err(anyhow!(
                "no issues row found for tracker issue #{tracker_issue_number}; \
                 cannot update state",
            ));
        }
        Ok(())
    }

    fn find_state_by_tracker_issue_number(
        &self,
        tracker_issue_number: u64,
    ) -> Result<Option<State>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;

        // `query_row` returns `QueryReturnedNoRows` for the missing-row
        // case; we map that to `Ok(None)` so the application layer can
        // distinguish an absent issue from a database-level failure.
        let raw: Option<String> = conn
            .query_row(
                "SELECT state FROM issues WHERE tracker_issue_number = ?1",
                params![issue_number],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .with_context(|| {
                format!("looking up state for tracker issue #{tracker_issue_number}")
            })?;

        let Some(raw) = raw else {
            return Ok(None);
        };

        // An unknown variant in the database is a schema-level invariant
        // violation: the only writers are this repository, and they all
        // round-trip through `State::as_str`. Surface it loudly rather
        // than silently treating it as `None`, which would mask the
        // regression behind the same exit code as a missing issue.
        let state = State::from_persisted(&raw).ok_or_else(|| {
            anyhow!(
                "tracker issue #{tracker_issue_number} has unknown persisted state {raw:?}; \
                 schema invariant violated"
            )
        })?;
        Ok(Some(state))
    }

    fn soft_reset_to_idle(&self, tracker_issue_number: u64) -> Result<bool> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;
        let now = Utc::now().to_rfc3339();

        // The five writes share one UPDATE so a partial success cannot
        // leave the row half-reset (e.g. `state = 'Idle'` but
        // `init_failure_count` still elevated). The `state IN ('Paused',
        // 'Closed')` guard means a concurrent transition between the
        // application's precondition read and this write cannot
        // silently turn an active-state row into `Idle`.
        let updated = conn
            .execute(
                "UPDATE issues SET \
                    state = 'Idle', \
                    run_generation = run_generation + 1, \
                    ci_fix_count = 0, \
                    init_failure_count = 0, \
                    last_init_error = NULL, \
                    updated_at = ?1 \
                 WHERE tracker_issue_number = ?2 \
                   AND state IN ('Paused', 'Closed')",
                params![now, issue_number],
            )
            .with_context(|| {
                format!("soft-resetting tracker issue #{tracker_issue_number} to Idle")
            })?;

        Ok(updated > 0)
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
