//! Integration test for P-PR.1 — Execute-owned immediate `pid` write.
//!
//! Per `docs/architecture/metadata.md` ("pid SET / Execute / after
//! successful spawn") the `process_runs.pid` column has a single
//! Execute-owned write surface that fires right after
//! `AgentRunner::spawn` returns the handle, plus a `NULL` clear on
//! every terminal write surface (`mark_succeeded` / `mark_failed` /
//! `mark_stale`). The `cupola status` per-issue line renders
//! `pid:<N> (alive|dead)` by picking the latest non-NULL `pid` from
//! `state = 'Running'` rows for an issue, so a regression that left
//! `pid` NULL after admission would silently degrade the renderer to
//! `pid:-`.
//!
//! This file pins the storage primitive only: the freshly-spawned-row
//! UPDATE round-trips through `SELECT pid`, and the terminal-row case
//! is absorbed silently per the port comment (pure observability — a
//! row reaped between spawn and this write is no longer interesting).
//! Wiring at the `admit_spawn` call site is exercised by
//! `tests/status_shows_pid_after_spawn.rs`; folding both into one file
//! would couple a SQL contract test to a cycle-wiring regression and
//! leave each gate with less than one failing test per shipping bug.

use anyhow::Result;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
// Trait imports must be in scope so the method calls below resolve.
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::domain::process_run::{NewProcessRun, ProcessRunKind};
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

fn select_pid(db_path: &std::path::Path, run_id: i64) -> Result<Option<i64>> {
    let conn = Connection::open(db_path)?;
    let pid = conn.query_row(
        "SELECT pid FROM process_runs WHERE id = ?1",
        params![run_id],
        |row| row.get::<_, Option<i64>>(0),
    )?;
    Ok(pid)
}

/// Primary P-PR.1 verification. After `insert_running` admits a row
/// (`pid` is NULL per the admission default) and `set_pid` fires with
/// the spawned handle's PID, the column must round-trip the exact
/// value through a literal SELECT. Asserting against `SELECT pid`
/// (rather than re-decoding through `list_running`) keeps the test
/// honest if the row decoder later grows a u32 conversion that could
/// mask a regression on the column itself.
#[test]
fn set_pid_persists_pid_on_running_row() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(303))?,
            "test setup precondition: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(&db_path, 303)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let run_id = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::Design,
        causes: vec![],
    })?;

    // Precondition: admission leaves `pid` NULL per the data-model
    // doc. A regression in `insert_running` that pre-populated `pid`
    // would mask the round-trip this slice introduces.
    assert_eq!(
        select_pid(&db_path, run_id)?,
        None,
        "pid must be NULL at admission; insert_running cannot know the spawned handle yet",
    );

    process_repo.set_pid(run_id, 12345)?;

    assert_eq!(
        select_pid(&db_path, run_id)?,
        Some(12345),
        "set_pid must persist the exact pid argument on the Running row",
    );

    Ok(())
}

/// Terminal-row case: `set_pid` against a `Failed` row must return
/// `Ok` and leave the column untouched. The port-level contract is
/// pure observability — a row that was reaped (stale guard, parse
/// failure, startup recovery) between the spawn return and this
/// write is no longer interesting to display, and the renderer's
/// `pid:-` fallback is the correct degraded view. Surfacing the
/// 0-row UPDATE as `Err` (like every other terminal write surface
/// does) would convert a status-display glitch into a cycle-fatal
/// error in `admit_spawn`'s call site.
///
/// The `pid` column must also stay at whatever the terminal writer
/// left behind. Every terminal write surface in this adapter
/// (`mark_failed` here, `mark_succeeded` / `mark_stale` elsewhere)
/// clears `pid` to NULL as part of the same UPDATE; a regression
/// that allowed `set_pid`'s value to "leak past" the `state =
/// 'Running'` gate would re-populate `pid` on an already-finalised
/// row and surface a still-running pid in `cupola status` for a
/// ProcessRun the daemon has already discarded.
#[test]
fn set_pid_on_failed_row_is_ok_and_leaves_pid_null() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(404))?);
    }
    let issue_id = issue_id_for(&db_path, 404)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let run_id = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::Impl,
        causes: vec![],
    })?;
    // Walk the row to `Failed` via the production write path so a
    // regression in `mark_failed`'s `pid CLEAR` would surface here
    // rather than via a separate harness write.
    process_repo.mark_failed(run_id, "agent exited with code 1", None)?;
    assert_eq!(
        select_pid(&db_path, run_id)?,
        None,
        "test setup precondition: mark_failed clears pid to NULL",
    );

    // The under-test invocation. Must return Ok despite the row no
    // longer being Running.
    let result = process_repo.set_pid(run_id, 99999);
    assert!(
        result.is_ok(),
        "set_pid on a terminal row must be Ok (pure observability); got {result:?}",
    );

    assert_eq!(
        select_pid(&db_path, run_id)?,
        None,
        "set_pid must not re-populate pid past the Running gate; \
         mark_failed already cleared it and a leak would surface a \
         still-running pid in cupola status",
    );

    Ok(())
}
