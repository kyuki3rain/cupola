-- Idempotent schema for the Cupola control-plane database.
--
-- All statements use IF NOT EXISTS so that bootstrap can be called repeatedly
-- without modifying an already-initialized database. Cupola v1 does not
-- upgrade in place: a fresh database is always created by `cupola init`.

CREATE TABLE IF NOT EXISTS issues (
    id INTEGER PRIMARY KEY,
    tracker_issue_number INTEGER NOT NULL UNIQUE,
    state TEXT NOT NULL,
    feature_name TEXT NOT NULL,
    weight TEXT NOT NULL,
    worktree_path TEXT,
    init_failure_count INTEGER NOT NULL DEFAULT 0,
    last_init_error TEXT,
    run_generation INTEGER NOT NULL DEFAULT 0,
    ci_fix_count INTEGER NOT NULL DEFAULT 0,
    frozen_issue_title TEXT NOT NULL,
    frozen_issue_body TEXT NOT NULL,
    frozen_issue_labels_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- One row per agent spawn attempt. T5.1 lays down the table; later slices
-- own the operational write surface (Resolve flips state to terminal,
-- Execute persists pid / session_id / pr_number, the stale guard sets
-- is_stale, etc.).
--
-- Column notes:
-- - `idx` is the SQL spelling of the doc's `index` field. `INDEX` is a
--   SQL keyword, so a shorter unambiguous identifier keeps the schema
--   portable. The Rust struct field is still spelled `index` so the
--   data-model doc and the in-memory type read alike.
-- - `causes` and `delivered_thread_ids` are JSON arrays. Defaulting both
--   to `'[]'` lets a freshly-admitted Running row carry a parseable
--   value even if the application layer never sets one.
-- - `is_stale` and `acted_on_output` are booleans encoded as 0/1
--   integers, the canonical SQLite idiom.
-- - The `REFERENCES issues(id)` declaration is enforced because the
--   bootstrap path enables `PRAGMA foreign_keys = ON`.
CREATE TABLE IF NOT EXISTS process_runs (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    kind TEXT NOT NULL,
    idx INTEGER NOT NULL,
    run_generation INTEGER NOT NULL,
    state TEXT NOT NULL,
    is_stale INTEGER NOT NULL DEFAULT 0,
    pid INTEGER,
    session_id TEXT,
    pr_number INTEGER,
    causes TEXT NOT NULL DEFAULT '[]',
    parsed_output TEXT,
    acted_on_output INTEGER NOT NULL DEFAULT 0,
    delivered_thread_ids TEXT NOT NULL DEFAULT '[]',
    error_message TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
);

-- Resolve scans `WHERE state = 'Running' ORDER BY id ASC` every cycle and
-- startup recovery scans the same predicate once at boot. Without an index
-- this degrades into a full-table scan as `process_runs` grows, even though
-- the running set is always tiny relative to the historical tail. A partial
-- index keyed by `id` (so SQLite can satisfy the ORDER BY directly) and
-- limited to `state = 'Running'` rows keeps this cheap as the table scales.
CREATE INDEX IF NOT EXISTS idx_process_runs_running
    ON process_runs (id) WHERE state = 'Running';

-- `consecutive_failures(issue_id, kind, run_generation)` runs once per
-- Decide pass for every active row that needs the trailing-failure
-- count, scanning `WHERE issue_id = ? AND kind = ? AND run_generation
-- = ? AND is_stale = 0 ORDER BY idx DESC`. Without an index this
-- degrades into a full-table scan as `process_runs` grows. A partial
-- composite index keyed on the equality predicates and trailing on
-- `idx` lets SQLite both filter and satisfy the ORDER BY directly.
-- The `is_stale = 0` partial filter prunes stale rows out of the
-- index, matching the doc bullet "skip rows where is_stale = true"
-- and keeping the index dense over the rows the loop actually reads.
-- `state` is included as a trailing covering column so the row body
-- never has to be touched — only the `state` enum drives the count
-- loop's match arms.
CREATE INDEX IF NOT EXISTS idx_process_runs_consecutive_failures
    ON process_runs (issue_id, kind, run_generation, idx, state)
    WHERE is_stale = 0;

-- Issue #172 adds `latest_per_kind_in_generation(issue_id,
-- run_generation)`, the Collect-side read that Decide's
-- `decide_*_running` / `decide_*_fixing` rows all sit on top of.
-- The query picks the row with the largest `idx` per `kind` for the
-- `(issue_id, run_generation)` pair and intentionally INCLUDES stale
-- rows so a future fix-state decide row can branch on the stale-guard
-- flag instead of falling back to a guessed "no prior run" path.
--
-- The pre-existing `idx_process_runs_consecutive_failures` index
-- cannot serve this read because its `WHERE is_stale = 0` partial
-- predicate filters away exactly the rows this lookup needs to see.
-- Without a dedicated index the correlated `MAX(idx)` subquery
-- degrades into a full-table scan per persisted issue per cycle —
-- O(issues × rows) once history grows, which is the regression the
-- Copilot review on PR #182 flagged.
--
-- The column order `(issue_id, run_generation, kind, idx)` matches the
-- query's equality predicates first, then the kind grouping, with
-- `idx` trailing so SQLite can both filter and satisfy the
-- `MAX(idx)` aggregate directly off the index. No partial predicate
-- here — every row of `process_runs` is eligible, by design.
CREATE INDEX IF NOT EXISTS idx_process_runs_latest_per_kind
    ON process_runs (issue_id, run_generation, kind, idx);

-- T7.1 lays down the trusted review-comment snapshot table per
-- `docs/architecture/data-model.md`'s "Trusted review snapshots"
-- section. Persist owns the only write surface (`INSERT OR IGNORE` on
-- the unique key); snapshot text is immutable once written, so there is
-- no UPDATE path.
--
-- Column notes:
-- - `pr_kind` stores the textual `Design | Impl` variant tag emitted by
--   `PrKind::as_str` so the table joins cleanly against the matching
--   `process_runs.kind` text values for the same variants.
-- - `comment_created_at` is the original tracker-side timestamp; it is
--   intentionally distinct from `trusted_at`, which records when Cupola
--   first accepted and persisted the snapshot.
-- - Both timestamps are stored as RFC3339 text, matching every other
--   timestamp column in this schema (`created_at`, `started_at`, etc.).
-- - The `(issue_id, pr_kind, comment_id)` UNIQUE constraint is what
--   `docs/architecture/data-model.md` specifies and what makes the
--   adapter's `INSERT ... ON CONFLICT DO NOTHING` idempotent. Scoping
--   uniqueness to all three columns lets a tracker that reuses the
--   same `comment_id` value across PRs (e.g. by happenstance numbering)
--   still record both observations — a same-issue cross-PR collision
--   produces two rows with different `pr_kind` values.
-- - The `REFERENCES issues(id)` declaration is enforced because the
--   bootstrap path enables `PRAGMA foreign_keys = ON`, mirroring the
--   `process_runs` FK guarantee.
CREATE TABLE IF NOT EXISTS trusted_review_snapshots (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    pr_kind TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    comment_id TEXT NOT NULL,
    author_login TEXT NOT NULL,
    author_association TEXT NOT NULL,
    body TEXT NOT NULL,
    comment_created_at TEXT NOT NULL,
    trusted_at TEXT NOT NULL,
    UNIQUE (issue_id, pr_kind, comment_id)
);
