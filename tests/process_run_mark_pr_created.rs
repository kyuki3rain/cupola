//! Integration test for T6.4 — Persist `pr_number` and `acted_on_output`.
//!
//! Per `docs/tasks.md` (T6.4) and the issue body: `Integration`. The data
//! model (`docs/architecture/data-model.md`) names this the deferred
//! Execute-owned write that closes the PR-producing chain:
//!
//! 1. Resolve flips `Running` → `Succeeded`, persists `parsed_output =
//!    PrDraft`, and leaves `acted_on_output = false`.
//! 2. Decide emits `Push + CreatePr`.
//! 3. Execute performs them and, on success, writes `pr_number` and
//!    `acted_on_output = true`.
//!
//! This slice introduces the storage primitive for step 3. The future
//! Execute-side wiring that calls `mark_pr_created` after a successful
//! `CreatePr` is the job of a later slice (the `PostProcessingAction::CreatePr`
//! variant + dispatcher arm). Pinning the persistence shape now means that
//! wiring slice can plug straight into a tested write surface.
//!
//! The setup walks the production write paths up to the row's pre-persist
//! shape — `insert_running` (Execute admission) followed by `mark_succeeded`
//! with `ParsedOutput::PrDraft` (Resolve success) — rather than hand-writing
//! the row via SQL. A buggy `mark_succeeded` that left `acted_on_output`
//! unset to a non-zero value, or a buggy `insert_running` that violated the
//! same default, would surface here as an unrelated failure rather than
//! masking a `mark_pr_created` regression.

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
use cupola::domain::process_run::{NewProcessRun, ParsedOutput, ProcessRunKind};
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

fn issue_id_for(db_path: &std::path::Path, tracker_issue_number: u64) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

/// Read the columns `mark_pr_created` writes (and the adjacent ones it
/// must leave alone) directly through SQL. The query is deliberately
/// projection-by-column rather than reusing `list_running`: that read
/// filters on `state='Running'` and would skip the Succeeded row under
/// test, which would silently mask any regression that flipped the row
/// back to `Running` instead of leaving it `Succeeded`.
struct PersistedRow {
    state: String,
    is_stale: i64,
    pid: Option<i64>,
    session_id: Option<String>,
    pr_number: Option<i64>,
    parsed_output_json: Option<String>,
    acted_on_output: i64,
    error_message: Option<String>,
    finished_at: Option<String>,
}

fn read_row(db_path: &std::path::Path, run_id: i64) -> Result<PersistedRow> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, is_stale, pid, session_id, pr_number, parsed_output, \
                acted_on_output, error_message, finished_at \
         FROM process_runs WHERE id = ?1",
        params![run_id],
        |row| {
            Ok(PersistedRow {
                state: row.get(0)?,
                is_stale: row.get(1)?,
                pid: row.get(2)?,
                session_id: row.get(3)?,
                pr_number: row.get(4)?,
                parsed_output_json: row.get(5)?,
                acted_on_output: row.get(6)?,
                error_message: row.get(7)?,
                finished_at: row.get(8)?,
            })
        },
    )?;
    Ok(row)
}

/// Primary T6.4 verification. After Resolve has flipped a Design run to
/// `Succeeded` with `parsed_output = PrDraft` and the deferred
/// post-processing chain (`Push + CreatePr`) has succeeded, Execute must
/// persist:
///
/// 1. `pr_number = Some(N)` — the GitHub PR number `create_or_find_pr`
///    returned;
/// 2. `acted_on_output = true` — signalling "all post-processing for the
///    run completed" per `docs/architecture/metadata.md`'s `acted_on_output`
///    table.
///
/// And it must leave every other column untouched: `state` stays
/// `Succeeded`, `is_stale` stays false, `parsed_output` keeps the exact
/// `PrDraft` payload Resolve wrote, `session_id` keeps the authoritative
/// final id, and the never-set columns (`pid`, `error_message`) stay
/// NULL. Asserting the leave-alone columns explicitly catches a
/// regression that shoehorned extra writes into the same UPDATE.
#[test]
fn mark_pr_created_persists_pr_number_and_flips_acted_on_output() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    // Seed the FK target via the production IssueRepository write path.
    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(606))?,
            "test setup precondition: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(&db_path, 606)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // Walk the production write paths up to the row's pre-persist shape.
    let run_id = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::Design,
        causes: vec![],
    })?;
    let parsed = ParsedOutput::PrDraft {
        pr_title: "T6.4 deferred persist".to_string(),
        pr_body: "closes #36".to_string(),
    };
    process_repo.mark_succeeded(run_id, &parsed, Some("session-final-abc"))?;

    // Sanity-check the precondition: Resolve has produced the row shape
    // Decide will see (`Succeeded`, `acted_on_output = false`,
    // `pr_number = NULL`). A regression in `mark_succeeded` that
    // pre-flipped `acted_on_output` would otherwise mask the gate this
    // slice introduces.
    let pre = read_row(&db_path, run_id)?;
    assert_eq!(pre.state, "Succeeded");
    assert_eq!(pre.acted_on_output, 0);
    assert_eq!(pre.pr_number, None);

    // The deferred Execute write under test.
    process_repo.mark_pr_created(run_id, 4242)?;

    let post = read_row(&db_path, run_id)?;

    // (1) and (2) — the columns this slice owns.
    assert_eq!(
        post.pr_number,
        Some(4242),
        "pr_number must be persisted as the value mark_pr_created received",
    );
    assert_eq!(
        post.acted_on_output, 1,
        "acted_on_output must flip to true once the PR-producing chain completes",
    );

    // Leave-alone columns. Each is asserted individually because a
    // regression that, say, also cleared `parsed_output` or re-flipped
    // `state` to `Running` would slip past a coarser "row still exists"
    // check.
    assert_eq!(
        post.state, "Succeeded",
        "state must remain Succeeded; mark_pr_created is a deferred persist, not a re-resolve",
    );
    assert_eq!(
        post.is_stale, 0,
        "is_stale stays false; the stale guard owns its own write surface",
    );
    assert!(
        post.pid.is_none(),
        "pid was already cleared by Resolve and must not be repopulated",
    );
    assert_eq!(
        post.session_id.as_deref(),
        Some("session-final-abc"),
        "session_id must remain the authoritative final id Resolve persisted",
    );
    let parsed_persisted: ParsedOutput = serde_json::from_str(
        post.parsed_output_json
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("expected parsed_output JSON, got NULL"))?,
    )?;
    assert_eq!(
        parsed_persisted, parsed,
        "parsed_output must remain the PrDraft Resolve persisted; Decide \
         re-uses it on crash-replay to re-emit Push + CreatePr",
    );
    assert!(
        post.error_message.is_none(),
        "success path must not leave an error_message behind",
    );
    assert!(
        post.finished_at.is_some(),
        "finished_at was stamped by Resolve and must remain set",
    );

    Ok(())
}

/// `mark_pr_created` must be gated by `state = 'Succeeded' AND
/// acted_on_output = 0`. The crash-replay contract (per
/// `docs/architecture/polling-loop.md`) is that a row already past this
/// boundary should not be silently overwritten — Decide's gate is what
/// re-fires the chain after a crash, and a no-op match here would mean
/// the gate has been violated. Surfacing it as `Err` matches the
/// contract every other terminal write surface in this trait carries
/// (mark_succeeded / mark_failed / mark_stale all return `Err` on a
/// no-op match for the same reason).
#[test]
fn mark_pr_created_returns_err_and_keeps_row_when_already_acted() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(707))?);
    }
    let issue_id = issue_id_for(&db_path, 707)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let run_id = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::Impl,
        causes: vec![],
    })?;
    let parsed = ParsedOutput::PrDraft {
        pr_title: "first persist".to_string(),
        pr_body: "body".to_string(),
    };
    process_repo.mark_succeeded(run_id, &parsed, None)?;

    process_repo.mark_pr_created(run_id, 99)?;

    // Re-fire on a row already in the post-persist shape.
    let result = process_repo.mark_pr_created(run_id, 100);
    assert!(
        result.is_err(),
        "second mark_pr_created on the same row must surface as Err so \
         a contract violation is visible, not swallowed",
    );

    // The first call's values must survive — a regression that allowed
    // the second UPDATE to land would silently overwrite an already-
    // persisted PR number with the new one.
    let row = read_row(&db_path, run_id)?;
    assert_eq!(
        row.pr_number,
        Some(99),
        "the first call's pr_number must persist; the second call must not overwrite",
    );
    assert_eq!(row.acted_on_output, 1);

    Ok(())
}
