//! Integration tests for `cupola status --all` (issue #128).
//!
//! `docs/commands/status.md` documents the `--all` flag as the lever that
//! removes the terminal-state filter from the active-issue listing. The
//! tests below seed one row in each "displayed by default" / "hidden by
//! default" bucket and check that:
//!
//! - without `--all`, terminal rows (`Paused`, `Closed`) are filtered out,
//! - with `--all`, the same rows show up alongside the active rows.
//!
//! Each test follows the seeding pattern already established by
//! `tests/status_command.rs`: `Discover` for `Idle` rows, a direct SQL
//! `INSERT` for terminal rows the state machine cannot produce without
//! driving the daemon.

mod common;

use common::{TestResult, init_repo, run_cmd};
use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
use cupola::application::discover;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::OpenIssueRecord;
use rusqlite::{Connection, params};

/// Insert one row into `issues` in a terminal state. `Paused` and `Closed`
/// are the two states the AC calls out — the active-state filter in
/// `list_active_issues` collapses them together with `Completed`, so
/// exercising both branches here pins the SQL filter from both sides.
fn seed_terminal_issue(
    db_path: &std::path::Path,
    tracker_issue_number: i64,
    state: &str,
    last_init_error: Option<&str>,
) -> TestResult {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "INSERT INTO issues (
            tracker_issue_number, state, feature_name, weight,
            frozen_issue_title, frozen_issue_body, frozen_issue_labels_json,
            last_init_error,
            created_at, updated_at
         ) VALUES (?1, ?2, ?3, 'medium', '', '', '[]', ?4, ?5, ?5)",
        params![
            tracker_issue_number,
            state,
            format!("issue-{tracker_issue_number}"),
            last_init_error,
            "2026-05-11T00:00:00Z",
        ],
    )?;
    Ok(())
}

#[test]
fn status_without_all_flag_hides_paused_and_closed_rows() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Seed one `Idle` row via Discover and two terminal rows (`Paused`,
    // `Closed`) via direct SQL. The active-state filter must keep only
    // the `Idle` row in the default listing.
    {
        let conn = bootstrap(&db_path)?;
        let repo = SqliteIssueRepository::new(conn);
        let inserted = discover::insert_new_ready_issues(
            &repo,
            &[OpenIssueRecord {
                issue_number: 10,
                title: "Active idle issue".into(),
                body: String::new(),
                labels: vec!["agent:ready".into()],
                weight: Some(TaskWeight::Medium),
                has_ready_label: true,
            }],
        )?;
        assert_eq!(inserted, 1);
    }
    seed_terminal_issue(&db_path, 38, "Paused", Some("timeout in design"))?;
    seed_terminal_issue(&db_path, 39, "Closed", None)?;

    let output = run_cmd(tmp.path(), &["status"])?;
    assert!(
        output.status.success(),
        "expected `cupola status` to succeed; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    let issue_lines: Vec<&str> = stdout
        .lines()
        .filter(|line| line.starts_with("  #"))
        .collect();
    assert_eq!(
        issue_lines,
        vec!["  #10  Idle"],
        "default listing must hide terminal-state rows; got stdout:\n{stdout}",
    );
    assert!(
        !stdout.contains("#38"),
        "Paused #38 must not appear without --all; got stdout:\n{stdout}",
    );
    assert!(
        !stdout.contains("#39"),
        "Closed #39 must not appear without --all; got stdout:\n{stdout}",
    );

    Ok(())
}

#[test]
fn status_with_all_flag_includes_paused_and_closed_rows() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let repo = SqliteIssueRepository::new(conn);
        let inserted = discover::insert_new_ready_issues(
            &repo,
            &[OpenIssueRecord {
                issue_number: 10,
                title: "Active idle issue".into(),
                body: String::new(),
                labels: vec!["agent:ready".into()],
                weight: Some(TaskWeight::Medium),
                has_ready_label: true,
            }],
        )?;
        assert_eq!(inserted, 1);
    }
    seed_terminal_issue(&db_path, 38, "Paused", Some("timeout in design"))?;
    seed_terminal_issue(&db_path, 39, "Closed", None)?;

    let output = run_cmd(tmp.path(), &["status", "--all"])?;
    assert!(
        output.status.success(),
        "expected `cupola status --all` to succeed; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);

    // Verify ordering and per-state rendering in one pass: ascending
    // `tracker_issue_number` means `#10` precedes `#38` precedes `#39`,
    // and the documented hint suffix differs per terminal state.
    let issue_lines: Vec<&str> = stdout
        .lines()
        .filter(|line| line.starts_with("  #"))
        .collect();
    assert_eq!(
        issue_lines.len(),
        3,
        "expected 3 rows under --all; got stdout:\n{stdout}",
    );
    assert!(
        issue_lines[0].starts_with("  #10  Idle"),
        "first row should be the active Idle #10; got: {}",
        issue_lines[0],
    );
    assert!(
        issue_lines[1].contains("#38")
            && issue_lines[1].contains("Paused")
            && issue_lines[1].contains("hint: cupola reset 38"),
        "Paused row must show the cupola reset hint; got: {}",
        issue_lines[1],
    );
    assert!(
        issue_lines[1].contains("err:\"timeout in design\""),
        "Paused row must render last_init_error via err:\"…\"; got: {}",
        issue_lines[1],
    );
    assert!(
        issue_lines[2].contains("#39")
            && issue_lines[2].contains("Closed")
            && issue_lines[2].contains("hint: reopen on tracker, then cupola reset 39"),
        "Closed row must show the reopen+reset hint; got: {}",
        issue_lines[2],
    );

    Ok(())
}

#[test]
fn status_all_renders_no_issues_placeholder_when_db_has_no_rows() -> TestResult {
    let tmp = init_repo()?;

    let output = run_cmd(tmp.path(), &["status", "--all"])?;
    assert!(
        output.status.success(),
        "expected `cupola status --all` to succeed against an empty DB; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.lines().any(|line| line == "No issues."),
        "expected `No issues.` placeholder under --all when no rows exist; got stdout:\n{stdout}",
    );

    Ok(())
}
