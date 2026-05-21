//! Adapter test for T5.9 `Claude Code adapter spawn wrapper`.
//!
//! T5.9's deliverable is the **opaque Claude Code handle with stdout /
//! stderr drain** described in `docs/architecture/agent-runner.md` —
//! the adapter owns the child process, drains both pipes internally so
//! the child cannot block on a full pipe buffer, and surfaces the
//! observed exit through [`AgentHandle::wait`].
//!
//! Per `docs/tasks.md` T5.9 ("`Adapter` test around a fake process or
//! controlled command"), this file pins that contract by spawning a
//! real `/bin/sh` child rather than the production `claude` binary —
//! the drain semantics are independent of which executable Cupola
//! eventually points at, and `/bin/sh` is universally available on the
//! ubuntu-latest CI runner and macOS dev machines.
//!
//! The handle is constructed via the test-only
//! [`ClaudeCodeHandle::from_spawned`] so we can wrap a hand-built child
//! without going through the runner's spawn path. Runner-side spawn
//! flag wiring (Claude-specific CLI args, permissions templates, env
//! allowlisting) is deliberately out of scope for T5.9 and left to
//! follow-up slices.

use std::process::Stdio;
use std::time::Duration;

use anyhow::Result;
use chrono::Utc;
use tokio::process::Command;
use tokio::time::timeout;

use cupola::adapter::outbound::claude_code::ClaudeCodeHandle;
use cupola::application::port::agent_runner::{AgentExitStatus, AgentHandle, KillSignal};

type TestResult = Result<()>;

/// Primary verification: a child that emits more bytes than the OS pipe
/// buffer (typically 64 KiB on Linux) on **both** stdout and stderr,
/// then exits 0. Without an internal drain the child would block on
/// `write(2)` waiting for the parent to read, and `wait()` would hang
/// forever — surfacing as a tokio timeout here.
#[tokio::test]
async fn wait_returns_clean_exit_after_draining_oversized_stdout_and_stderr() -> TestResult {
    // 256 KiB on each pipe is comfortably above Linux's default 64 KiB
    // pipe-buffer cap and macOS's 16/64 KiB cap, so the assertion that
    // `wait()` completes proves the drain actually drained.
    let payload_bytes = 256 * 1024;
    let script = format!(
        // `head -c` emits exactly `payload_bytes` bytes from /dev/urandom
        // on stdout, then a similar block on stderr, then exits 0.
        // Using /dev/urandom rather than /dev/zero keeps the bytes
        // non-trivial without inflating the test's runtime.
        "head -c {n} /dev/urandom; head -c {n} /dev/urandom 1>&2",
        n = payload_bytes,
    );

    let mut command = Command::new("/bin/sh");
    command
        .arg("-c")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let started_at = Utc::now();
    let child = command.spawn()?;
    let handle: Box<dyn AgentHandle> = Box::new(ClaudeCodeHandle::from_spawned(child, started_at)?);

    let exit = timeout(Duration::from_secs(10), handle.wait())
        .await
        .map_err(|_| {
            anyhow::anyhow!("handle.wait() hung — drain likely blocked on a full pipe")
        })??;

    assert!(
        matches!(exit.exit_status, AgentExitStatus::Code(0)),
        "expected clean exit, got {:?}",
        exit.exit_status,
    );
    // The child here is `/bin/sh` emitting random bytes, never a
    // Claude CLI `result` envelope. Issue #121 (rate-limit / session
    // id) and issue #213 (per-skill structured output) both gate on
    // `parse_result_event` finding a valid envelope, so all three
    // optional fields stay `None` for this drain-shape smoke test.
    assert!(exit.final_session_id.is_none());
    assert!(exit.rate_limit.is_none());
    assert!(exit.parsed_output.is_none());
    Ok(())
}

/// `Drop` must best-effort kill a still-live child so a handle that
/// is dropped without `wait()` (task cancellation, shutdown panic)
/// does not leak an orphan agent process. The spawning Command does
/// **not** set `kill_on_drop` so this test exclusively measures
/// `ClaudeCodeHandle::Drop`'s own behaviour, not Tokio's.
#[cfg(unix)]
#[tokio::test]
async fn drop_kills_live_child_to_avoid_orphan_agent_process() -> TestResult {
    use std::time::Instant;

    use nix::errno::Errno;
    use nix::sys::signal::{Signal, kill};
    use nix::unistd::Pid;

    let mut command = Command::new("/bin/sh");
    command
        .arg("-c")
        // `exec sleep 60` so the shell replaces itself with sleep —
        // otherwise SIGKILL hits the shell while sleep keeps running
        // as a grandchild we can't observe.
        .arg("exec sleep 60")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Deliberately omit kill_on_drop(true): if it were set, Tokio's
    // own teardown would mask whether ClaudeCodeHandle::Drop did its
    // job.

    let started_at = Utc::now();
    let child = command.spawn()?;
    let handle = ClaudeCodeHandle::from_spawned(child, started_at)?;
    let pid_u32 = handle.pid();
    let pid = Pid::from_raw(i32::try_from(pid_u32)?);

    drop(handle);

    // Poll signal-0 (existence probe) until the kernel reports the
    // process is gone. After SIGKILL the process becomes a zombie;
    // it remains visible to `kill 0` until something reaps it. Tokio
    // reaps via its global SIGCHLD handler shortly after the Child
    // value drops, so a 5-second deadline is generous.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match kill(pid, None) {
            // Process gone (reaped or never existed): kill succeeded.
            Err(Errno::ESRCH) => break,
            // Still visible — either alive or zombie. Loop until reap.
            Ok(()) | Err(_) => {
                if Instant::now() > deadline {
                    return Err(anyhow::anyhow!(
                        "child pid {pid_u32} still visible 5s after handle drop — Drop did not kill",
                    ));
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
        // Defensive belt: send SIGCHLD to ourselves to nudge the
        // reaper if the runtime is idle. Cheap and harmless.
        let _ = kill(Pid::this(), Signal::SIGCHLD);
    }
    Ok(())
}

/// `request_kill` must drive the child to terminate and `wait()` must
/// then resolve to a non-success exit. A long-sleeping child without
/// the kill would otherwise outlast the test's outer timeout.
#[tokio::test]
async fn request_kill_terminates_long_running_child() -> TestResult {
    let mut command = Command::new("/bin/sh");
    command
        .arg("-c")
        .arg("sleep 60")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let started_at = Utc::now();
    let child = command.spawn()?;
    let mut handle = ClaudeCodeHandle::from_spawned(child, started_at)?;

    let pid = handle.pid();
    assert!(pid > 0, "spawned child should expose a real pid");
    assert_eq!(handle.started_at(), started_at);

    handle.request_kill(KillSignal::Kill).await?;

    let boxed: Box<dyn AgentHandle> = Box::new(handle);
    let exit = timeout(Duration::from_secs(5), boxed.wait())
        .await
        .map_err(|_| {
            anyhow::anyhow!("handle.wait() hung after request_kill — kill did not propagate")
        })??;

    assert!(
        !exit.exit_status.success(),
        "killed child must not report a success exit, got {:?}",
        exit.exit_status,
    );
    Ok(())
}
