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
