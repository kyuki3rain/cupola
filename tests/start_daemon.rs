//! T7.9.f primary verification: `cupola start` (no `--foreground`)
//! detaches a long-running daemon child via re-exec + `setsid()`, prints
//! the child PID on the parent's stdout, and the child overwrites the
//! PID file with its own PID + `daemon` mode. SIGTERM to the child
//! drives a clean graceful shutdown that removes the PID file.
//!
//! These tests exercise the production binary as a subprocess so the
//! entire stack — argv parsing, parent precondition checks, atomic
//! parent PID claim, child re-exec with `--daemon-child`, child
//! `setsid` + stdio detach, child PID-file overwrite, signal-driven
//! graceful shutdown, and PID-file cleanup — runs through the same
//! path a user would invoke. Per `AGENTS.md`, integration tests run
//! single-threaded so there is no cross-test contention against the
//! shared `.cupola/` paths.

#![cfg(unix)]

mod common;

use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use nix::sys::signal::{Signal, kill};
use nix::unistd::Pid;
use tempfile::TempDir;

use common::{TestResult, cupola_bin, git_init};

/// Minimal config the daemon will accept; matches the foreground tests'
/// fixture so both code paths exercise the same validated baseline.
const VALID_CONFIG: &str = include_str!("fixtures/config/valid_minimal.toml");

/// RAII guard that best-effort kills a daemon-child PID on Drop. The
/// daemon is reparented to init after the parent exits, so a panicking
/// `#[test]` body would otherwise leak it; this guard ensures every
/// test path leaves no `cupola` daemon running against the tempdir.
///
/// To avoid signalling an unrelated process if the OS has already
/// reaped the daemon and reused its PID, we verify the tempdir's PID
/// file still names the same PID before sending SIGKILL. If the PID
/// file is gone (graceful shutdown removed it) or names a different
/// PID (a concurrent start replaced it), we skip the signal.
struct DaemonGuard {
    pid: u32,
    pid_path: std::path::PathBuf,
}

impl Drop for DaemonGuard {
    fn drop(&mut self) {
        // Re-read the PID file each Drop because the daemon may have
        // exited cleanly (file unlinked) or been replaced by a racing
        // start (file rewritten). Either way, the PID we recorded is
        // no longer authoritative for "this test's daemon".
        let Ok(content) = fs::read_to_string(&self.pid_path) else {
            return;
        };
        let Some(first_line) = content.lines().next() else {
            return;
        };
        let Ok(current) = first_line.trim().parse::<u32>() else {
            return;
        };
        if current != self.pid {
            return;
        }
        if let Ok(nix_pid) = i32::try_from(self.pid).map(Pid::from_raw) {
            let _ = kill(nix_pid, Signal::SIGKILL);
        }
    }
}

/// Bootstrap a tempdir, run `cupola init`, and overwrite the rendered
/// config template with one that passes validation.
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

fn pid_for(pid: u32) -> Result<Pid, Box<dyn std::error::Error>> {
    let raw = i32::try_from(pid).map_err(|e| format!("PID {pid} does not fit in i32: {e}"))?;
    Ok(Pid::from_raw(raw))
}

/// `kill(pid, 0)` — true if the OS reports the process alive (or
/// permission-denied). Mirrors `NixProcessAlive::is_alive` but lives
/// here so the integration test does not need to depend on internal
/// adapter modules.
fn is_alive(pid: u32) -> bool {
    let Ok(nix_pid) = pid_for(pid) else {
        return false;
    };
    matches!(kill(nix_pid, None), Ok(()) | Err(nix::errno::Errno::EPERM))
}

/// Parse `started cupola (pid=<N>)` from the parent's stdout. Returns
/// `None` if the line is missing or malformed so callers can produce a
/// helpful assertion message including the actual stdout.
fn parse_started_pid(stdout: &str) -> Option<u32> {
    for line in stdout.lines() {
        let trimmed = line.trim();
        let rest = trimmed.strip_prefix("started cupola (pid=")?;
        let pid_str = rest.strip_suffix(')')?;
        if let Ok(pid) = pid_str.parse::<u32>() {
            return Some(pid);
        }
    }
    None
}

/// Parse a two-line PID file `<pid>\n<mode>\n` returning `(pid, mode)`.
/// Returns `None` if the shape is wrong so callers can poll until the
/// child has overwritten the parent's claim with its own line shape.
fn read_pid_file(path: &Path) -> Option<(u32, String)> {
    let content = fs::read_to_string(path).ok()?;
    let mut lines = content.lines();
    let first = lines.next()?.trim();
    let second = lines.next()?.trim().to_string();
    let pid = first.parse::<u32>().ok()?;
    Some((pid, second))
}

/// Issue's first failing test (primary verification): `cupola start`
/// (no `--foreground`) prints the child PID, the parent exits 0, the
/// child overwrites the PID file with its own PID + `daemon`, and
/// SIGTERM produces a clean exit with the PID file removed.
#[test]
fn start_daemon_writes_pid_file_and_exits_cleanly_on_sigterm() -> TestResult {
    let tmp = init_with_valid_config()?;
    let repo = tmp.path();
    let pid_path = repo.join(".cupola/cupola.pid");
    assert!(
        !pid_path.exists(),
        "test setup precondition: PID file must be absent before start"
    );

    // Parent: `cupola start` (no `--foreground`). Should validate, claim
    // the PID file, spawn the child, print `started cupola (pid=...)`,
    // and exit 0 promptly. Use `output()` so the parent runs to
    // completion; the child is reparented to init and outlives the
    // parent regardless of how we drove it.
    let output = Command::new(cupola_bin())
        .args(["start", "--polling-interval-secs", "1"])
        .current_dir(repo)
        .output()?;

    assert!(
        output.status.success(),
        "parent `cupola start` failed: status={:?}, stderr=`{}`",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let child_pid = parse_started_pid(&stdout)
        .ok_or_else(|| format!("parent stdout missing `started cupola (pid=...)`: `{stdout}`"))?;
    let _guard = DaemonGuard {
        pid: child_pid,
        pid_path: pid_path.clone(),
    };

    // Wait for the child to call setsid + overwrite the PID file with
    // its own PID + `daemon`. The window between parent exit and child
    // overwrite is small but real, so we poll rather than read once.
    let saw_child_overwrite = poll_until(
        Duration::from_secs(5),
        || matches!(read_pid_file(&pid_path), Some((pid, ref mode)) if pid == child_pid && mode == "daemon"),
    );
    assert!(
        saw_child_overwrite,
        "child did not overwrite PID file with `<child_pid>\\ndaemon` within 5s; \
         actual content: {:?}",
        fs::read_to_string(&pid_path).ok(),
    );

    // SIGTERM the child. The child is now reparented to init, so we
    // cannot `wait()` — instead poll `kill(pid, 0)` until ESRCH plus
    // the PID file disappearing.
    kill(pid_for(child_pid)?, Signal::SIGTERM)?;

    let cleanly_exited = poll_until(Duration::from_secs(10), || {
        !is_alive(child_pid) && !pid_path.exists()
    });
    assert!(
        cleanly_exited,
        "expected child {child_pid} to exit and PID file to be removed within 10s; \
         child_alive={}, pid_file_exists={}",
        is_alive(child_pid),
        pid_path.exists(),
    );

    Ok(())
}

/// PID-file race: an existing PID file pointing at a live process makes
/// `cupola start` (daemon mode) exit 3 with the documented "already
/// running" wording without spawning a child. Mirrors the foreground
/// equivalent in `tests/start_foreground.rs`.
#[test]
fn start_daemon_exits_three_when_pid_file_points_to_live_process() -> TestResult {
    let tmp = init_with_valid_config()?;
    let repo = tmp.path();
    let pid_path = repo.join(".cupola/cupola.pid");

    let live_pid = std::process::id();
    fs::write(&pid_path, format!("{live_pid}\ndaemon\n"))?;

    let output = Command::new(cupola_bin())
        .args(["start"])
        .current_dir(repo)
        .stdin(Stdio::null())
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

/// Missing config still maps to exit 1 in daemon mode, mirroring the
/// foreground precondition behaviour. The parent never reaches the
/// child spawn, so this test does not need a `DaemonGuard`.
#[test]
fn start_daemon_exits_one_when_config_missing() -> TestResult {
    let tmp = TempDir::new()?;
    let repo = tmp.path();
    git_init(repo)?;
    // Note: no `cupola init`, so `.cupola/cupola.toml` is absent.

    let output = Command::new(cupola_bin())
        .args(["start"])
        .current_dir(repo)
        .stdin(Stdio::null())
        .output()?;

    assert_eq!(
        output.status.code(),
        Some(1),
        "expected exit 1 when config is missing; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    Ok(())
}
