//! SQLite-backed [`TrustedReviewSnapshotRepository`] for the
//! `trusted_review_snapshots` table.
//!
//! T7.1 ships the smallest viable surface: the Persist-owned
//! `insert_if_absent` write that records one newly trusted, not-yet-
//! snapshotted comment. Read paths are owned by future slices —
//! Collect's "already snapshotted" filter and T7.3's frozen-input
//! materialization — so this adapter intentionally exposes only the
//! single write method the port declares today.

use std::sync::Mutex;

use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use rusqlite::{Connection, params};

use crate::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository;
use crate::domain::review_snapshot::NewTrustedReviewSnapshot;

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
}
