//! T7.9.g primary verification: `cupola stop` reads the PID file,
//! sends SIGTERM, waits for the process to exit, and removes the PID
//! file. The full procedure is documented in `docs/commands/stop.md`.
//!
//! These tests drive the production binary as a subprocess so the entire
//! stack — argv parsing, PID-file read, signal send, poll loop, PID-file
//! cleanup — is exercised end-to-end. The SIGKILL-fallback test reaches
//! into the library API (`cupola::application::stop`) so it can override
//! the hard-coded 30-second timeout for a fast test; the binary itself
//! intentionally exposes no timeout flag because the spec fixes the
//! timeout at 30 seconds.
//!
//! Per `AGENTS.md`, integration tests run single-threaded so there is no
//! cross-test PID-file contention against the shared `.cupola/`.

#![cfg(unix)]

mod common;

use std::fs;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::Duration;

use tempfile::TempDir;

use common::{TestResult, cupola_bin, git_init};

/// Spawn a reaper thread that immediately calls `wait()` on `child` so
/// the kernel can free the PID slot the moment the child exits.
///
/// Without this, the test process is the parent of the daemon-stand-in
/// child; after the child receives SIGTERM and exits, the kernel keeps
/// the PID alive as a zombie until *we* reap it, and `kill(pid, 0)`
/// reports zombies as alive. The `cupola stop` subprocess we are
/// testing would then time out, send SIGKILL (also a no-op on a
/// zombie), and surface `StillAliveAfterKill`. This problem does not
/// exist in production: the real daemon detaches via `setsid()` so
/// init reaps it, never the operator's shell.
fn spawn_reaper(mut child: Child) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let _ = child.wait();
    })
}

/// Bootstrap a tempdir, run `cupola init`, and overwrite the rendered
/// config template with one that passes validation. Each integration
/// test starts from this clean shape — same fixture as `start_foreground`.
fn init_with_valid_config() -> Result<TempDir, Box<dyn std::error::Error>> {
    const VALID_CONFIG: &str = include_str!("fixtures/config/valid_minimal.toml");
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

fn write_pid_file(path: &Path, pid: u32, mode: &str) -> std::io::Result<()> {
    fs::write(path, format!("{pid}\n{mode}\n"))
}

/// Issue's first failing test (primary verification): a `sleep 60`
/// child gets SIGTERM'd by `cupola stop`, the PID file is removed, the
/// command prints `stopped cupola (pid=<N>)` to stdout, and exits 0.
#[test]
fn stop_terminates_real_child_with_sigterm() -> TestResult {
    let tmp = init_with_valid_config()?;
    let repo = tmp.path();
    let pid_path = repo.join(".cupola/cupola.pid");

    // Spawn a long-lived child whose lifetime we own. `sleep` reacts to
    // SIGTERM by exiting; the test treats that exit as proof that the
    // signal was delivered.
    let child = Command::new("sleep")
        .arg("60")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let child_pid = child.id();
    write_pid_file(&pid_path, child_pid, "daemon")?;
    let reaper = spawn_reaper(child);

    let output = Command::new(cupola_bin())
        .arg("stop")
        .current_dir(repo)
        .output()?;

    // Wait for the reaper so the assertions below run against a fully
    // gone PID, not a still-zombie PID.
    let _ = reaper.join();

    assert!(
        output.status.success(),
        "cupola stop did not exit 0: status={:?}, stderr=`{}`",
        output.status,
        String::from_utf8_lossy(&output.stderr),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let expected = format!("stopped cupola (pid={child_pid})");
    assert!(
        stdout.contains(&expected),
        "expected stdout to contain `{expected}`; got: {stdout}",
    );
    assert!(
        !pid_path.exists(),
        "PID file must be removed after a graceful stop",
    );

    Ok(())
}

/// `cupola is not running` branch: no PID file present, exit 0.
#[test]
fn stop_says_not_running_when_pid_file_missing() -> TestResult {
    let tmp = init_with_valid_config()?;
    let repo = tmp.path();
    let pid_path = repo.join(".cupola/cupola.pid");
    assert!(!pid_path.exists(), "precondition: no PID file");

    let output = Command::new(cupola_bin())
        .arg("stop")
        .current_dir(repo)
        .output()?;

    assert!(
        output.status.success(),
        "cupola stop must exit 0 when no PID file is present",
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("cupola is not running"),
        "expected `cupola is not running`; got: {stdout}",
    );

    Ok(())
}

/// Stale-PID branch: a PID file pointing at a dead PID is unlinked
/// silently. The reaped-child trick mirrors `start_foreground.rs`.
#[test]
fn stop_cleans_up_stale_pid_file() -> TestResult {
    let tmp = init_with_valid_config()?;
    let repo = tmp.path();
    let pid_path = repo.join(".cupola/cupola.pid");

    let mut helper = Command::new("true").spawn()?;
    let dead_pid = helper.id();
    helper.wait()?;
    write_pid_file(&pid_path, dead_pid, "daemon")?;

    let output = Command::new(cupola_bin())
        .arg("stop")
        .current_dir(repo)
        .output()?;

    assert!(
        output.status.success(),
        "cupola stop on a stale PID file must exit 0",
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("cleaned up stale PID file"),
        "expected `cleaned up stale PID file`; got: {stdout}",
    );
    assert!(!pid_path.exists(), "stale PID file must be removed",);

    Ok(())
}

/// SIGKILL fallback: a child that ignores SIGTERM (`trap '' TERM`)
/// must be SIGKILL'd after the timeout.
///
/// We drive `cupola::application::stop::run` directly rather than
/// invoking the binary because the spec fixes the production timeout at
/// 30 seconds — too slow for a routine test. The binary intentionally
/// exposes no override flag; the library API does, exactly so this test
/// can pass `Duration::from_millis(750)` and stay under a few seconds
/// total.
#[test]
fn stop_falls_back_to_sigkill_when_child_ignores_sigterm() -> TestResult {
    use cupola::adapter::outbound::process_alive::NixProcessAlive;
    use cupola::adapter::outbound::signal_sender::NixSignalSender;
    use cupola::application::stop::{self, StopOutcome};

    let tmp = init_with_valid_config()?;
    let repo = tmp.path();
    let pid_path = repo.join(".cupola/cupola.pid");

    // `trap '' TERM` makes the shell ignore SIGTERM. The shell deliberately
    // stays alive (no `exec`) so the trap persists for the entire test —
    // some shells reset signal dispositions across `exec` rather than
    // honoring POSIX SIG_IGN inheritance, which would let SIGTERM through
    // and bypass the SIGKILL fallback we are trying to exercise. The
    // shell echoes a marker and starts the wait loop; we read the marker
    // before sending SIGTERM so the trap is guaranteed installed by then
    // (without this, a fast machine sends SIGTERM before the shell
    // parses the trap directive and the child dies immediately).
    let mut child = Command::new("sh")
        .args(["-c", "trap '' TERM; echo READY; while :; do sleep 1; done"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let child_pid = child.id();
    write_pid_file(&pid_path, child_pid, "daemon")?;
    {
        use std::io::{BufRead, BufReader};
        let stdout = child.stdout.take().ok_or("child stdout was not captured")?;
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line)?;
        assert_eq!(line.trim(), "READY", "child did not signal readiness");
    }
    let reaper = spawn_reaper(child);

    let alive = NixProcessAlive::new();
    let sender = NixSignalSender::new();
    let runtime = tokio::runtime::Runtime::new()?;
    // 750ms is enough for the 500ms poll tick to fire at least once
    // before the timeout, exercising the same loop body production runs.
    let outcome = runtime.block_on(stop::run(repo, &alive, &sender, Duration::from_millis(750)))?;

    let _ = reaper.join();

    assert!(
        matches!(outcome, StopOutcome::ForceKilled { pid } if pid == child_pid),
        "expected ForceKilled {{ pid: {child_pid} }}, got {outcome:?}",
    );
    assert!(
        !pid_path.exists(),
        "PID file must be removed after a forced kill",
    );

    Ok(())
}

/// Unparseable PID file: per `docs/commands/stop.md` step 3, delete
/// the file, surface an error, and exit 1.
#[test]
fn stop_rejects_unparseable_pid_file() -> TestResult {
    let tmp = init_with_valid_config()?;
    let repo = tmp.path();
    let pid_path = repo.join(".cupola/cupola.pid");

    fs::write(&pid_path, "not-a-pid\n")?;
    assert!(pid_path.exists());

    let output = Command::new(cupola_bin())
        .arg("stop")
        .current_dir(repo)
        .output()?;

    assert_eq!(
        output.status.code(),
        Some(1),
        "expected exit 1 on unparseable PID file; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    assert!(
        !pid_path.exists(),
        "an unparseable PID file must be unlinked even on the error branch",
    );
    // Lightweight assertion: stderr should mention the path so the
    // operator knows which file caused the problem.
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("cupola.pid"),
        "stderr should reference the offending PID file; got: {stderr}",
    );

    Ok(())
}
