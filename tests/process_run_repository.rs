//! Integration test for T5.1 `ProcessRun schema and repository`.
//!
//! Primary verification per `docs/tasks.md` (T5.1) and the issue body:
//! `Integration` with temp SQLite.
//!
//! The data-model spec (`docs/architecture/data-model.md`) describes the
//! `ProcessRun` row and the metadata-ownership table
//! (`docs/architecture/metadata.md`) names Execute as the sole owner of
//! the whole-row INSERT, with a fixed set of admission-time defaults:
//!
//! - `state = Running`
//! - `is_stale = false`
//! - `acted_on_output = false`
//! - `delivered_thread_ids = []`
//! - `pid`, `session_id`, `pr_number`, `parsed_output`, `error_message`,
//!   `finished_at` all start unset (`NULL`)
//!
//! T5.1 lays down the schema and a tiny repository surface — the
//! Execute-owned `insert_running` and the Resolve / startup-recovery read
//! `list_running`. Both other operational writes are owned by later
//! slices (T5.4–T5.7). This test therefore pins one round-trip through
//! that surface: a freshly-admitted row must come back from
//! `list_running` with every column matching what the data model says
//! the admission state looks like, plus the application-supplied
//! `causes` JSON (which has to round-trip non-trivially because the
//! list is non-empty here).
//!
//! The non-default fields under test are deliberately diverse:
//!
//! - `kind = DesignFix` so the textual encoding (`as_str()`) is exercised
//!   for one of the multi-word variants — a regression that mapped
//!   `DesignFix` to `"design_fix"` (cupola-old's spelling) would surface
//!   here, not later.
//! - `causes = [ReviewComments, CiFailure]` so the JSON encoding,
//!   storage, and decoding all run on a non-empty, multi-element list.
//!   A buggy implementation that stored an empty array unconditionally
//!   would still satisfy a single-cause check but fail this one.
//! - The seeded issue's `run_generation` is bumped to `2` before the
//!   INSERT so the assertion proves `insert_running` reads it from
//!   `issues.run_generation` rather than hard-coding `0`. `idx` is
//!   asserted to start at `0` for the first row of a `(issue_id, kind)`
//!   pair — both columns are derived inside the INSERT per the data
//!   model and never accepted from the caller.

use anyhow::Result;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
// `IssueRepository` and `ProcessRunRepository` must be in scope so the
// trait methods resolve on the concrete repository handles below.
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::domain::process_run::{FixingCause, NewProcessRun, ProcessRunKind, ProcessRunState};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

fn ready_record(issue_number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number,
        title: format!("issue {issue_number}"),
        body: String::new(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

/// Look up the auto-assigned `issues.id` for the seeded tracker number.
/// `IssueRepository::insert_idle_if_absent` does not surface the new id
/// (it answers "did I create a row?"), and the existing read paths
/// (`list_issues_for_decide` / `read_issue_for_decide`) project the
/// tracker-issue number, not the internal `id` — so the test reads the
/// FK target directly. A future slice that grows the issue read path
/// can replace this helper.
fn issue_id_for(db_path: &std::path::Path, tracker_issue_number: u64) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

/// Force the seeded issue's `run_generation` to a non-zero value so the
/// round-trip below proves `insert_running` reads from `issues.run_generation`
/// rather than defaulting to `0`. The data model defines
/// `ProcessRun.run_generation` as a copy of `Issue.run_generation` at INSERT
/// time, so a buggy implementation that hard-coded `0` would still satisfy
/// a default-row assertion. The future `cupola reset` use case is what writes
/// this column in production; until that lands, the test pokes it directly.
fn bump_issue_run_generation(db_path: &std::path::Path, issue_id: i64, value: u32) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET run_generation = ?1 WHERE id = ?2",
        params![i64::from(value), issue_id],
    )?;
    Ok(())
}

/// Primary T5.1 verification. A freshly-admitted Running row must
/// round-trip every column through `insert_running` →
/// `list_running` so the schema and the encode/decode path agree on the
/// data model defined in `docs/architecture/data-model.md`.
///
/// `idx` and `run_generation` are deliberately not surfaced on
/// `NewProcessRun` — the data model defines them as derived invariants
/// and the repository computes both atomically inside the INSERT. The
/// assertions below pin both: `idx` starts at `0` for the first row of
/// a `(issue_id, kind)` pair, and `run_generation` matches the issue's
/// current generation (bumped to `2` by the test setup so a buggy
/// hard-coded `0` would surface here).
#[test]
fn insert_running_row_round_trips_through_list_running() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    // Seed the FK target. The IssueRepository write path is the only
    // production code that puts an `issues` row in front of a
    // `process_runs` row, so reusing it here keeps the test honest.
    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        let inserted = issue_repo.insert_idle_if_absent(&ready_record(101))?;
        assert!(
            inserted,
            "test setup precondition: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(&db_path, 101)?;
    bump_issue_run_generation(&db_path, issue_id, 2)?;

    // Now exercise the new ProcessRun repository. Bootstrap is idempotent
    // so reopening here just hands us a writable connection over the
    // already-applied schema.
    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let new_run = NewProcessRun {
        issue_id,
        kind: ProcessRunKind::DesignFix,
        causes: vec![FixingCause::ReviewComments, FixingCause::CiFailure],
    };

    let before_insert = chrono::Utc::now();
    let inserted_id = process_repo.insert_running(&new_run)?;
    let after_insert = chrono::Utc::now();

    assert!(
        inserted_id > 0,
        "insert_running must return a positive auto-generated row id",
    );

    // The single round-trip read pins the schema's encoding for every
    // field the data model specifies, with admission-time defaults
    // asserted against literal values rather than "is none / is zero"
    // helpers — the latter would silently mis-pass against a future
    // regression that swapped `pid` and `pr_number`.
    let running = process_repo.list_running()?;
    assert_eq!(
        running.len(),
        1,
        "list_running must return exactly the one row we just inserted",
    );
    let row = &running[0];

    assert_eq!(
        row.id, inserted_id,
        "row id must match insert_running's return"
    );
    assert_eq!(row.issue_id, issue_id);
    assert_eq!(row.kind, ProcessRunKind::DesignFix);
    assert_eq!(
        row.index, 0,
        "first row for a (issue_id, kind) pair must derive idx = 0",
    );
    assert_eq!(
        row.run_generation, 2,
        "run_generation must mirror issues.run_generation at INSERT time",
    );
    assert_eq!(
        row.state,
        ProcessRunState::Running,
        "Execute admission writes Running per metadata.md",
    );
    assert!(!row.is_stale, "is_stale defaults to false at INSERT");
    assert_eq!(
        row.pid, None,
        "pid is set after the spawn syscall, not at INSERT"
    );
    assert_eq!(
        row.session_id, None,
        "session_id starts unset; Execute / Resolve fill it later",
    );
    assert_eq!(
        row.pr_number, None,
        "pr_number is a deferred Execute write, not an admission default",
    );
    assert_eq!(
        row.causes,
        vec![FixingCause::ReviewComments, FixingCause::CiFailure],
        "causes must round-trip through JSON storage in order",
    );
    assert_eq!(
        row.parsed_output, None,
        "parsed_output is owned by Resolve at reap time",
    );
    assert!(
        !row.acted_on_output,
        "acted_on_output defaults to false at INSERT per metadata.md",
    );
    assert!(
        row.delivered_thread_ids.is_empty(),
        "delivered_thread_ids defaults to [] at INSERT per metadata.md",
    );
    assert_eq!(row.error_message, None);
    assert!(
        row.finished_at.is_none(),
        "finished_at is set when state turns terminal"
    );

    // started_at is owned by the adapter (it stamps Utc::now() on
    // INSERT) so this test pins the bracket rather than an exact
    // value — drift outside [before_insert, after_insert] would mean
    // the adapter is reading the clock from somewhere unexpected.
    assert!(
        row.started_at >= before_insert && row.started_at <= after_insert,
        "started_at must be stamped within the INSERT call: \
         expected within [{before_insert}, {after_insert}], got {}",
        row.started_at,
    );

    Ok(())
}

/// Secondary check: only `Running` rows are returned by `list_running`.
///
/// `list_running` is what Resolve and startup recovery scan to find work
/// — surfacing a `Succeeded` or `Failed` row from this read would let a
/// later slice double-reap an already-finalised process, or flip a
/// terminal row to `is_stale = true` on startup. The failing scenario
/// is unreachable until UPDATE-state lands in T5.5/T5.6, so the test
/// drops a non-running row in directly via raw SQL — the goal is to pin
/// the WHERE-clause shape now, not to wait on a later slice's surface.
#[test]
fn list_running_filters_terminal_rows() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(202))?);
    }
    let issue_id = issue_id_for(&db_path, 202)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // One genuinely-Running row via the production INSERT path.
    let running_id = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::Design,
        causes: vec![],
    })?;

    // One Succeeded row hand-written so the WHERE clause has something
    // to filter against. Once T5.5 (`Resolve success path`) lands this
    // hand-write is replaced by `mark_succeeded`, but the assertion below
    // remains the same.
    {
        let conn = Connection::open(&db_path)?;
        conn.execute(
            "INSERT INTO process_runs \
                (issue_id, kind, idx, run_generation, state, started_at) \
             VALUES (?1, 'Impl', 0, 0, 'Succeeded', ?2)",
            params![issue_id, chrono::Utc::now().to_rfc3339()],
        )?;
    }

    let running = process_repo.list_running()?;
    assert_eq!(
        running.len(),
        1,
        "Succeeded row must not appear in list_running"
    );
    assert_eq!(running[0].id, running_id);
    assert_eq!(running[0].state, ProcessRunState::Running);

    Ok(())
}

/// `idx` is the next per-`(issue_id, kind)` sequence number. Inserting two
/// `Design` rows for the same issue must produce `idx = 0` and `idx = 1`,
/// while a `DesignFix` insert restarts at `0` because the sequence is per
/// kind rather than per issue. A regression that scoped the subquery to
/// `issue_id` only (forgetting the `kind` predicate) would push the
/// `DesignFix` row to `idx = 2`, which this test rules out.
#[test]
fn insert_running_derives_idx_per_issue_and_kind() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(303))?);
    }
    let issue_id = issue_id_for(&db_path, 303)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let new = |kind| NewProcessRun {
        issue_id,
        kind,
        causes: vec![],
    };

    process_repo.insert_running(&new(ProcessRunKind::Design))?;
    process_repo.insert_running(&new(ProcessRunKind::Design))?;
    process_repo.insert_running(&new(ProcessRunKind::DesignFix))?;

    let running = process_repo.list_running()?;
    let by_id: Vec<(ProcessRunKind, u32)> = running.iter().map(|r| (r.kind, r.index)).collect();
    assert_eq!(
        by_id,
        vec![
            (ProcessRunKind::Design, 0),
            (ProcessRunKind::Design, 1),
            (ProcessRunKind::DesignFix, 0),
        ],
        "idx must restart at 0 for each (issue_id, kind) pair",
    );

    Ok(())
}

/// The `process_runs.issue_id REFERENCES issues(id)` declaration is only
/// enforced because `bootstrap` enables `PRAGMA foreign_keys = ON`. A
/// regression that dropped that pragma — or that filed the declaration
/// off the schema — would let orphan rows slip in and mis-classify
/// downstream Decide / Resolve behaviour. Pinning the FK contract here
/// means such a regression surfaces as a failing test, not as quietly
/// inserted orphans.
#[test]
fn insert_running_rejects_unknown_issue_id() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // Deliberately pick an issue_id that no `issues` row carries.
    let result = process_repo.insert_running(&NewProcessRun {
        issue_id: 9999,
        kind: ProcessRunKind::Design,
        causes: vec![],
    });

    assert!(
        result.is_err(),
        "FK to issues(id) must reject orphan ProcessRun INSERTs",
    );

    // And the table really must be empty — a partial INSERT that left a
    // row behind would be just as bad as a missing FK.
    let conn = Connection::open(&db_path)?;
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM process_runs", [], |r| r.get(0))?;
    assert_eq!(
        count, 0,
        "no row must persist when the FK constraint rejects the INSERT",
    );

    Ok(())
}

/// `list_running` returns whole rows, so the decoder must round-trip
/// every column — including the `Some(_)` branches for `pid`,
/// `session_id`, `pr_number`, `parsed_output`, the non-empty
/// `delivered_thread_ids` JSON array, the `error_message`, and the
/// `finished_at` timestamp. The two earlier tests only exercise
/// admission-default values, leaving those branches blind. This test
/// hand-writes a Running row with all of them populated (a contrived
/// shape, but a Running row that also carries terminal-style fields is
/// still valid storage and must round-trip cleanly) so a regression in
/// the decoder — wrong column order, missing JSON parse, lossy integer
/// cast — surfaces here rather than in the slice that introduces the
/// terminal write paths.
#[test]
fn list_running_round_trips_all_optional_fields() -> TestResult {
    use cupola::domain::process_run::{ParsedOutput, ThreadReply};

    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(404))?);
    }
    let issue_id = issue_id_for(&db_path, 404)?;

    let started_at = chrono::Utc::now() - chrono::Duration::seconds(120);
    let finished_at = chrono::Utc::now() - chrono::Duration::seconds(30);
    let parsed_output = ParsedOutput::ThreadReplies(vec![ThreadReply {
        thread_id: "PRRC_1".into(),
        body: "ack".into(),
        resolved: true,
    }]);
    let parsed_output_json = serde_json::to_string(&parsed_output)?;
    let delivered_thread_ids: Vec<String> = vec!["PRRC_1".into(), "PRRC_2".into()];
    let delivered_thread_ids_json = serde_json::to_string(&delivered_thread_ids)?;

    {
        let conn = Connection::open(&db_path)?;
        conn.execute(
            "INSERT INTO process_runs ( \
                issue_id, kind, idx, run_generation, state, is_stale, \
                pid, session_id, pr_number, causes, parsed_output, \
                acted_on_output, delivered_thread_ids, error_message, \
                started_at, finished_at \
             ) VALUES \
             (?1, 'ImplFix', 7, 3, 'Running', 0, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?9, ?10)",
            params![
                issue_id,
                4242i64,                   // pid
                "session-abc",             // session_id
                314i64,                    // pr_number
                "[\"Conflict\"]",          // causes JSON
                parsed_output_json,        // parsed_output JSON
                delivered_thread_ids_json, // delivered_thread_ids JSON
                "boom",                    // error_message
                started_at.to_rfc3339(),   // started_at
                finished_at.to_rfc3339(),  // finished_at
            ],
        )?;
    }

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let running = process_repo.list_running()?;
    assert_eq!(running.len(), 1);
    let row = &running[0];

    assert_eq!(row.kind, ProcessRunKind::ImplFix);
    assert_eq!(row.index, 7);
    assert_eq!(row.run_generation, 3);
    assert_eq!(row.pid, Some(4242));
    assert_eq!(row.session_id.as_deref(), Some("session-abc"));
    assert_eq!(row.pr_number, Some(314));
    assert_eq!(row.causes, vec![FixingCause::Conflict]);
    assert_eq!(row.parsed_output, Some(parsed_output));
    assert!(row.acted_on_output);
    assert_eq!(row.delivered_thread_ids, delivered_thread_ids);
    assert_eq!(row.error_message.as_deref(), Some("boom"));
    // RFC3339 round-trip preserves whole-second precision; chrono's
    // `to_rfc3339` emits sub-second precision so an exact `==` works.
    assert_eq!(row.started_at, started_at);
    assert_eq!(row.finished_at, Some(finished_at));

    Ok(())
}
