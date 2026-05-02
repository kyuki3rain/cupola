//! Integration tests for `cupola status` (no-daemon path, T1.6).
//!
//! See `docs/commands/status.md`. The daemon does not yet exist, so the only
//! interesting path here is "no PID file → Process: not running". Later
//! slices extend the active-issue table and the running/stale PID branches.

use std::path::Path;
use std::process::{Command, Output};

use tempfile::TempDir;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn cupola_bin() -> &'static str {
    env!("CARGO_BIN_EXE_cupola")
}

fn run_cmd(repo: &Path, args: &[&str]) -> std::io::Result<Output> {
    Command::new(cupola_bin())
        .args(args)
        .current_dir(repo)
        .output()
}

fn git_init(repo: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let status = Command::new("git")
        .arg("init")
        .arg("--quiet")
        .arg(repo)
        .status()?;
    if !status.success() {
        return Err(format!("git init failed: {status}").into());
    }
    Ok(())
}

fn init_repo() -> Result<TempDir, Box<dyn std::error::Error>> {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;
    let init = run_cmd(tmp.path(), &["init"])?;
    if !init.status.success() {
        return Err(format!(
            "cupola init failed: stderr={}",
            String::from_utf8_lossy(&init.stderr),
        )
        .into());
    }
    Ok(tmp)
}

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
