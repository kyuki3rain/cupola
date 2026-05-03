//! Integration tests for `cupola status` (no-daemon path, T1.6).
//!
//! See `docs/commands/status.md`. The daemon does not yet exist, so the only
//! interesting path here is "no PID file → Process: not running". Later
//! slices extend the active-issue table and the running/stale PID branches.

mod common;

use common::{TestResult, git_init, init_repo, run_cmd};
use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
use cupola::application::discover;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::OpenIssueRecord;
use rusqlite::{Connection, params};
use tempfile::TempDir;

#[test]
fn status_reports_process_not_running_when_no_pid_file() -> TestResult {
    let tmp = init_repo()?;

    let output = run_cmd(tmp.path(), &["status"])?;
    assert!(
        output.status.success(),
        "expected `cupola status` to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.lines().any(|line| line == "Process: not running"),
        "expected `Process: not running` line; got stdout:\n{stdout}",
    );

    Ok(())
}

#[test]
fn status_fails_with_exit_1_when_config_is_missing() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;
    // Deliberately skip `cupola init` — neither config nor DB exists.

    let output = run_cmd(tmp.path(), &["status"])?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "expected exit 1 when config is missing; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("cupola.toml"),
        "expected stderr to mention the missing config path; got: {stderr}",
    );

    Ok(())
}

#[test]
fn status_fails_with_exit_1_when_database_is_missing() -> TestResult {
    let tmp = init_repo()?;

    // Remove the database while keeping the config in place — this is the
    // "DB missing" branch documented in `docs/commands/status.md`.
    let db_path = tmp.path().join(".cupola/cupola.db");
    std::fs::remove_file(&db_path)?;

    let output = run_cmd(tmp.path(), &["status"])?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "expected exit 1 when database is missing; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.to_lowercase().contains("cupola init"),
        "expected stderr to suggest `cupola init`; got: {stderr}",
    );

    Ok(())
}

#[test]
fn status_lists_idle_issues_seeded_in_database() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Seed two ready-labelled records via the Discover use case so the test
    // exercises the same insert path the daemon will use. Issue numbers are
    // intentionally inserted out of order (42 before 7) so we can verify
    // `list_active_issues` re-sorts them by `tracker_issue_number ASC`.
    {
        let conn = bootstrap(&db_path)?;
        let repo = SqliteIssueRepository::new(conn);
        let records = vec![
            OpenIssueRecord {
                issue_number: 42,
                title: "Higher-numbered idle".into(),
                body: String::new(),
                labels: vec!["agent:ready".into()],
                weight: Some(TaskWeight::Medium),
                has_ready_label: true,
            },
            OpenIssueRecord {
                issue_number: 7,
                title: "Lower-numbered idle".into(),
                body: String::new(),
                labels: vec!["agent:ready".into()],
                weight: Some(TaskWeight::Light),
                has_ready_label: true,
            },
        ];
        let inserted = discover::insert_new_ready_issues(&repo, &records)?;
        assert_eq!(inserted, 2, "test seeding must report two fresh inserts");
    }

    // Discover only ever produces `Idle`, so to exercise the active-state
    // filter we have to seed a terminal row directly. `Closed` is one of
    // the three terminal states (`Completed`, `Closed`, `Paused`); covering
    // any one of them is sufficient because they share the same SQL filter.
    {
        let conn = Connection::open(&db_path)?;
        conn.execute(
            "INSERT INTO issues (
                tracker_issue_number, state, feature_name, weight,
                frozen_issue_title, frozen_issue_body, frozen_issue_labels_json,
                created_at, updated_at
             ) VALUES (?1, 'Closed', 'issue-99', 'medium', '', '', '[]', ?2, ?2)",
            params![99i64, "2026-05-03T00:00:00Z"],
        )?;
    }

    let output = run_cmd(tmp.path(), &["status"])?;
    assert!(
        output.status.success(),
        "expected `cupola status` to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);

    // Pin the rendered table down to its exact lines: this catches both
    // formatting drift in the CLI adapter and any regression in
    // `list_active_issues` ordering (`#7` must precede `#42`). Filtering by
    // the leading two-space indent isolates the issue rows from the
    // `Process: …` and blank lines.
    let issue_lines: Vec<&str> = stdout
        .lines()
        .filter(|line| line.starts_with("  #"))
        .collect();
    assert_eq!(
        issue_lines,
        vec!["  #7  Idle", "  #42  Idle"],
        "expected ascending tracker_issue_number order with the terminal #99 row filtered out; got stdout:\n{stdout}",
    );

    assert!(
        !stdout.contains("#99"),
        "terminal-state row #99 must be filtered out by `list_active_issues`; got stdout:\n{stdout}",
    );
    assert!(
        !stdout.contains("No active issues."),
        "expected `No active issues.` placeholder to be omitted when issues exist; got:\n{stdout}",
    );

    Ok(())
}

#[test]
fn status_works_from_a_subdirectory_of_the_repo() -> TestResult {
    let tmp = init_repo()?;
    let nested = tmp.path().join("src/feature");
    std::fs::create_dir_all(&nested)?;

    let output = run_cmd(&nested, &["status"])?;
    assert!(
        output.status.success(),
        "expected status to walk up to the repo root; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.lines().any(|line| line == "Process: not running"),
        "expected `Process: not running` line; got stdout:\n{stdout}",
    );

    Ok(())
}
