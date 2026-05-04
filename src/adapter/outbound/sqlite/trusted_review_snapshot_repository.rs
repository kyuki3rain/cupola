//! SQLite-backed [`TrustedReviewSnapshotRepository`] for the
//! `trusted_review_snapshots` table.
//!
//! T7.1 shipped the Persist-owned `insert_if_absent` write surface;
//! T7.3 adds the first read consumer
//! ([`SqliteTrustedReviewSnapshotRepository::list_by_issue_and_pr_kind`])
//! so the frozen-input materialization can build `review_threads.json`
//! without re-reading live tracker text. Collect's "already
//! snapshotted" filter is still deferred until its own slice lands.

use std::sync::Mutex;

use anyhow::{Context, Result, anyhow};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, Row, params};

use crate::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository;
use crate::domain::review_snapshot::{NewTrustedReviewSnapshot, PrKind, TrustedReviewSnapshot};

pub struct SqliteTrustedReviewSnapshotRepository {
    conn: Mutex<Connection>,
}

impl SqliteTrustedReviewSnapshotRepository {
    pub fn new(conn: Connection) -> Self {
        Self {
            conn: Mutex::new(conn),
        }
    }
}

/// Translate the textual `pr_kind` column back into the domain enum.
/// Inserts go through [`PrKind::as_str`] so any value not in that set
/// indicates DB corruption / a manual write outside Cupola — surface
/// it as an explicit error rather than silently coercing to one of
/// the variants.
fn parse_pr_kind(raw: &str) -> Result<PrKind> {
    match raw {
        "Design" => Ok(PrKind::Design),
        "Impl" => Ok(PrKind::Impl),
        other => Err(anyhow!(
            "trusted_review_snapshots.pr_kind has unexpected value {other:?}; \
             expected one of {:?} per docs/architecture/data-model.md",
            [PrKind::Design.as_str(), PrKind::Impl.as_str()],
        )),
    }
}

/// Decode one row of the SELECT used by the read path. Pulled out so
/// the column index → field mapping lives in one place; the column-
/// order convention (`SELECT issue_id, pr_kind, thread_id, comment_id,
/// author_login, author_association, body, comment_created_at,
/// trusted_at`) is repeated by the SELECT below and the indices here
/// must stay in lockstep.
fn snapshot_from_row(row: &Row<'_>) -> rusqlite::Result<TrustedReviewSnapshot> {
    let pr_kind_raw: String = row.get(1)?;
    let comment_created_at_raw: String = row.get(7)?;
    let trusted_at_raw: String = row.get(8)?;

    // `rusqlite::Error::FromSqlConversionFailure` is the right shape
    // for "the column was readable but not convertible", so the parse
    // failures below funnel through it rather than `anyhow!`. That
    // keeps the row-level error type uniform with rusqlite's own
    // numeric / text decode failures.
    let pr_kind = parse_pr_kind(&pr_kind_raw).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(
            1,
            rusqlite::types::Type::Text,
            Box::<dyn std::error::Error + Send + Sync>::from(e.to_string()),
        )
    })?;
    let comment_created_at = DateTime::parse_from_rfc3339(&comment_created_at_raw)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(7, rusqlite::types::Type::Text, Box::new(e))
        })?;
    let trusted_at = DateTime::parse_from_rfc3339(&trusted_at_raw)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(8, rusqlite::types::Type::Text, Box::new(e))
        })?;

    Ok(TrustedReviewSnapshot {
        issue_id: row.get(0)?,
        pr_kind,
        thread_id: row.get(2)?,
        comment_id: row.get(3)?,
        author_login: row.get(4)?,
        author_association: row.get(5)?,
        body: row.get(6)?,
        comment_created_at,
        trusted_at,
    })
}

impl TrustedReviewSnapshotRepository for SqliteTrustedReviewSnapshotRepository {
    fn insert_if_absent(&self, snapshot: &NewTrustedReviewSnapshot) -> Result<bool> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("trusted_review_snapshot repository mutex poisoned"))?;

        // `trusted_at` is stamped from the adapter clock at INSERT time —
        // the data-model column records *when Cupola first accepted and
        // persisted the snapshot*, which is precisely "now" on a
        // first-time INSERT. The `ON CONFLICT DO NOTHING` clause means
        // duplicate observations leave the previously persisted value
        // untouched, matching the metadata-doc invariant that snapshot
        // text is immutable once written.
        //
        // `INSERT ... ON CONFLICT (...) DO NOTHING` is the SQLite
        // idiomatic spelling of `INSERT OR IGNORE` that names the
        // conflict target explicitly. The named target rules out a
        // regression where some other future UNIQUE constraint (e.g. a
        // different secondary index) silently swallows the row.
        let comment_created_at = snapshot.comment_created_at.to_rfc3339();
        let trusted_at = Utc::now().to_rfc3339();

        let rows_changed = conn
            .execute(
                "INSERT INTO trusted_review_snapshots ( \
                    issue_id, pr_kind, thread_id, comment_id, \
                    author_login, author_association, body, \
                    comment_created_at, trusted_at \
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
                 ON CONFLICT (issue_id, pr_kind, comment_id) DO NOTHING",
                params![
                    snapshot.issue_id,
                    snapshot.pr_kind.as_str(),
                    snapshot.thread_id,
                    snapshot.comment_id,
                    snapshot.author_login,
                    snapshot.author_association,
                    snapshot.body,
                    comment_created_at,
                    trusted_at,
                ],
            )
            .with_context(|| {
                format!(
                    "inserting trusted_review_snapshot for issue_id={} pr_kind={} comment_id={}",
                    snapshot.issue_id, snapshot.pr_kind, snapshot.comment_id,
                )
            })?;

        Ok(rows_changed == 1)
    }

    fn list_by_issue_and_pr_kind(
        &self,
        issue_id: i64,
        pr_kind: PrKind,
    ) -> Result<Vec<TrustedReviewSnapshot>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow!("trusted_review_snapshot repository mutex poisoned"))?;

        // The ORDER BY is part of the port contract: the
        // materialization function in T7.3 relies on a deterministic
        // `(thread_id, comment_created_at, comment_id)` stream so its
        // output is byte-stable for identical inputs. `comment_id` is
        // the tie-breaker for the (vanishingly rare) case where two
        // comments share a tracker timestamp; using it instead of `id`
        // (the row-insertion primary key) avoids the JSON shifting
        // depending on the order Persist happened to run inserts.
        let mut stmt = conn
            .prepare(
                "SELECT issue_id, pr_kind, thread_id, comment_id, \
                        author_login, author_association, body, \
                        comment_created_at, trusted_at \
                 FROM trusted_review_snapshots \
                 WHERE issue_id = ?1 AND pr_kind = ?2 \
                 ORDER BY thread_id, comment_created_at, comment_id",
            )
            .with_context(|| {
                format!(
                    "preparing list_by_issue_and_pr_kind statement for \
                     issue_id={issue_id} pr_kind={pr_kind}",
                )
            })?;

        let rows = stmt
            .query_map(params![issue_id, pr_kind.as_str()], snapshot_from_row)
            .with_context(|| {
                format!(
                    "executing list_by_issue_and_pr_kind for issue_id={issue_id} pr_kind={pr_kind}",
                )
            })?;

        let mut out = Vec::new();
        for row in rows {
            out.push(row.with_context(|| {
                format!(
                    "decoding trusted_review_snapshots row for issue_id={issue_id} pr_kind={pr_kind}",
                )
            })?);
        }
        Ok(out)
    }
}
