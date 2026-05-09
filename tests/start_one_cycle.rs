//! Integration test for issue #114: `cupola start --foreground` runs at
//! least one polling cycle through the new `cycle()` body before exit.
//!
//! Drives the production binary as a subprocess (same harness shape as
//! `tests/start_foreground.rs`) but with a 1-second polling interval so
//! the daemon pulls a cycle quickly. After SIGTERM, this test reads the
//! daily-rotated daemon log file under `.cupola/logs/` and asserts that
//! a cycle attempt is observable — either:
//!
//! - the polling-loop driver's `polling cycle failed; continuing` log
//!   line (the path the configured `alice/demo` GitHub repo takes
//!   because `list_open_issues` cannot succeed against a non-existent
//!   repo from a sandboxed test runner), **or**
//! - the cycle's per-issue `cycle decided` INFO line (the path that
//!   would fire if a CI environment somehow had write-access to the
//!   real repo).
//!
//! Either marker proves the new wiring is live: under the previous
//! empty-cycle body (`|| async { Ok(()) }`) neither log line could ever
//! appear.

#![cfg(unix)]

mod common;

use std::fs;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use nix::sys::signal::{Signal, kill};
use nix::unistd::Pid;
use tempfile::TempDir;

use common::{TestResult, cupola_bin, git_init};

const VALID_CONFIG: &str = include_str!("fixtures/config/valid_minimal.toml");

fn init_with_valid_config() -> Result<TempDir, Box<dyn std::error::Error>> {
    let tmp = TempDir::new()?;
    let repo = tmp.path();
    git_init(repo)?;

    let init = Command::new(cupola_bin())
        .arg("init")
        .current_dir(repo)
        .output()?;
    assert!(
        init.status.success(),
        "cupola init failed: stderr=`{}`",
        String::from_utf8_lossy(&init.stderr),
    );

    fs::write(repo.join(".cupola/cupola.toml"), VALID_CONFIG)?;
    Ok(tmp)
}

fn poll_until<F: FnMut() -> bool>(deadline: Duration, mut cond: F) -> bool {
    let start = Instant::now();
    while start.elapsed() < deadline {
        if cond() {
            return true;
        }
        thread::sleep(Duration::from_millis(50));
    }
    cond()
}

fn wait_with_timeout(
    child: &mut Child,
    deadline: Duration,
) -> std::io::Result<std::process::ExitStatus> {
    let start = Instant::now();
    loop {
        match child.try_wait()? {
            Some(status) => return Ok(status),
            None => {
                if start.elapsed() >= deadline {
                    let _ = child.kill();
                    return child.wait();
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
    }
}

fn pid_for(pid: u32) -> Result<Pid, Box<dyn std::error::Error>> {
    let raw = i32::try_from(pid).map_err(|e| format!("PID {pid} does not fit in i32: {e}"))?;
    Ok(Pid::from_raw(raw))
}

/// Read every file under `<repo>/.cupola/logs/` that the daily-rotated
/// daemon appender produces (`cupola.YYYY-MM-DD`). The appender's
/// rotation could theoretically split a single test run across two
/// files if the test straddles midnight, so this concatenates rather
/// than picking one.
fn read_daemon_logs(repo: &Path) -> std::io::Result<String> {
    let logs_dir = repo.join(".cupola/logs");
    if !logs_dir.exists() {
        return Ok(String::new());
    }
    let mut combined = String::new();
    for entry in fs::read_dir(&logs_dir)? {
        let entry = entry?;
        if let Some(name) = entry.file_name().to_str()
            && name.starts_with("cupola.")
        {
            combined.push_str(&fs::read_to_string(entry.path())?);
        }
    }
    Ok(combined)
}

#[test]
fn start_foreground_runs_at_least_one_cycle_through_cycle_body() -> TestResult {
    let tmp = init_with_valid_config()?;
    let repo = tmp.path();

    let mut child = Command::new(cupola_bin())
        .args([
            "start",
            "--foreground",
            "--polling-interval-secs",
            "1",
            // Force the daemon-side `tracing` filter to `info` so the
            // per-cycle "cycle decided" path or polling-loop's
            // "polling cycle failed; continuing" warning are both
            // observable. The default value comes from `config.log.level`
            // which the bundled fixture leaves at "info"; passing it
            // explicitly here keeps the assertion stable if the fixture
            // is later trimmed.
            "--log-level",
            "info",
        ])
        .current_dir(repo)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;

    // Wait long enough for at least one cycle to attempt. The 1-second
    // polling interval combined with a 5-second budget gives plenty of
    // headroom for slow CI machines without making the test sluggish on
    // a fast laptop.
    let logs_dir = repo.join(".cupola/logs");
    let observed_attempt = poll_until(Duration::from_secs(5), || {
        let Ok(content) = read_daemon_logs(repo) else {
            return false;
        };
        content.contains("polling cycle failed") || content.contains("cycle decided")
    });

    // Always SIGTERM and reap before asserting so the test never leaks a
    // running daemon, even if the assertion below fails.
    let _ = kill(pid_for(child.id())?, Signal::SIGTERM);
    let status = wait_with_timeout(&mut child, Duration::from_secs(10))?;
    assert!(
        status.success(),
        "expected clean shutdown after SIGTERM; got {status:?}",
    );

    assert!(
        observed_attempt,
        "expected at least one cycle attempt visible in {} (looking for either \
         `polling cycle failed` or `cycle decided`); logs_dir contents: {:?}",
        logs_dir.display(),
        fs::read_dir(&logs_dir).ok().map(|d| d
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>()),
    );

    Ok(())
}
