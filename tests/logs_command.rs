//! Integration tests for `cupola logs` (T7.9.b).
//!
//! Exercises the smallest vertical slice from `docs/commands/logs.md`:
//! the non-follow path that prints the last `N` lines of the latest
//! `.cupola/logs/cupola.YYYY-MM-DD` file, plus the two documented
//! error conditions (missing logs directory, no dated log files). The
//! follow path is covered by unit tests inside `application::logs` so
//! the read loop can be driven with an in-process writer instead of
//! racing the binary's stdout.

mod common;

use std::fs;
use std::path::Path;

use common::{TestResult, init_repo, run_cmd};

/// Materialise `.cupola/logs/<file>` with the given content. The directory
/// is created lazily because `init` deliberately does not pre-create the
/// runtime log directory (per `docs/commands/init.md`); the test stages
/// the same shape the daemon would produce on its first start.
fn write_log_file(repo: &Path, file: &str, body: &str) -> TestResult {
    let log_dir = repo.join(".cupola").join("logs");
    fs::create_dir_all(&log_dir)?;
    fs::write(log_dir.join(file), body)?;
    Ok(())
}

/// First failing test from the issue: `cupola logs -n 3` prints exactly
/// the last three lines of the latest dated file and exits 0. Two dated
/// files are seeded so the assertion also pins the lex-last selection
/// rule in `docs/commands/logs.md`.
#[test]
fn logs_prints_last_n_lines_of_latest_file() -> TestResult {
    let tmp = init_repo()?;
    write_log_file(
        tmp.path(),
        "cupola.2026-04-01",
        "old-1\nold-2\nold-3\nold-4\n",
    )?;
    let latest = "line-1\nline-2\nline-3\nline-4\nline-5\n";
    write_log_file(tmp.path(), "cupola.2026-04-02", latest)?;

    let out = run_cmd(tmp.path(), &["logs", "-n", "3"])?;
    assert!(
        out.status.success(),
        "expected exit 0, got {:?}; stderr={}",
        out.status.code(),
        String::from_utf8_lossy(&out.stderr),
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert_eq!(
        stdout, "line-3\nline-4\nline-5\n",
        "should print only the last 3 lines of the latest file",
    );
    Ok(())
}

/// `-n` defaults to 20 per `docs/commands/logs.md`. A 5-line file should
/// emerge intact (`min(N, total)`), with no padding or truncation.
#[test]
fn logs_default_lines_is_twenty_and_short_files_pass_through() -> TestResult {
    let tmp = init_repo()?;
    let body = "a\nb\nc\nd\ne\n";
    write_log_file(tmp.path(), "cupola.2026-04-02", body)?;

    let out = run_cmd(tmp.path(), &["logs"])?;
    assert!(
        out.status.success(),
        "expected exit 0, got {:?}; stderr={}",
        out.status.code(),
        String::from_utf8_lossy(&out.stderr),
    );
    assert_eq!(String::from_utf8_lossy(&out.stdout), body);
    Ok(())
}

/// Documented error: `.cupola/logs/` missing → exit 1 with the verbatim
/// message from `docs/commands/logs.md`. `init_repo` gives us the right
/// precondition for free: per `docs/commands/init.md` the bootstrap step
/// creates `.cupola/` but does not pre-create the runtime `logs/`
/// subdirectory — which is exactly what we need to assert. The
/// existence check below pins that contract so the test fails loudly
/// if `init` ever starts pre-creating the log directory.
#[test]
fn logs_errors_when_logs_dir_missing() -> TestResult {
    let tmp = init_repo()?;
    let logs = tmp.path().join(".cupola").join("logs");
    assert!(
        !logs.exists(),
        "precondition: init must not pre-create .cupola/logs/",
    );

    let out = run_cmd(tmp.path(), &["logs"])?;
    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("logs directory not found; run cupola start first"),
        "stderr should match docs/commands/logs.md error: {stderr}",
    );
    Ok(())
}

/// Documented error: `.cupola/logs/` exists but no `cupola.YYYY-MM-DD`
/// file is present. Process-run logs and unrelated files must not be
/// promoted to "latest".
#[test]
fn logs_errors_when_no_cupola_dated_files() -> TestResult {
    let tmp = init_repo()?;
    let log_dir = tmp.path().join(".cupola").join("logs");
    fs::create_dir_all(&log_dir)?;
    fs::write(log_dir.join("not-a-cupola-file.log"), "irrelevant\n")?;
    fs::create_dir_all(log_dir.join("process-runs"))?;

    let out = run_cmd(tmp.path(), &["logs"])?;
    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("no log files found"),
        "stderr should match docs/commands/logs.md error: {stderr}",
    );
    Ok(())
}
