//! T7.9.e primary verification: `cupola start --foreground` writes the
//! two-line PID file, runs the polling loop, and exits cleanly when
//! SIGTERM is delivered, removing the PID file on the way out.
//!
//! These tests drive the production binary as a subprocess so the entire
//! stack — argv parsing, config load, PID-file write, signal handler
//! registration, polling-loop driver, and graceful-shutdown PID-file
//! cleanup — is exercised through the same path a user would invoke.
//! Per `AGENTS.md`, integration tests run single-threaded so there is no
//! cross-test PID-file contention against the shared `.cupola/`.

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

/// Minimal config the daemon will accept. The default `cupola init`
/// template ships with empty required fields so `Config::load` rejects
/// it; tests overwrite the file with this fixture before starting the
/// daemon.
const VALID_CONFIG: &str = include_str!("fixtures/config/valid_minimal.toml");

/// Bootstrap a tempdir, run `cupola init`, and overwrite the rendered
/// config template with one that passes validation. Each integration
/// test starts from this clean shape.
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

/// Poll a predicate up to `deadline`, sleeping ~50ms between attempts.
/// Returns `true` if `cond` ever returned `true` within the budget.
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

/// `try_wait` repeatedly until the child has exited or the budget is
/// exhausted. If the budget runs out, SIGKILL the child and reap it
/// before returning so the test does not leak a still-running daemon.
/// Returns the final exit status, propagating any I/O error from
/// `try_wait` / `wait` so tests can `?` it from a [`TestResult`] body.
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

/// Convert a `u32` PID to `nix::unistd::Pid`, returning a
/// [`TestResult`]-friendly error so tests can `?` it.
fn pid_for(pid: u32) -> Result<Pid, Box<dyn std::error::Error>> {
    let raw = i32::try_from(pid).map_err(|e| format!("PID {pid} does not fit in i32: {e}"))?;
    Ok(Pid::from_raw(raw))
}

fn spawn_start_foreground(repo: &Path, polling_interval_secs: u64) -> std::io::Result<Child> {
    Command::new(cupola_bin())
        .args([
            "start",
            "--foreground",
            "--polling-interval-secs",
            &polling_interval_secs.to_string(),
        ])
        .current_dir(repo)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
}

/// Issue's first failing test (primary verification): `cupola start
/// --foreground` writes a two-line PID file with the daemon's own PID
/// and `foreground` on the second line, the polling loop runs while
/// the process is alive, and SIGTERM produces a clean exit with the
/// PID file removed. Together these prove the foreground daemon
/// lifecycle is fully wired — config load, atomic PID write, signal
/// handlers feeding the polling-loop shutdown channel, and PID-file
/// cleanup on exit.
#[test]
fn start_foreground_writes_pid_file_and_exits_cleanly_on_sigterm() -> TestResult {
    let tmp = init_with_valid_config()?;
    let repo = tmp.path();
    let pid_path = repo.join(".cupola/cupola.pid");
    assert!(
        !pid_path.exists(),
        "test setup precondition: PID file must be absent before start"
    );

    let mut child = spawn_start_foreground(repo, 1)?;

    let appeared = poll_until(Duration::from_secs(5), || pid_path.exists());
    assert!(
        appeared,
        "PID file did not appear within 5s of `cupola start --foreground`"
    );

    // Two-line shape per `docs/commands/start.md` "PID file format". The
    // first line is the running PID; the second is `foreground`.
    let content = fs::read_to_string(&pid_path)?;
    let lines: Vec<&str> = content.lines().collect();
    assert_eq!(
        lines.len(),
        2,
        "PID file must be two lines; got: {content:?}",
    );
    let written_pid: u32 = lines[0].parse()?;
    assert_eq!(
        written_pid,
        child.id(),
        "PID file's first line must match the running daemon PID",
    );
    assert_eq!(
        lines[1], "foreground",
        "PID file's second line must be `foreground`",
    );

    // SIGTERM → graceful shutdown → exit 0 → PID file removed.
    kill(pid_for(child.id())?, Signal::SIGTERM)?;

    let status = wait_with_timeout(&mut child, Duration::from_secs(10))?;
    assert!(
        status.success(),
        "expected clean exit on SIGTERM; got status={status:?}",
    );
    assert!(
        !pid_path.exists(),
        "PID file must be removed after graceful shutdown",
    );

    Ok(())
}

/// PID-file race: an existing PID file pointing at a live process makes
/// `start --foreground` exit 3 with the documented "already running"
/// wording (per `docs/commands/start.md` Errors table). The current
/// process's own PID is the cleanest live PID a test can name without
/// spawning an additional helper.
#[test]
fn start_foreground_exits_three_when_pid_file_points_to_live_process() -> TestResult {
    let tmp = init_with_valid_config()?;
    let repo = tmp.path();
    let pid_path = repo.join(".cupola/cupola.pid");

    // The test process itself is by definition alive. Writing its PID is
    // the deterministic way to exercise the "live PID present" branch
    // without racing against a child whose lifetime we'd have to manage.
    let live_pid = std::process::id();
    fs::write(&pid_path, format!("{live_pid}\nforeground\n"))?;

    let output = Command::new(cupola_bin())
        .args(["start", "--foreground"])
        .current_dir(repo)
        .output()?;

    assert_eq!(
        output.status.code(),
        Some(3),
        "expected exit 3 when PID file points at a live process; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("already running"),
        "stderr should mention `already running`; got: {stderr}",
    );
    assert!(
        pid_path.exists(),
        "PID file must NOT be removed when the documented exit-3 branch fires",
    );

    Ok(())
}

/// A PID file pointing at a dead PID is "stale" per
/// `docs/commands/start.md`: the daemon should treat it as
/// uncontested, replace it, and proceed normally. Reuse the same
/// reaped-child trick as `tests/status_command.rs` to manufacture a
/// known-dead PID without depending on a magic numeric value.
#[test]
fn start_foreground_replaces_stale_pid_file() -> TestResult {
    let tmp = init_with_valid_config()?;
    let repo = tmp.path();
    let pid_path = repo.join(".cupola/cupola.pid");

    // Spawn `true`, wait for it to exit, then read its PID. After
    // `wait` reaps the child, the kernel reports the PID dead until
    // reuse — the same pattern documented in `tests/status_command.rs`.
    let mut helper = Command::new("true").spawn()?;
    let dead_pid = helper.id();
    helper.wait()?;
    fs::write(&pid_path, format!("{dead_pid}\nforeground\n"))?;

    let mut child = spawn_start_foreground(repo, 1)?;

    let replaced = poll_until(Duration::from_secs(5), || {
        let Ok(content) = fs::read_to_string(&pid_path) else {
            return false;
        };
        let first_line = content.lines().next().unwrap_or("").trim();
        first_line.parse::<u32>().ok() == Some(child.id())
    });
    assert!(
        replaced,
        "stale PID file must be replaced with the daemon's own PID",
    );

    kill(pid_for(child.id())?, Signal::SIGTERM)?;
    let status = wait_with_timeout(&mut child, Duration::from_secs(10))?;
    assert!(status.success(), "expected clean exit; got {status:?}");

    Ok(())
}
