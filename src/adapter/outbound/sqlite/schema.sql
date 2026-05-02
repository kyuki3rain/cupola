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
