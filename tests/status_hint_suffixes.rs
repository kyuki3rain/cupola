//! Integration tests for the recovery-hint suffixes documented in
//! `docs/commands/status.md` for `Paused` and `Closed` rows (issue
//! #129, M19).
//!
//! The doc requires:
//!
//! - `Paused` rows emit `hint: cupola reset {N}`.
//! - `Closed` rows emit `hint: reopen on tracker, then cupola reset {N}`.
//!
//! `tests/status_all.rs` already pins the `Paused` suffix via a
//! contains-assert; this file complements that with dedicated
//! per-state coverage so a regression in either branch surfaces as
//! one obvious failure (which test broke), not a single broad
//! failure with multiple possible causes.

mod common;

use common::{TestResult, init_repo, run_cmd};
use rusqlite::{Connection, params};

fn seed_terminal_issue(
    db_path: &std::path::Path,
    tracker_issue_number: i64,
    state: &str,
    last_init_error: Option<&str>,
) -> TestResult {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "INSERT INTO issues ( \
            tracker_issue_number, state, feature_name, weight, \
            frozen_issue_title, frozen_issue_body, frozen_issue_labels_json, \
            last_init_error, \
            created_at, updated_at \
         ) VALUES (?1, ?2, ?3, 'medium', '', '', '[]', ?4, ?5, ?5)",
        params![
            tracker_issue_number,
            state,
            format!("issue-{tracker_issue_number}"),
            last_init_error,
            "2026-05-12T00:00:00Z",
        ],
    )?;
    Ok(())
}

#[test]
fn paused_row_emits_cupola_reset_hint() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    seed_terminal_issue(&db_path, 38, "Paused", Some("timeout in design"))?;

    let output = run_cmd(tmp.path(), &["status", "--all"])?;
    assert!(
        output.status.success(),
        "expected `cupola status --all` to succeed; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let issue_line = stdout
        .lines()
        .find(|line| line.starts_with("  #38"))
        .unwrap_or_else(|| panic!("expected per-issue line for Paused #38; got stdout:\n{stdout}"));

    assert!(
        issue_line.contains("Paused"),
        "expected `Paused` state in line; got: {issue_line}",
    );
    assert!(
        issue_line.contains("hint: cupola reset 38"),
        "expected documented Paused-row hint suffix; got: {issue_line}",
    );
    Ok(())
}

#[test]
fn closed_row_emits_reopen_then_reset_hint() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    seed_terminal_issue(&db_path, 39, "Closed", None)?;

    let output = run_cmd(tmp.path(), &["status", "--all"])?;
    assert!(
        output.status.success(),
        "expected `cupola status --all` to succeed; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let issue_line = stdout
        .lines()
        .find(|line| line.starts_with("  #39"))
        .unwrap_or_else(|| panic!("expected per-issue line for Closed #39; got stdout:\n{stdout}"));

    assert!(
        issue_line.contains("Closed"),
        "expected `Closed` state in line; got: {issue_line}",
    );
    assert!(
        issue_line.contains("hint: reopen on tracker, then cupola reset 39"),
        "expected documented Closed-row hint suffix; got: {issue_line}",
    );
    Ok(())
}

#[test]
fn completed_row_emits_no_hint_suffix() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    seed_terminal_issue(&db_path, 40, "Completed", None)?;

    let output = run_cmd(tmp.path(), &["status", "--all"])?;
    assert!(
        output.status.success(),
        "expected `cupola status --all` to succeed; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let issue_line = stdout
        .lines()
        .find(|line| line.starts_with("  #40"))
        .unwrap_or_else(|| {
            panic!("expected per-issue line for Completed #40; got stdout:\n{stdout}")
        });

    // `Completed` rows are intentionally hint-free per the doc —
    // the documented hint suffixes only apply to `Paused` and
    // `Closed`. A regression that mislabeled `Completed` with
    // either hint would surface here.
    assert!(
        !issue_line.contains("hint:"),
        "Completed rows must not carry a hint suffix; got: {issue_line}",
    );
    Ok(())
}
