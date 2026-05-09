//! Integration test for issue #114: `cupola start --foreground` runs at
//! least one polling cycle through the new `cycle()` body before exit.
//!
//! Drives the production binary as a subprocess (same harness shape as
//! `tests/start_foreground.rs`) but with a 1-second polling interval so
//! the daemon pulls a cycle quickly. After SIGTERM, this test reads the
//! daily-rotated daemon log file under `.cupola/logs/` and asserts the
//! polling-loop driver logged `polling cycle failed; continuing` —
//! which only happens when `cycle()` actually returned `Err`, proving
//! the new wiring is live. The previous empty cycle body
//! (`|| async { Ok(()) }`) could never produce that log line because it
//! never failed.
//!
//! ## Why a hand-rolled fixture instead of `valid_minimal.toml`
//!
//! `tests/fixtures/config/valid_minimal.toml` configures the daemon to
//! point at `alice/demo`. That repo could exist (or be created later)
//! and respond with an empty open-issues list, in which case
//! `list_open_issues` would return `Ok(vec![])` rather than `Err` and
//! neither `polling cycle failed` nor `cycle decided` would appear in
//! the log — flaking the assertion. The fixture this test writes uses
//! a clearly-synthetic owner/repo pair (a hex-suffixed test prefix
//! GitHub will 404 on) so `list_open_issues` deterministically
//! returns `Err` and the polling-loop driver logs the marker the
//! assertion looks for.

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

/// Config that points at a synthetic GitHub owner/repo so
/// `list_open_issues` deterministically returns `Err` (404). The
/// `cupola-test-no-such-*-d3adb33fcafe` prefix is reserved for cupola
/// integration tests and is intentionally not a real GitHub identifier
/// — the hex suffix makes accidental future collisions vanishingly
/// unlikely without depending on runtime UUID generation. The rest of
/// the fields mirror `valid_minimal.toml` so the daemon passes
/// `Config::load`'s `validate` check and reaches the polling loop.
const SYNTHETIC_FAILING_CONFIG: &str = "language = \"ja\"

[tracker]
kind = \"github\"
owner = \"cupola-test-no-such-owner-d3adb33fcafe\"
repo = \"cupola-test-no-such-repo-d3adb33fcafe\"
default_branch = \"main\"

[[agent.runners]]
id = \"primary\"
kind = \"claude-code\"
priority = 100
max_concurrent = 2
";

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

    fs::write(repo.join(".cupola/cupola.toml"), SYNTHETIC_FAILING_CONFIG)?;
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

    // Wait long enough for at least one cycle to attempt and fail. The
    // 1-second polling interval combined with a 5-second budget gives
    // plenty of headroom for slow CI machines without making the test
    // sluggish on a fast laptop. With the synthetic-failing tracker
    // config above, the marker is deterministic: `cycle()` returns
    // `Err` from `list_open_issues` and the polling-loop driver logs
    // `polling cycle failed; continuing`.
    let logs_dir = repo.join(".cupola/logs");
    let observed_attempt = poll_until(Duration::from_secs(5), || {
        let Ok(content) = read_daemon_logs(repo) else {
            return false;
        };
        content.contains("polling cycle failed")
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
        "expected at least one `polling cycle failed; continuing` log line in {} \
         (the deterministic marker the synthetic tracker config produces); \
         logs_dir contents: {:?}",
        logs_dir.display(),
        fs::read_dir(&logs_dir).ok().map(|d| d
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>()),
    );

    Ok(())
}
