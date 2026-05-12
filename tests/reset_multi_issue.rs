//! Integration tests for `cupola reset <issue>...` multi-issue dispatch
//! (issue #131).
//!
//! T7.7 / T7.8 landed `cupola reset N [--hard]` as a single-issue CLI;
//! `docs/commands/reset.md`'s `Usage` already advertised `<issue>...`.
//! This test crate pins the multi-issue contract:
//!
//! - Each issue argument runs through the same use case in argv order.
//! - A per-issue failure (wrong state, unknown issue) is reported and the
//!   remaining issues still execute. The overall exit code is 1 if any
//!   per-issue step failed.
//! - Soft path renders the documented `reset issue #N: <prev> → Idle`
//!   line per success.

mod common;

use std::path::Path;

use common::{TestResult, init_repo, run_cmd};
use rusqlite::{Connection, params};

/// Insert one row directly into `issues`, mirroring the helper in
/// `tests/reset_command.rs`. Kept local so this test crate does not lean
/// on a sibling test file's private surface.
fn seed_issue(db_path: &Path, issue_number: u64, state: &str, run_generation: i64) -> TestResult {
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
         ) VALUES (?1, ?2, ?3, 'medium', NULL, 0, NULL, ?4, 0,
                   '', '', '[]', ?5, ?5)",
        params![
            issue_number_i64,
            state,
            format!("issue-{issue_number}"),
            run_generation,
            "2026-05-03T00:00:00Z",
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

/// Two `Paused` issues passed in one invocation both end up `Idle` and
/// each gets its own per-issue success line on stdout, in argv order.
#[test]
fn reset_resets_two_paused_issues_in_one_invocation() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    seed_issue(&db_path, 38, "Paused", 0)?;
    seed_issue(&db_path, 41, "Paused", 0)?;

    let output = run_cmd(tmp.path(), &["reset", "38", "41"])?;
    assert!(
        output.status.success(),
        "expected `cupola reset 38 41` to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    let line_38 = stdout
        .find("reset issue #38: Paused → Idle")
        .ok_or_else(|| format!("missing per-issue line for #38; got:\n{stdout}"))?;
    let line_41 = stdout
        .find("reset issue #41: Paused → Idle")
        .ok_or_else(|| format!("missing per-issue line for #41; got:\n{stdout}"))?;
    assert!(
        line_38 < line_41,
        "expected per-issue lines in argv order; got:\n{stdout}",
    );

    assert_eq!(read_state(&db_path, 38)?, "Idle");
    assert_eq!(read_state(&db_path, 41)?, "Idle");

    Ok(())
}

/// One issue is in a wrong state and the other is `Paused`. The wrong-state
/// issue is reported as an error but the `Paused` issue still resets. The
/// command exits 1 because at least one per-issue step failed.
#[test]
fn reset_continues_after_per_issue_failure_and_exits_one() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    seed_issue(&db_path, 38, "DesignRunning", 0)?;
    seed_issue(&db_path, 41, "Paused", 0)?;

    let output = run_cmd(tmp.path(), &["reset", "38", "41"])?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "expected exit 1 when one per-issue reset fails; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("cannot reset issue #38") && stderr.contains("DesignRunning"),
        "expected wrong-state error for #38 on stderr; got: {stderr}",
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("reset issue #41: Paused → Idle"),
        "expected #41 to still reset after #38's failure; got:\n{stdout}",
    );

    assert_eq!(
        read_state(&db_path, 38)?,
        "DesignRunning",
        "wrong-state row must be left untouched",
    );
    assert_eq!(
        read_state(&db_path, 41)?,
        "Idle",
        "second issue must reset even after the first failed",
    );

    Ok(())
}

/// An unknown-issue argument before a valid `Paused` one: the unknown
/// row is reported as an error and the valid one still resets.
#[test]
fn reset_continues_after_unknown_issue_failure() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    seed_issue(&db_path, 41, "Paused", 0)?;

    let output = run_cmd(tmp.path(), &["reset", "999", "41"])?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "expected exit 1 when an unknown issue is mixed in; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("unknown issue #999"),
        "expected unknown-issue error for #999 on stderr; got: {stderr}",
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("reset issue #41: Paused → Idle"),
        "expected #41 to still reset after #999's failure; got:\n{stdout}",
    );

    assert_eq!(read_state(&db_path, 41)?, "Idle");

    Ok(())
}

/// `cupola reset` with no issue arguments fails clap's `required = true`
/// guard. Pins that the multi-issue change does not silently accept an
/// empty argv (which would no-op rather than refuse).
#[test]
fn reset_with_no_issues_fails_at_argv_parsing() -> TestResult {
    let tmp = init_repo()?;

    let output = run_cmd(tmp.path(), &["reset"])?;
    assert!(
        !output.status.success(),
        "expected `cupola reset` (no args) to fail; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    Ok(())
}
