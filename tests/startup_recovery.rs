//! Integration test for T5.8 — startup recovery for orphan `Running`
//! rows.
//!
//! Per `docs/architecture/polling-loop.md` "Startup recovery":
//!
//! ```text
//! On `cupola start`:
//!   1. read every `ProcessRun` row where `state == Running`
//!   2. if `pid` is live, SIGKILL once
//!   3. mark the row `state=Failed`, `is_stale=true`,
//!      `error_message="orphaned at startup"`, `pid=NULL`,
//!      `finished_at=now()`
//!   4. start the polling loop
//! ```
//!
//! Per `docs/architecture/data-model.md`: `is_stale` is the persisted
//! "excluded from retry accounting" flag and is set by orphan recovery
//! on startup so a previous-daemon-crash row cannot consume retry budget
//! on the new daemon's first cycle.
//!
//! Per `docs/architecture/metadata.md`:
//!
//! - `is_stale`:       `SET true | startup recovery | orphaned Running rows on startup`
//! - `pid`:            `CLEAR    | startup recovery | orphaned Running row reconciled on daemon start`
//! - `finished_at`:    `SET      | startup recovery | orphaned Running row reconciled on daemon start`
//! - `error_message`:  `SET      | startup recovery | orphaned Running row reconciled on daemon start`
//!
//! Scope of this test (matches the issue's "primary verification:
//! Integration for DB reconciliation; E2E / manual for real PID kill
//! behavior if needed"):
//!
//! - Verify the DB transitions for several orphan rows in one shot
//!   — alive PID, dead PID, and NULL PID — because the spec covers all
//!   three preconditions and the row-level write is identical for each.
//! - Verify the `ProcessAlivePort` is invoked exactly when a row carries
//!   a PID, and that `kill` is only called for the live one. The fake
//!   port substitutes for the production `nix::sys::signal::kill`
//!   adapter, which a later slice owns.
//!
//! Out of scope:
//! - The production `ProcessAlivePort` adapter (the `nix`-backed
//!   implementation that calls SIGKILL) — explicitly listed as
//!   E2E / manual on the issue.
//! - Wiring `recover_orphans` into a `cupola start` command — no
//!   `Cmd::Start` variant exists yet; that belongs to the daemon-loop
//!   slice.

use std::sync::Mutex;

use anyhow::{Result, anyhow};
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_alive::ProcessAlivePort;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::recover_orphans::{
    ORPHAN_ERROR_MESSAGE, OrphanRecoveryResult, recover_orphans,
};
use cupola::domain::process_run::{NewProcessRun, ProcessRunKind};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

/// Fake `ProcessAlivePort` for the integration test.
///
/// `alive_pids` configures which PIDs the fake reports as alive; every
/// `kill` call is recorded so the test can assert that recovery only
/// killed the live PID and skipped the dead one.
struct FakeAlive {
    alive_pids: Vec<u32>,
    killed: Mutex<Vec<u32>>,
}

impl FakeAlive {
    fn new(alive_pids: Vec<u32>) -> Self {
        Self {
            alive_pids,
            killed: Mutex::new(Vec::new()),
        }
    }

    fn killed(&self) -> Result<Vec<u32>> {
        Ok(self
            .killed
            .lock()
            .map_err(|_| anyhow!("fake kill log mutex poisoned"))?
            .clone())
    }
}

impl ProcessAlivePort for FakeAlive {
    fn is_alive(&self, pid: u32) -> bool {
        self.alive_pids.contains(&pid)
    }

    fn kill(&self, pid: u32) -> Result<()> {
        self.killed
            .lock()
            .map_err(|_| anyhow!("fake kill log mutex poisoned"))?
            .push(pid);
        Ok(())
    }
}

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

/// `insert_running` does not write `pid` (Execute owns the post-spawn
/// PID write, which has not landed yet). Startup recovery, however, must
/// distinguish rows that carry a PID from rows that do not, so the test
/// sets the column directly to model the post-spawn-but-pre-crash state
/// the daemon would have left behind.
fn set_pid(db_path: &std::path::Path, run_id: i64, pid: u32) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE process_runs SET pid = ?1 WHERE id = ?2",
        params![i64::from(pid), run_id],
    )?;
    Ok(())
}

struct PersistedTerminal {
    state: String,
    is_stale: i64,
    pid: Option<i64>,
    error_message: Option<String>,
    finished_at: Option<String>,
}

fn read_terminal(db_path: &std::path::Path, run_id: i64) -> Result<PersistedTerminal> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, is_stale, pid, error_message, finished_at \
         FROM process_runs WHERE id = ?1",
        params![run_id],
        |row| {
            Ok(PersistedTerminal {
                state: row.get(0)?,
                is_stale: row.get(1)?,
                pid: row.get(2)?,
                error_message: row.get(3)?,
                finished_at: row.get(4)?,
            })
        },
    )?;
    Ok(row)
}

/// Primary T5.8 verification. Three pre-existing `Running` rows model
/// the orphan shapes a crashed daemon could leave behind:
///
/// 1. row A: PID set, OS reports alive  → kill once + mark Failed/stale
/// 2. row B: PID set, OS reports dead   → no kill + mark Failed/stale
/// 3. row C: PID NULL (Execute crashed before update_pid) → no kill +
///    mark Failed/stale
///
/// All three must end Failed + `is_stale = true` + `pid = NULL` +
/// `error_message = "orphaned at startup"` + `finished_at` populated.
/// Only PID A appears in the kill log.
#[test]
fn force_fails_orphan_running_rows_on_startup() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(808))?,
            "test setup precondition: a fresh Idle issue must be seeded",
        );
    }
    let issue_id = issue_id_for(&db_path, 808)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // Three orphan Running rows. Different `kind`s keep the (issue_id,
    // kind) `idx` derivation in `insert_running` happy without
    // hand-tuning each insert.
    let row_a = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::Design,
        causes: vec![],
    })?;
    let row_b = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::Impl,
        causes: vec![],
    })?;
    let row_c = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::DesignFix,
        causes: vec![],
    })?;

    set_pid(&db_path, row_a, 8001)?;
    set_pid(&db_path, row_b, 8002)?;
    // row_c left with pid = NULL (Execute crashed before update_pid).

    let alive = FakeAlive::new(vec![8001]);
    let result = recover_orphans(&process_repo, &alive)?;

    assert_eq!(
        result,
        OrphanRecoveryResult {
            recovered_count: 3,
            killed_pids: vec![8001],
        },
        "all three orphans must be recovered; only the live PID must appear in killed_pids",
    );

    assert_eq!(
        alive.killed()?,
        vec![8001],
        "kill must fire exactly once for the alive PID and not for the dead PID or the NULL PID row",
    );

    for run_id in [row_a, row_b, row_c] {
        let terminal = read_terminal(&db_path, run_id)?;
        assert_eq!(
            terminal.state, "Failed",
            "row {run_id}: orphan recovery must flip Running -> Failed",
        );
        assert_eq!(
            terminal.is_stale, 1,
            "row {run_id}: is_stale must be true so the orphan is excluded from retry accounting",
        );
        assert!(
            terminal.pid.is_none(),
            "row {run_id}: pid must be cleared per metadata.md startup-recovery row",
        );
        assert_eq!(
            terminal.error_message.as_deref(),
            Some(ORPHAN_ERROR_MESSAGE),
            "row {run_id}: error_message must match the polling-loop.md spec verbatim \
             (sourced from the same `ORPHAN_ERROR_MESSAGE` constant the use case writes, \
             so the test cannot drift if the spec wording ever changes)",
        );
        assert!(
            terminal.finished_at.is_some(),
            "row {run_id}: finished_at must be stamped on terminal transitions",
        );
    }

    let still_running = process_repo.list_running()?;
    assert!(
        still_running.is_empty(),
        "no Running rows must remain after startup recovery; got {} row(s)",
        still_running.len(),
    );

    Ok(())
}
