CREATE TABLE issues (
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
CREATE TABLE process_runs (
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
CREATE INDEX idx_process_runs_running
    ON process_runs (id) WHERE state = 'Running';
CREATE INDEX idx_process_runs_consecutive_failures
    ON process_runs (issue_id, kind, run_generation, idx, state)
    WHERE is_stale = 0;
CREATE INDEX idx_process_runs_latest_per_kind
    ON process_runs (issue_id, run_generation, kind, idx);
CREATE TABLE trusted_review_snapshots (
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
