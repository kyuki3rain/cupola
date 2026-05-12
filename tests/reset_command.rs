//! Integration tests for `cupola reset` soft reset (T7.7).
//!
//! The smallest vertical slice that satisfies `docs/commands/reset.md`'s
//! "State reset (always done, even without `--hard`)" section: take a
//! `Paused` (or `Closed`) issue back to `Idle` while clearing the
//! retry-history footprint columns. `--hard` cleanup, multi-issue
//! reporting variations, and the `Closed`-on-tracker reopen check are
//! deliberately deferred to T7.8 / later slices.

mod common;

use std::path::Path;

use common::{TestResult, init_repo, run_cmd};
use rusqlite::{Connection, params};

/// Insert one row directly into `issues` so the test can stage a
/// terminal/non-`Idle` row that Discover would never produce on its own.
/// Keeping the SQL local to the test crate avoids tying the integration
/// surface to repository-method signatures that may change as later
/// slices grow `IssueRepository`.
fn seed_issue(
    db_path: &Path,
    issue_number: u64,
    state: &str,
    run_generation: i64,
    ci_fix_count: i64,
    init_failure_count: i64,
    last_init_error: Option<&str>,
) -> TestResult {
    // Match the production adapter's `i64::try_from` discipline (see
    // `src/adapter/outbound/sqlite/issue_repository.rs`) instead of `as
    // i64` so a future test that picks an out-of-range issue number gets
    // an explicit failure rather than a silently truncated row that
    // diverges from what the production code path would write.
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
         ) VALUES (?1, ?2, ?3, 'medium', NULL, ?4, ?5, ?6, ?7,
                   '', '', '[]', ?8, ?8)",
        params![
            issue_number_i64,
            state,
            format!("issue-{issue_number}"),
            init_failure_count,
            last_init_error,
            run_generation,
            ci_fix_count,
            "2026-05-03T00:00:00Z",
        ],
    )?;
    Ok(())
}

/// Snapshot of the columns soft reset is contracted to mutate. Naming
/// it lets each test read the projection by field instead of by tuple
/// position, which keeps the assertions readable as the column set
/// might grow in T7.8.
struct ResetColumns {
    state: String,
    run_generation: i64,
    ci_fix_count: i64,
    init_failure_count: i64,
    last_init_error: Option<String>,
}

/// Read back the columns soft reset must mutate, so each test asserts on
/// the same projection without copy-pasting the SELECT five times.
fn read_reset_columns(
    db_path: &Path,
    issue_number: u64,
) -> Result<ResetColumns, Box<dyn std::error::Error>> {
    let issue_number_i64 = i64::try_from(issue_number)
        .map_err(|_| format!("issue_number {issue_number} does not fit in i64"))?;
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, run_generation, ci_fix_count, init_failure_count, last_init_error
         FROM issues WHERE tracker_issue_number = ?1",
        params![issue_number_i64],
        |row| {
            Ok(ResetColumns {
                state: row.get(0)?,
                run_generation: row.get(1)?,
                ci_fix_count: row.get(2)?,
                init_failure_count: row.get(3)?,
                last_init_error: row.get(4)?,
            })
        },
    )?;
    Ok(row)
}

#[test]
fn reset_returns_paused_issue_to_idle_and_clears_retry_columns() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Stage a Paused row that has accumulated retry-history footprint:
    // run_generation will be incremented, ci_fix_count and
    // init_failure_count must reset to 0, last_init_error must clear.
    seed_issue(&db_path, 42, "Paused", 0, 3, 2, Some("boom"))?;

    let output = run_cmd(tmp.path(), &["reset", "42"])?;
    assert!(
        output.status.success(),
        "expected `cupola reset 42` to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("reset issue #42: Paused → Idle"),
        "expected stdout to announce `reset issue #42: Paused → Idle`; got:\n{stdout}",
    );

    let row = read_reset_columns(&db_path, 42)?;
    assert_eq!(row.state, "Idle", "issue must land back in Idle");
    assert_eq!(row.run_generation, 1, "run_generation must increment by 1");
    assert_eq!(row.ci_fix_count, 0, "ci_fix_count must reset to 0");
    assert_eq!(
        row.init_failure_count, 0,
        "init_failure_count must reset to 0"
    );
    assert!(
        row.last_init_error.is_none(),
        "last_init_error must clear to NULL, got {:?}",
        row.last_init_error,
    );

    Ok(())
}

#[test]
fn reset_returns_closed_issue_to_idle() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // `Closed` is the second state that soft reset accepts per
    // `docs/commands/reset.md`. The tracker-reopen precondition is out
    // of scope for this slice, so only the structural state-reset path
    // is exercised here.
    seed_issue(&db_path, 7, "Closed", 5, 0, 0, None)?;

    let output = run_cmd(tmp.path(), &["reset", "7"])?;
    assert!(
        output.status.success(),
        "expected `cupola reset 7` to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("reset issue #7: Closed → Idle"),
        "expected stdout to announce `reset issue #7: Closed → Idle`; got:\n{stdout}",
    );

    let row = read_reset_columns(&db_path, 7)?;
    assert_eq!(row.state, "Idle");
    assert_eq!(
        row.run_generation, 6,
        "run_generation must increment from 5 to 6 even when other counters are already 0",
    );

    Ok(())
}

#[test]
fn reset_refuses_with_exit_1_when_issue_is_not_paused_or_closed() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // `DesignRunning` is one of the active workflow states; per the
    // spec, soft reset must refuse and leave the row untouched.
    seed_issue(&db_path, 11, "DesignRunning", 0, 0, 0, None)?;

    let output = run_cmd(tmp.path(), &["reset", "11"])?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "expected exit 1 for wrong-state reset; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("cannot reset issue #11") && stderr.contains("DesignRunning"),
        "expected wrong-state error mentioning the current state; got: {stderr}",
    );

    // The row must remain exactly as seeded — no partial reset on refusal.
    let row = read_reset_columns(&db_path, 11)?;
    assert_eq!(row.state, "DesignRunning");
    assert_eq!(row.run_generation, 0);

    Ok(())
}

#[test]
fn reset_refuses_with_exit_1_when_issue_is_unknown() -> TestResult {
    let tmp = init_repo()?;

    let output = run_cmd(tmp.path(), &["reset", "999"])?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "expected exit 1 for unknown issue; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("unknown issue #999"),
        "expected unknown-issue error message; got: {stderr}",
    );

    Ok(())
}

#[test]
fn reset_refuses_with_exit_3_when_daemon_pid_file_is_present() -> TestResult {
    // The daemon-running guard owns its own exit code (3) so callers can
    // distinguish "stop the daemon first" from generic input errors
    // without parsing stderr. This test pins both the exit code and the
    // documented message wording so a future refactor of the CLI ↔
    // application error rendering cannot silently regress either.
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Stage a row that *would* be reset on a normal run, so the test
    // proves the guard short-circuits before the soft-reset transaction.
    seed_issue(&db_path, 42, "Paused", 0, 0, 0, None)?;

    // Simulate a live daemon by writing the *current* process's PID
    // into the file. The new stale-PID gate (see
    // `src/application/daemon_gate.rs`) only blocks when the PID maps
    // to a running process; a fictional PID like `12345` would now be
    // treated as stale and cleaned up rather than refused.
    let live_pid = std::process::id();
    std::fs::write(
        tmp.path().join(".cupola/cupola.pid"),
        format!("{live_pid}\nforeground\n").as_bytes(),
    )?;

    let output = run_cmd(tmp.path(), &["reset", "42"])?;
    assert_eq!(
        output.status.code(),
        Some(3),
        "expected exit 3 when the daemon pid file is present; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("cupola is running") && stderr.contains("cupola stop"),
        "expected daemon-running error pointing the user at `cupola stop`; got: {stderr}",
    );

    // The guard must short-circuit before the soft-reset transaction, so
    // the row stays in `Paused` with its retry counters intact.
    let row = read_reset_columns(&db_path, 42)?;
    assert_eq!(
        row.state, "Paused",
        "row must remain Paused when the daemon-running guard refuses",
    );
    assert_eq!(
        row.run_generation, 0,
        "run_generation must not advance when the guard refuses",
    );

    Ok(())
}
