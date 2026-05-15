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

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, params};

use crate::application::port::issue_repository::{
    IssueListingRow, IssueRepository, LatestPrNumbers,
};
use crate::domain::decision::MetadataUpdates;
use crate::domain::issue::Issue;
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

    fn list_active_issues(&self) -> Result<Vec<IssueListingRow>> {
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
            "SELECT {ISSUE_LISTING_COLUMNS} FROM issues i \
             WHERE i.state IN ({placeholders}) \
             ORDER BY i.tracker_issue_number ASC",
        );

        let mut stmt = conn
            .prepare(&sql)
            .context("preparing list_active_issues query")?;
        let mapped = stmt
            .query_map(
                rusqlite::params_from_iter(ACTIVE_STATES.iter()),
                read_issue_listing_row,
            )
            .context("executing list_active_issues query")?;

        let mut out = Vec::new();
        for row in mapped {
            let raw = row.context("reading active issue row")?;
            out.push(decode_issue_listing_row(raw)?);
        }
        Ok(out)
    }

    fn list_all_issue_rows(&self) -> Result<Vec<IssueListingRow>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        // `--all` removes the active-state filter — no `WHERE` clause is
        // applied, every persisted row participates. The same per-issue
        // SELECT shape (and PR / pid / error_message subqueries) as the
        // active listing rides along so the renderer reads identical
        // fields for both Active and `--all` rows.
        let sql = format!(
            "SELECT {ISSUE_LISTING_COLUMNS} FROM issues i \
             ORDER BY i.tracker_issue_number ASC",
        );

        let mut stmt = conn
            .prepare(&sql)
            .context("preparing list_all_issue_rows query")?;
        let mapped = stmt
            .query_map([], read_issue_listing_row)
            .context("executing list_all_issue_rows query")?;

        let mut out = Vec::new();
        for row in mapped {
            let raw = row.context("reading all-issue row")?;
            out.push(decode_issue_listing_row(raw)?);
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

    fn apply_persist_writes(
        &self,
        tracker_issue_number: u64,
        state: State,
        metadata_updates: &MetadataUpdates,
    ) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;
        let now = Utc::now().to_rfc3339();

        // Build the UPDATE dynamically so a `None` metadata field never
        // surfaces as an explicit column write — leaving `ci_fix_count`
        // untouched on a `Decision::stay(_)` row matches
        // `MetadataUpdates::default()`'s "all-None means leave alone"
        // semantics. State and `updated_at` are always written; every
        // metadata column with a `Some(_)` value joins the same
        // statement so the whole apply is one atomic SQLite write.
        let mut sql = String::from("UPDATE issues SET state = ?1, updated_at = ?2");
        let mut params: Vec<Box<dyn rusqlite::ToSql>> =
            vec![Box::new(state.as_str()), Box::new(now)];

        if let Some(ci_fix_count) = metadata_updates.ci_fix_count {
            let ci_fix_count_i64 = i64::from(ci_fix_count);
            sql.push_str(&format!(", ci_fix_count = ?{}", params.len() + 1));
            params.push(Box::new(ci_fix_count_i64));
        }

        sql.push_str(&format!(
            " WHERE tracker_issue_number = ?{}",
            params.len() + 1
        ));
        params.push(Box::new(issue_number));

        let updated = conn
            .execute(&sql, rusqlite::params_from_iter(params.iter()))
            .with_context(|| {
                format!("applying persist writes for tracker issue #{tracker_issue_number}",)
            })?;

        if updated == 0 {
            // Same loud-failure rationale as `update_state`: an empty
            // UPDATE here means Persist fired against an issue number
            // with no persisted row.
            return Err(anyhow!(
                "no issues row found for tracker issue #{tracker_issue_number}; \
                 cannot apply persist writes",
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

    fn find_state_by_issue_id(&self, issue_id: i64) -> Result<Option<State>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        // Same shape as `find_state_by_tracker_issue_number` but keyed on
        // the primary key. `query_row` returns `QueryReturnedNoRows` for
        // the missing-row case; map to `Ok(None)` so the polling-loop
        // Resolve phase can treat a deleted-issue race as a stale-guard
        // hit rather than a phase-level error.
        let raw: Option<String> = conn
            .query_row(
                "SELECT state FROM issues WHERE id = ?1",
                params![issue_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .with_context(|| format!("looking up state for issue id={issue_id}"))?;

        let Some(raw) = raw else {
            return Ok(None);
        };

        let state = State::from_persisted(&raw).ok_or_else(|| {
            anyhow!(
                "issue id={issue_id} has unknown persisted state {raw:?}; \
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

    fn find_worktree_path(&self, tracker_issue_number: u64) -> Result<Option<PathBuf>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;

        // Two NULL cases collapse into the same `Ok(None)`: a missing
        // row, and an existing row whose `worktree_path` is NULL. The
        // hard-reset use case treats both the same way (nothing to
        // remove from disk), so the caller does not need to
        // distinguish them — the wrong-state / unknown-issue
        // preconditions handled earlier in the use case already gate
        // those branches.
        let raw: Option<Option<String>> = conn
            .query_row(
                "SELECT worktree_path FROM issues WHERE tracker_issue_number = ?1",
                params![issue_number],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .with_context(|| {
                format!("looking up worktree_path for tracker issue #{tracker_issue_number}")
            })?;

        Ok(raw.flatten().map(PathBuf::from))
    }

    fn find_feature_name(&self, tracker_issue_number: u64) -> Result<Option<String>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;

        // `feature_name` is NOT NULL at the schema level, so the inner
        // option only ever models the missing-row case rather than a
        // genuine NULL column. Collapsing both branches into one
        // `Ok(None)` matches `find_worktree_path`'s shape and keeps the
        // caller from needing to distinguish them — the hard-reset use
        // case treats a missing row as "no branches to delete", which
        // is the documented best-effort behaviour for this step.
        let raw: Option<String> = conn
            .query_row(
                "SELECT feature_name FROM issues WHERE tracker_issue_number = ?1",
                params![issue_number],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .with_context(|| {
                format!("looking up feature_name for tracker issue #{tracker_issue_number}")
            })?;

        Ok(raw)
    }

    fn find_pr_numbers_for_issue(&self, tracker_issue_number: u64) -> Result<Vec<u64>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;

        // The join on `tracker_issue_number` keeps the application
        // surface PR-number-only: callers do not need to know the
        // internal `issues.id` to enumerate PRs. `DISTINCT` matters
        // because a Continue retry inserts a second ProcessRun row for
        // the same PR, and the use case must call `close_pr` once per
        // unique PR — duplicates would inflate the per-issue tracker
        // failure surface for no behavioural gain.
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT pr_number FROM process_runs \
                 WHERE issue_id = (SELECT id FROM issues WHERE tracker_issue_number = ?1) \
                   AND pr_number IS NOT NULL \
                 ORDER BY pr_number ASC",
            )
            .context("preparing find_pr_numbers_for_issue query")?;
        let mapped = stmt
            .query_map(params![issue_number], |row| row.get::<_, i64>(0))
            .context("executing find_pr_numbers_for_issue query")?;

        let mut out = Vec::new();
        for row in mapped {
            let pr_number_i64 = row.context("reading pr_number row")?;
            let pr_number = u64::try_from(pr_number_i64)
                .with_context(|| format!("pr_number {pr_number_i64} does not fit in u64"))?;
            out.push(pr_number);
        }
        Ok(out)
    }

    fn find_latest_pr_numbers(&self, tracker_issue_number: u64) -> Result<LatestPrNumbers> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;

        // One query per kind family: filter on `kind IN (...)` so a
        // future kind variant inside the family lands additive without
        // a SQL rewrite, and pick the row with the highest `id`. `id`
        // is monotonic in insertion order, so `MAX(id)` is the stable
        // surrogate for "most recent" — the schema does not guarantee
        // a `started_at` ordering tracks insertion order under clock
        // skew. Rows with `pr_number IS NULL` are skipped at the SQL
        // layer, mirroring `find_pr_numbers_for_issue`'s predicate.
        let sql = "SELECT pr_number FROM process_runs \
                   WHERE issue_id = (SELECT id FROM issues WHERE tracker_issue_number = ?1) \
                     AND pr_number IS NOT NULL \
                     AND kind IN (?2, ?3) \
                   ORDER BY id DESC \
                   LIMIT 1";

        let design = conn
            .query_row(sql, params![issue_number, "Design", "DesignFix"], |row| {
                row.get::<_, i64>(0)
            })
            .optional()
            .context("looking up latest design PR number")?
            .map(|n| {
                u64::try_from(n)
                    .with_context(|| format!("design pr_number {n} does not fit in u64"))
            })
            .transpose()?;
        let impl_ = conn
            .query_row(sql, params![issue_number, "Impl", "ImplFix"], |row| {
                row.get::<_, i64>(0)
            })
            .optional()
            .context("looking up latest impl PR number")?
            .map(|n| {
                u64::try_from(n).with_context(|| format!("impl pr_number {n} does not fit in u64"))
            })
            .transpose()?;

        Ok(LatestPrNumbers { design, impl_ })
    }

    fn clear_worktree_path(&self, tracker_issue_number: u64) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;
        let now = Utc::now().to_rfc3339();

        let updated = conn
            .execute(
                "UPDATE issues SET worktree_path = NULL, updated_at = ?1 \
                 WHERE tracker_issue_number = ?2",
                params![now, issue_number],
            )
            .with_context(|| {
                format!(
                    "clearing issues.worktree_path for tracker issue \
                     #{tracker_issue_number} after CleanupWorktree"
                )
            })?;

        if updated == 0 {
            // Same loud-failure rationale as `record_init_success`,
            // `update_state`, and `clear_hard_reset_artifacts`: an empty
            // UPDATE means the row disappeared between Decide reading it
            // and Execute writing it. Surface the regression at the
            // boundary rather than silently swallowing.
            return Err(anyhow!(
                "no issues row found for tracker issue #{tracker_issue_number}; \
                 cannot clear worktree_path"
            ));
        }

        Ok(())
    }

    fn clear_hard_reset_artifacts(&self, tracker_issue_number: u64) -> Result<()> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;
        let now = Utc::now().to_rfc3339();

        // Both writes share one transaction so a partial success
        // cannot leave the row with `worktree_path` cleared but
        // ProcessRun rows still pointing at PRs the next cycle would
        // treat as authoritative. Resetting one without the other is
        // exactly the regression Decide would silently act on, so the
        // atomicity boundary is non-negotiable. The transaction is
        // committed explicitly so an error in either write rolls the
        // whole set back rather than leaking a half-applied state.
        let tx = conn
            .transaction()
            .context("opening transaction for clear_hard_reset_artifacts")?;

        let issue_id: i64 = tx
            .query_row(
                "SELECT id FROM issues WHERE tracker_issue_number = ?1",
                params![issue_number],
                |row| row.get(0),
            )
            .with_context(|| {
                format!(
                    "looking up issue id for tracker issue #{tracker_issue_number} \
                     during hard-reset clear"
                )
            })?;

        // Cleared regardless of `kind` so any future PR-bearing
        // ProcessRun variant (`DesignFix`/`ImplFix` already exist;
        // additional kinds may follow) is covered without growing the
        // SQL each time. The `pr_number IS NOT NULL` predicate keeps
        // the row count down to actual writes; rows that already had
        // NULL are skipped.
        tx.execute(
            "UPDATE process_runs SET pr_number = NULL \
             WHERE issue_id = ?1 AND pr_number IS NOT NULL",
            params![issue_id],
        )
        .with_context(|| {
            format!(
                "clearing process_runs.pr_number for tracker issue #{tracker_issue_number} \
                 during hard reset"
            )
        })?;

        let updated = tx
            .execute(
                "UPDATE issues SET worktree_path = NULL, updated_at = ?1 \
                 WHERE tracker_issue_number = ?2",
                params![now, issue_number],
            )
            .with_context(|| {
                format!(
                    "clearing issues.worktree_path for tracker issue #{tracker_issue_number} \
                     during hard reset"
                )
            })?;

        if updated == 0 {
            // Same loud-failure rationale as `record_init_success` /
            // `update_state`: an empty UPDATE here means the issue row
            // disappeared between the use case's precondition read
            // and this write. Surface it rather than silently swallowing
            // so the regression is observable at the integration
            // boundary.
            return Err(anyhow!(
                "no issues row found for tracker issue #{tracker_issue_number}; \
                 cannot clear hard-reset artifacts"
            ));
        }

        tx.commit()
            .context("committing clear_hard_reset_artifacts transaction")?;
        Ok(())
    }

    fn read_issue_for_decide(&self, tracker_issue_number: u64) -> Result<Option<Issue>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let issue_number = i64::try_from(tracker_issue_number).with_context(|| {
            format!("tracker issue number {tracker_issue_number} does not fit in i64")
        })?;

        let raw = conn
            .query_row(
                &format!(
                    "SELECT {ISSUE_FOR_DECIDE_COLUMNS} FROM issues \
                     WHERE tracker_issue_number = ?1"
                ),
                params![issue_number],
                read_issue_row,
            )
            .optional()
            .with_context(|| {
                format!("reading issue row for tracker issue #{tracker_issue_number}")
            })?;

        raw.map(decode_issue_row).transpose()
    }

    fn list_issues_for_decide(&self) -> Result<Vec<Issue>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("issue repository mutex poisoned"))?;

        let mut stmt = conn
            .prepare(&format!(
                "SELECT {ISSUE_FOR_DECIDE_COLUMNS} FROM issues \
                 ORDER BY tracker_issue_number ASC"
            ))
            .context("preparing list_issues_for_decide query")?;
        let mapped = stmt
            .query_map([], read_issue_row)
            .context("executing list_issues_for_decide query")?;

        let mut out = Vec::new();
        for row in mapped {
            let raw = row.context("reading row from list_issues_for_decide")?;
            out.push(decode_issue_row(raw)?);
        }
        Ok(out)
    }
}

/// Column list shared by [`SqliteIssueRepository::list_active_issues`]
/// and [`SqliteIssueRepository::list_all_issue_rows`] so both readers
/// agree on the projection that backs [`IssueListingRow`]. The
/// PR-side and ProcessRun-side fields are pulled from `process_runs`
/// via correlated subqueries:
///
/// - `design_pr` / `impl_pr`: latest non-NULL `pr_number` for the
///   Design/`DesignFix` and Impl/`ImplFix` families, ordered by `id`
///   so insertion order — the monotonic surrogate for recency — drives
///   the choice. Same idea as `find_latest_pr_numbers` but inlined so
///   one query carries the whole listing.
/// - `latest_pid`: most recent `Running`-state row's `pid`, ordered by
///   `id DESC`. The schema clears `pid` to NULL on terminal flip, so
///   the result naturally falls back to NULL when no spawn is active.
/// - `latest_error_message`: most recent `Failed`-state row's
///   `error_message`. The renderer uses this only for the active-row
///   `error_message:` label — `Paused` rows render
///   `Issue.last_init_error` via `err:"…"` instead per the doc.
const ISSUE_LISTING_COLUMNS: &str = "i.id, \
    i.tracker_issue_number, \
    i.state, \
    i.worktree_path, \
    i.init_failure_count, \
    i.last_init_error, \
    i.run_generation, \
    (SELECT pr_number FROM process_runs \
        WHERE issue_id = i.id AND pr_number IS NOT NULL \
          AND kind IN ('Design', 'DesignFix') \
        ORDER BY id DESC LIMIT 1) AS design_pr, \
    (SELECT pr_number FROM process_runs \
        WHERE issue_id = i.id AND pr_number IS NOT NULL \
          AND kind IN ('Impl', 'ImplFix') \
        ORDER BY id DESC LIMIT 1) AS impl_pr, \
    (SELECT pid FROM process_runs \
        WHERE issue_id = i.id AND state = 'Running' AND pid IS NOT NULL \
        ORDER BY id DESC LIMIT 1) AS latest_pid, \
    (SELECT error_message FROM process_runs \
        WHERE issue_id = i.id AND state = 'Failed' AND error_message IS NOT NULL \
        ORDER BY id DESC LIMIT 1) AS latest_error_message";

/// Raw positional projection produced by [`read_issue_listing_row`],
/// matching [`ISSUE_LISTING_COLUMNS`].
type IssueListingRowRaw = (
    i64,            // id
    i64,            // tracker_issue_number
    String,         // state
    Option<String>, // worktree_path
    i64,            // init_failure_count
    Option<String>, // last_init_error
    i64,            // run_generation
    Option<i64>,    // design_pr
    Option<i64>,    // impl_pr
    Option<i64>,    // latest_pid
    Option<String>, // latest_error_message
);

fn read_issue_listing_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<IssueListingRowRaw> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
        row.get(7)?,
        row.get(8)?,
        row.get(9)?,
        row.get(10)?,
    ))
}

/// Project [`IssueListingRowRaw`] into the typed [`IssueListingRow`],
/// surfacing schema violations (unknown `state`, overflow on counters,
/// negative PR numbers) as [`Err`] so the listing readers cannot
/// collapse a regression into a silent default. PR numbers and pids
/// arrive from SQLite as `i64`; we convert them through `u64` /
/// `u32` here so the application layer never sees a signed-int value
/// that downstream rendering would need to reinterpret.
fn decode_issue_listing_row(raw: IssueListingRowRaw) -> Result<IssueListingRow> {
    let (
        issue_id,
        tracker_issue_number_i64,
        state_str,
        worktree_path,
        init_failure_count_i64,
        last_init_error,
        run_generation_i64,
        design_pr_i64,
        impl_pr_i64,
        latest_pid_i64,
        latest_error_message,
    ) = raw;

    let tracker_issue_number = u64::try_from(tracker_issue_number_i64).with_context(|| {
        format!("tracker_issue_number {tracker_issue_number_i64} does not fit in u64")
    })?;
    let state = State::from_persisted(&state_str).ok_or_else(|| {
        anyhow!(
            "tracker issue #{tracker_issue_number} has unknown persisted state \
             {state_str:?}; schema invariant violated"
        )
    })?;
    let init_failure_count = u32::try_from(init_failure_count_i64).with_context(|| {
        format!(
            "init_failure_count {init_failure_count_i64} for tracker issue \
             #{tracker_issue_number} does not fit in u32"
        )
    })?;
    let run_generation = u32::try_from(run_generation_i64).with_context(|| {
        format!(
            "run_generation {run_generation_i64} for tracker issue \
             #{tracker_issue_number} does not fit in u32"
        )
    })?;
    let design_pr = design_pr_i64
        .map(|n| {
            u64::try_from(n).with_context(|| format!("design pr_number {n} does not fit in u64"))
        })
        .transpose()?;
    let impl_pr = impl_pr_i64
        .map(|n| {
            u64::try_from(n).with_context(|| format!("impl pr_number {n} does not fit in u64"))
        })
        .transpose()?;
    let latest_pid = latest_pid_i64
        .map(|p| {
            u32::try_from(p).with_context(|| format!("process_runs.pid {p} does not fit in u32"))
        })
        .transpose()?;

    Ok(IssueListingRow {
        issue_id,
        tracker_issue_number,
        state,
        design_pr,
        impl_pr,
        init_failure_count,
        worktree_path,
        last_init_error,
        run_generation,
        latest_pid,
        latest_error_message,
    })
}

/// Column list shared by `read_issue_for_decide` and
/// `list_issues_for_decide` so the SELECT and the positional
/// [`read_issue_row`] decoder stay in lock-step. Adding a column means
/// touching this constant and the decoder together; reviewing a single
/// site keeps the contract obvious.
const ISSUE_FOR_DECIDE_COLUMNS: &str = "id, \
    tracker_issue_number, \
    state, \
    worktree_path, \
    init_failure_count, \
    last_init_error, \
    run_generation, \
    feature_name, \
    ci_fix_count, \
    frozen_issue_title, \
    frozen_issue_body, \
    frozen_issue_labels_json";

/// Raw projection of one `issues` row, in the column order
/// [`ISSUE_FOR_DECIDE_COLUMNS`] declares.
type IssueRowRaw = (
    i64,            // id
    i64,            // tracker_issue_number
    String,         // state
    Option<String>, // worktree_path
    i64,            // init_failure_count
    Option<String>, // last_init_error
    i64,            // run_generation
    String,         // feature_name
    i64,            // ci_fix_count
    String,         // frozen_issue_title
    String,         // frozen_issue_body
    String,         // frozen_issue_labels_json
);

/// Positional rusqlite row reader matching [`ISSUE_FOR_DECIDE_COLUMNS`].
fn read_issue_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<IssueRowRaw> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
        row.get(7)?,
        row.get(8)?,
        row.get(9)?,
        row.get(10)?,
        row.get(11)?,
    ))
}

/// Project an [`IssueRowRaw`] into a typed [`Issue`], surfacing schema
/// violations (unknown `state`, signed-int overflow on counters) as
/// [`Err`] so neither read path can collapse a regression into a silent
/// skip or a forged default.
fn decode_issue_row(raw: IssueRowRaw) -> Result<Issue> {
    let (
        id,
        tracker_issue_number_i64,
        state_str,
        worktree_path,
        init_failure_count,
        last_init_error,
        run_generation,
        feature_name,
        ci_fix_count,
        frozen_issue_title,
        frozen_issue_body,
        frozen_issue_labels_json,
    ) = raw;

    let tracker_issue_number = u64::try_from(tracker_issue_number_i64).with_context(|| {
        format!("tracker_issue_number {tracker_issue_number_i64} does not fit in u64")
    })?;

    // An unknown `state` variant is a schema-invariant violation: every
    // writer routes through `State::as_str`. Surface it loudly rather
    // than letting it collapse into a missing-row / silent-skip branch
    // higher up.
    let state = State::from_persisted(&state_str).ok_or_else(|| {
        anyhow!(
            "tracker issue #{tracker_issue_number} has unknown persisted state \
             {state_str:?}; schema invariant violated"
        )
    })?;

    let init_failure_count = u32::try_from(init_failure_count).with_context(|| {
        format!(
            "init_failure_count {init_failure_count} for tracker issue \
             #{tracker_issue_number} does not fit in u32"
        )
    })?;
    let run_generation = u32::try_from(run_generation).with_context(|| {
        format!(
            "run_generation {run_generation} for tracker issue \
             #{tracker_issue_number} does not fit in u32"
        )
    })?;
    let ci_fix_count = u32::try_from(ci_fix_count).with_context(|| {
        format!(
            "ci_fix_count {ci_fix_count} for tracker issue \
             #{tracker_issue_number} does not fit in u32"
        )
    })?;

    // Malformed JSON is fail-closed: every writer routes through
    // `serde_json::to_string(&Vec<String>)` at insert time, so a row
    // that fails to deserialize is a schema-invariant violation rather
    // than something the caller should paper over with an empty label
    // list.
    let frozen_issue_labels: Vec<String> = serde_json::from_str(&frozen_issue_labels_json)
        .with_context(|| {
            format!(
                "deserializing frozen_issue_labels_json for tracker issue \
                 #{tracker_issue_number}: {frozen_issue_labels_json:?}"
            )
        })?;

    Ok(
        Issue::new(state, worktree_path, init_failure_count, feature_name)
            .with_id(id)
            .with_tracker_issue_number(tracker_issue_number)
            .with_run_generation(run_generation)
            .with_last_init_error(last_init_error)
            .with_ci_fix_count(ci_fix_count)
            .with_frozen_issue_title(frozen_issue_title)
            .with_frozen_issue_body(frozen_issue_body)
            .with_frozen_issue_labels(frozen_issue_labels),
    )
}
