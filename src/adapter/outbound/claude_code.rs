//! Claude Code adapter — opaque handle wrapping one spawned agent
//! process with internal stdout/stderr drain.
//!
//! T5.9 ships only the handle half of the Claude Code adapter; the
//! runner-side spawn flag wiring (Claude-specific CLI args,
//! permissions templates, env allowlisting, session-id / rate-limit
//! parsing) is deliberately deferred to follow-up slices and is not
//! present here. Per `docs/tasks.md` T5.9, the primary verification is
//! an `Adapter` test around a controlled command (`/bin/sh`) that
//! exercises the drain semantics — see
//! `tests/claude_code_adapter.rs`.
//!
//! Why an internal drain at all: per
//! `docs/architecture/agent-runner.md` ("Implementation safety
//! notes") the v1 Claude Code adapter must "keep draining stdout/
//! stderr even if log-file creation fails, so the child cannot block
//! on a full pipe". Without this the agent would deadlock once it
//! emitted ~64 KiB of output (the default Linux pipe-buffer cap)
//! while the parent was busy with anything else, and `wait()` would
//! never resolve.
//!
//! The handle owns the [`tokio::process::Child`] and two
//! [`tokio::task::JoinHandle`]s — one per pipe — that read each
//! pipe to EOF concurrently with the child's lifetime. The drains
//! discard their bytes into [`tokio::io::sink`], keeping per-pipe
//! memory bounded by one tokio copy buffer regardless of how chatty
//! the child is. T5.9 does not yet need to inspect those bytes;
//! later slices that add session-id parsing or rate-limit detection
//! will replace the sink with a bounded ring buffer in place.
//!
//! `wait()` reaps the child first (closing its stdout/stderr on
//! exit), then awaits the drain tasks so they finish cleanly. Any
//! drain failure (panic / I/O error) is surfaced via `tracing::warn!`
//! rather than failing the wait — the child's exit status is the
//! authoritative outcome and a drain pathology (e.g. one pipe
//! closing early) shouldn't mask it. As a defence-in-depth against
//! callers that drop the handle without calling `wait()` (task
//! cancellation, shutdown panics), [`Drop`] best-effort kills the
//! still-live child so we don't leak orphan agent processes.

use std::process::ExitStatus;

use anyhow::{Context, Result, anyhow};
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use tokio::io::{self, AsyncRead};
use tokio::process::Child;
use tokio::task::{JoinError, JoinHandle};

use crate::application::port::agent_runner::{AgentExit, AgentExitStatus, AgentHandle, KillSignal};

/// Live, runner-owned handle to one spawned Claude Code process.
///
/// Constructed by the runner's spawn path (and by the T5.9 adapter
/// test via [`ClaudeCodeHandle::from_spawned`]) once a child has been
/// launched with both pipes set to `Stdio::piped()`. The two drain
/// tasks are kicked off immediately so the child can never block on a
/// full pipe between `from_spawned` and the eventual `wait()`.
pub struct ClaudeCodeHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    /// `None` after `wait()` has consumed the child. `request_kill`
    /// becomes a no-op in that window because the child is already
    /// reaped — there is no live process to signal. `Drop` also keys
    /// off this field: a `Some` here means the handle was dropped
    /// without a successful `wait()`, so the child still needs a
    /// best-effort kill.
    child: Option<Child>,
    stdout_drain: Option<JoinHandle<std::io::Result<()>>>,
    stderr_drain: Option<JoinHandle<std::io::Result<()>>>,
}

impl ClaudeCodeHandle {
    /// Adopt an already-spawned child and start draining both pipes.
    ///
    /// The caller is responsible for wiring `Stdio::piped()` on
    /// stdout/stderr before spawn; otherwise the handle would have
    /// nothing to drain and `from_spawned` returns an error so the
    /// misconfiguration surfaces immediately rather than as a
    /// mysterious deadlock later.
    ///
    /// `started_at` is captured by the caller (typically just before
    /// `Command::spawn`) so that the pool's stall detection — which
    /// reads `AgentHandle::started_at()` per
    /// `docs/architecture/agent-runner.md#stall-detection-ownership`
    /// — sees a wall-clock time at least as old as the child's actual
    /// fork time.
    pub fn from_spawned(mut child: Child, started_at: DateTime<Utc>) -> Result<Self> {
        let pid = child
            .id()
            .ok_or_else(|| anyhow!("spawned child has no pid (already exited?)"))?;

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("ClaudeCodeHandle requires Stdio::piped() on stdout"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| anyhow!("ClaudeCodeHandle requires Stdio::piped() on stderr"))?;

        let stdout_drain = tokio::spawn(drain_to_eof(stdout));
        let stderr_drain = tokio::spawn(drain_to_eof(stderr));

        Ok(Self {
            pid,
            started_at,
            child: Some(child),
            stdout_drain: Some(stdout_drain),
            stderr_drain: Some(stderr_drain),
        })
    }
}

async fn drain_to_eof<R>(mut reader: R) -> std::io::Result<()>
where
    R: AsyncRead + Unpin,
{
    // Discard bytes via `tokio::io::sink()` instead of accumulating
    // them in a `Vec`. The job of this task is to keep the OS pipe
    // empty so the child cannot block on `write(2)` — it does *not*
    // need to expose the bytes upstream in T5.9, and unbounded
    // buffering of a chatty Claude Code session (megabytes of tool
    // output) would risk OOM on the daemon. Later slices that need
    // tail bytes for rate-limit detection or session-id parsing will
    // replace the sink with a bounded ring buffer at this same
    // call site, without changing the JoinHandle's payload contract.
    let mut sink = io::sink();
    io::copy(&mut reader, &mut sink).await?;
    Ok(())
}

fn translate_exit_status(status: ExitStatus) -> AgentExitStatus {
    if let Some(code) = status.code() {
        return AgentExitStatus::Code(code);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return AgentExitStatus::Signal(signal);
        }
    }
    // Per the port contract this branch is unreachable on Unix because
    // an `ExitStatus` always carries either a code or a signal. We
    // still encode the fallback as `Code(-1)` so a hypothetical
    // non-Unix backend cannot panic this path.
    AgentExitStatus::Code(-1)
}

#[async_trait]
impl AgentHandle for ClaudeCodeHandle {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn started_at(&self) -> DateTime<Utc> {
        self.started_at
    }

    async fn request_kill(&mut self, signal: KillSignal) -> Result<()> {
        let Some(child) = self.child.as_mut() else {
            // Child already reaped via `wait()`; nothing to signal.
            // Treating this as success keeps shutdown / stall paths
            // idempotent — the caller doesn't need to coordinate
            // with whoever ran `wait()`.
            return Ok(());
        };

        match signal {
            // `tokio::process::Child::start_kill` sends SIGKILL on
            // Unix (and `TerminateProcess` on Windows). It does not
            // wait for the child to exit; `wait()` later reaps it.
            KillSignal::Kill => child
                .start_kill()
                .context("failed to send kill signal to Claude Code child")?,

            KillSignal::Terminate => {
                #[cfg(unix)]
                {
                    use nix::sys::signal::{Signal, kill};
                    use nix::unistd::Pid;
                    // PIDs on every supported Unix fit comfortably in
                    // i32; reject the impossible case explicitly
                    // rather than silently casting so a future
                    // platform with wider PIDs cannot misroute the
                    // signal to PID 0 / -1 / a process group.
                    let pid_i32 = i32::try_from(self.pid).map_err(|_| {
                        anyhow!(
                            "Claude Code child pid {} does not fit in i32 for SIGTERM",
                            self.pid,
                        )
                    })?;
                    kill(Pid::from_raw(pid_i32), Signal::SIGTERM)
                        .context("failed to send SIGTERM to Claude Code child")?;
                }
                #[cfg(not(unix))]
                {
                    // Non-Unix backends have no graceful-terminate
                    // primitive equivalent to SIGTERM; fall back to
                    // the same kill-style teardown SIGKILL produces.
                    child
                        .start_kill()
                        .context("failed to send terminate signal to Claude Code child")?;
                }
            }
        }
        Ok(())
    }

    async fn wait(mut self: Box<Self>) -> Result<AgentExit> {
        let pid = self.pid;
        let mut child = self
            .child
            .take()
            .ok_or_else(|| anyhow!("ClaudeCodeHandle::wait called twice"))?;

        let status = child
            .wait()
            .await
            .context("failed to await Claude Code child exit")?;

        // Drain tasks read to EOF. EOF arrives when the child closes
        // its pipes, which happens at exit, so awaiting the
        // JoinHandles after `child.wait()` will not hang.
        //
        // Drain failures are *logged* rather than propagated: the
        // child's exit status is the authoritative outcome, and a
        // dropped panic / partial-read I/O error on a pipe whose
        // child has already exited shouldn't mask a clean
        // `AgentExit`. Surfacing through `tracing::warn!` keeps the
        // pathology visible in daemon logs for debugging while later
        // slices that consume drained bytes can tighten this contract.
        if let Some(drain) = self.stdout_drain.take() {
            log_drain_outcome(pid, "stdout", drain.await);
        }
        if let Some(drain) = self.stderr_drain.take() {
            log_drain_outcome(pid, "stderr", drain.await);
        }

        Ok(AgentExit {
            exit_status: translate_exit_status(status),
            final_session_id: None,
            rate_limit: None,
            parsed_output: None,
        })
    }
}

fn log_drain_outcome(
    pid: u32,
    pipe: &'static str,
    outcome: std::result::Result<std::io::Result<()>, JoinError>,
) {
    match outcome {
        Ok(Ok(())) => {}
        Ok(Err(io_err)) => {
            tracing::warn!(
                pid,
                pipe,
                error = %io_err,
                "Claude Code drain task hit an I/O error",
            );
        }
        Err(join_err) => {
            tracing::warn!(
                pid,
                pipe,
                error = %join_err,
                "Claude Code drain task panicked or was cancelled",
            );
        }
    }
}

impl Drop for ClaudeCodeHandle {
    /// Best-effort cleanup for the cancellation / shutdown path where
    /// a caller drops the handle without going through `wait()`.
    /// Without this, `tokio::process::Child`'s default Drop *detaches*
    /// the child (it does not kill it unless the spawning Command set
    /// `kill_on_drop(true)`), which would leak orphan agent processes
    /// outliving the daemon. Drains' `JoinHandle`s are aborted too so
    /// runaway tasks don't continue holding pipe ends after the
    /// handle is gone.
    ///
    /// Errors from `start_kill` are intentionally swallowed: at this
    /// point there is no caller to receive a `Result`, and the most
    /// common cause (the child has already exited on its own) is the
    /// outcome we wanted anyway.
    fn drop(&mut self) {
        if let Some(child) = self.child.as_mut() {
            let _ = child.start_kill();
        }
        if let Some(drain) = self.stdout_drain.as_ref() {
            drain.abort();
        }
        if let Some(drain) = self.stderr_drain.as_ref() {
            drain.abort();
        }
    }
}
