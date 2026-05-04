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
//! pipe to EOF concurrently with the child's lifetime. `wait()`
//! reaps the child first (closing its stdout/stderr on exit), then
//! awaits the drain tasks so no buffered bytes are lost on the way
//! out. T5.9 does not yet surface those bytes to callers; later
//! slices that add session-id parsing or rate-limit detection will
//! consume them in place.

use std::process::ExitStatus;

use anyhow::{Context, Result, anyhow};
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Child;
use tokio::task::JoinHandle;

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
    /// reaped — there is no live process to signal.
    child: Option<Child>,
    stdout_drain: Option<JoinHandle<std::io::Result<Vec<u8>>>>,
    stderr_drain: Option<JoinHandle<std::io::Result<Vec<u8>>>>,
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

async fn drain_to_eof<R>(mut reader: R) -> std::io::Result<Vec<u8>>
where
    R: AsyncRead + Unpin,
{
    // T5.9 only needs the bytes consumed; later slices that detect
    // rate-limit signals from the tail of the stream will replace
    // this with a bounded ring buffer. Reading into a Vec is fine
    // for the controlled-command tests because they cap the total
    // payload at a few hundred KiB.
    let mut buf = Vec::new();
    reader.read_to_end(&mut buf).await?;
    Ok(buf)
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
        let mut child = self
            .child
            .take()
            .ok_or_else(|| anyhow!("ClaudeCodeHandle::wait called twice"))?;

        let status = child
            .wait()
            .await
            .context("failed to await Claude Code child exit")?;

        // Drain tasks read to EOF. EOF arrives when the child closes
        // its pipes, which happens at exit, so awaiting the JoinHandles
        // after `child.wait()` will not hang. We swallow the byte
        // payloads here because T5.9 does not yet expose them; future
        // slices that parse session ids / rate-limit signals will
        // replace these `_` bindings with real consumers.
        if let Some(drain) = self.stdout_drain.take() {
            let _ = drain.await;
        }
        if let Some(drain) = self.stderr_drain.take() {
            let _ = drain.await;
        }

        Ok(AgentExit {
            exit_status: translate_exit_status(status),
            final_session_id: None,
            rate_limit: None,
            parsed_output: None,
        })
    }
}
