//! Integration test for `cupola reset`'s stale-PID gate (#133 / M37).
//!
//! Mirrors `tests/init_stale_pid.rs` on the `reset` side: a daemon that
//! crashed without unlinking its PID file must not block subsequent
//! `cupola reset` invocations indefinitely. The gate parses the PID,
//! probes liveness, and unlinks the file when the PID is definitely
//! dead — matching what `cupola status` already does.

mod common;

use std::path::Path;

use common::{TestResult, init_repo, run_cmd};
use rusqlite::{Connection, params};

/// Out-of-range PID that the kernel will never return; rejected by the
/// daemon gate's validity bounds (any value strictly greater than
/// `i32::MAX` is refused pre-probe) so this is guaranteed-stale without
/// risking a `kill(pid, 0)` against an unrelated process. Mirrors the
/// constant in `tests/init_stale_pid.rs`.
const DEFINITELY_DEAD_PID: u32 = i32::MAX as u32 + 1;

fn seed_paused_issue(db_path: &Path, issue_number: u64) -> TestResult {
    let issue_number_i64 = i64::try_from(issue_number)
        .map_err(|_| format!("issue_number {issue_number} does not fit in i64"))?;
    let conn = Connection::open(db_path)?;
    conn.execute(
        "INSERT INTO issues (
            tracker_issue_number, state, feature_name, weight,
            worktree_path, init_failure_count, last_init_error,
            run_generation, ci_fix_count,
            frozen_issue_title, frozen_issue_body, frozen_issue_labels_json,
            created_at, updated_at
         ) VALUES (?1, 'Paused', ?2, 'medium', NULL, 0, NULL, 0, 0,
                   '', '', '[]', ?3, ?3)",
        params![
            issue_number_i64,
            format!("issue-{issue_number}"),
            "2026-05-12T00:00:00Z",
        ],
    )?;
    Ok(())
}

fn read_state(db_path: &Path, issue_number: u64) -> Result<String, Box<dyn std::error::Error>> {
    let issue_number_i64 = i64::try_from(issue_number)
        .map_err(|_| format!("issue_number {issue_number} does not fit in i64"))?;
    let conn = Connection::open(db_path)?;
    let state: String = conn.query_row(
        "SELECT state FROM issues WHERE tracker_issue_number = ?1",
        params![issue_number_i64],
        |row| row.get(0),
    )?;
    Ok(state)
}

#[test]
fn reset_treats_definitely_dead_pid_file_as_stale_and_proceeds() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    seed_paused_issue(&db_path, 42)?;

    // Stale PID file: same shape `cupola start` writes, but the PID is
    // out of the kernel's allocatable range so the daemon gate treats
    // it as dead before invoking the liveness probe.
    let pid_path = tmp.path().join(".cupola/cupola.pid");
    std::fs::write(
        &pid_path,
        format!("{DEFINITELY_DEAD_PID}\nforeground\n").as_bytes(),
    )?;

    let output = run_cmd(tmp.path(), &["reset", "42"])?;
    assert!(
        output.status.success(),
        "expected `cupola reset 42` to succeed with a stale PID file; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    assert!(
        !pid_path.exists(),
        "stale PID file must be removed by the daemon-running gate",
    );

    // Verify the soft-reset transaction actually ran — i.e. the gate
    // did not just exit early without doing the work.
    let state = read_state(&db_path, 42)?;
    assert_eq!(state, "Idle", "expected the row to be reset to Idle");

    Ok(())
}
