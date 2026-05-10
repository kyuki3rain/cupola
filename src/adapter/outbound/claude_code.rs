//! Claude Code adapter — opaque handle wrapping one spawned agent
//! process with internal stdout/stderr drain.
//!
//! T5.9 shipped the bare drain skeleton; issue #121 extends it with
//! the production safeguards `docs/architecture/agent-runner.md` calls
//! for:
//!
//! - per-run stdout/stderr persistence to disk (when log paths are
//!   supplied), so operators can grep agent output after the fact and
//!   the bytes are not lost when the daemon dies between cycles
//! - a small rolling tail buffer over stdout, scanned at `wait()` time
//!   to extract `final_session_id` and a [`RateLimitHit`] from the
//!   final `result` JSON event the Claude Code CLI emits with
//!   `--print --output-format json`
//!
//! Why an internal drain at all: per the architecture doc
//! ("Implementation safety notes") the v1 Claude Code adapter must
//! "keep draining stdout/stderr even if log-file creation fails, so
//! the child cannot block on a full pipe". Without this the agent
//! would deadlock once it emitted ~64 KiB of output (the default Linux
//! pipe-buffer cap) while the parent was busy with anything else, and
//! `wait()` would never resolve.
//!
//! As a defence-in-depth against callers that drop the handle without
//! calling `wait()` (task cancellation, shutdown panics), [`Drop`]
//! best-effort kills the still-live child so we don't leak orphan
//! agent processes, and unregisters the PID from the optional
//! [`ChildProcessRegistry`] (issue #121) so a future shutdown sweep
//! does not signal a dead PID.

use std::path::PathBuf;
use std::process::ExitStatus;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, anyhow};
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde_json::Value;
use tokio::fs::{File as TokioFile, OpenOptions};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufWriter};
use tokio::process::Child;
use tokio::task::{JoinError, JoinHandle};

use crate::adapter::outbound::child_process_registry::ChildProcessRegistry;
use crate::adapter::outbound::claude_code_rate_limit::detect_rate_limit;
use crate::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, KillSignal, RateLimitHit, SessionId, SlotRelease,
};

/// Maximum number of bytes the per-pipe rolling tail buffer keeps for
/// post-spawn rate-limit / session-id parsing. The Claude Code
/// `result` envelope is ~1 KiB; 64 KiB leaves comfortable headroom for
/// future fields and for `--output-format stream-json` modes where
/// many small NDJSON lines precede the final `type=result` line.
const TAIL_BUFFER_CAP: usize = 64 * 1024;

/// On-disk log file paths for per-run stdout/stderr persistence (R-OB.3).
///
/// Conventionally the runner places these under
/// `.cupola/logs/process-runs/`; the handle is path-agnostic so tests
/// (and future runners) can redirect to temp dirs without forking the
/// adapter. Both files are created `append`+`create` so a re-spawn
/// against the same path concatenates rather than truncating
/// historical bytes.
#[derive(Debug, Clone)]
pub struct LogPaths {
    pub stdout: PathBuf,
    pub stderr: PathBuf,
}

/// Live, runner-owned handle to one spawned Claude Code process.
///
/// Constructed by the runner's spawn path (and by the T5.9 adapter
/// test via [`ClaudeCodeHandle::from_spawned`]) once a child has been
/// launched with both pipes set to `Stdio::piped()`. The two drain
/// tasks are kicked off immediately so the child can never block on a
/// full pipe between construction and the eventual `wait()`.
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
    stdout_drain: Option<JoinHandle<DrainOutcome>>,
    stderr_drain: Option<JoinHandle<DrainOutcome>>,
    /// Rolling tail of stdout bytes used by `wait()` to extract the
    /// final `result` JSON envelope. Shared with the stdout drain task
    /// via `Arc<Mutex<...>>` because the drain holds a write lock on
    /// every chunk while `wait()` snapshots after the drain joins.
    /// `Mutex` (not `RwLock`) is sufficient — there is exactly one
    /// reader and exactly one writer, and the writer is single-tasked.
    stdout_tail: Arc<Mutex<TailBuffer>>,
    /// Optional shared registry that tracks live child PIDs across
    /// multiple in-flight handles. Issue #121 introduces it so a
    /// shutdown sweep / panic hook can SIGKILL still-running children
    /// without each handle owning its own teardown logic. The handle
    /// registers the PID at construction and unregisters it once
    /// `wait()` reaps the child or `Drop` fires.
    child_registry: Option<Arc<ChildProcessRegistry>>,
    /// Optional capacity-return callback transferred from the
    /// runner's `Slot` at spawn time. Per
    /// `docs/architecture/agent-runner.md` capacity returns at reap,
    /// not at spawn — `Drop` fires the closure exactly once via
    /// `Option::take` so a `wait()` reap and a cancellation drop
    /// cannot double-decrement.
    slot_release: Option<SlotRelease>,
}

/// What the drain task hands back through its [`JoinHandle`]. The
/// I/O outcome is propagated separately so a partial-write log file
/// can be logged at warn-level without masking the child's exit
/// status — the architecture doc explicitly forbids letting log-file
/// failure block the child.
struct DrainOutcome {
    io: std::io::Result<()>,
}

impl ClaudeCodeHandle {
    /// Adopt an already-spawned child and start draining both pipes
    /// without persisting them to disk. T5.9's smoke-test shape; the
    /// production runner uses [`ClaudeCodeHandle::from_spawned_with_logs`]
    /// so per-run logs land under `.cupola/logs/process-runs/`.
    pub fn from_spawned(child: Child, started_at: DateTime<Utc>) -> Result<Self> {
        Self::build(child, started_at, None, None, None)
    }

    /// Production constructor: drain both pipes, tee them to the given
    /// log files, register the PID in the shared
    /// [`ChildProcessRegistry`] so shutdown can best-effort kill any
    /// still-live children, and adopt the slot's capacity-return
    /// callback so it fires at reap (per
    /// `docs/architecture/agent-runner.md`) rather than at spawn.
    ///
    /// Per the architecture doc the drain MUST keep running even if
    /// log-file creation fails — otherwise the child blocks on a full
    /// pipe and `wait()` hangs. This constructor therefore creates
    /// the parent directory up-front so a permission / disk-space
    /// failure surfaces here (where the runner can fall back to a
    /// no-log spawn) rather than mid-drain (where the only safe
    /// recovery is to drop the bytes and keep draining).
    pub async fn from_spawned_with_logs(
        child: Child,
        started_at: DateTime<Utc>,
        log_paths: LogPaths,
        child_registry: Option<Arc<ChildProcessRegistry>>,
        slot_release: Option<SlotRelease>,
    ) -> Result<Self> {
        if let Some(parent) = log_paths.stdout.parent() {
            tokio::fs::create_dir_all(parent).await.with_context(|| {
                format!("creating log directory for stdout at {}", parent.display())
            })?;
        }
        if let Some(parent) = log_paths.stderr.parent() {
            // Idempotent for the common case where stdout/stderr live
            // in the same directory; the second `create_dir_all` is a
            // no-op and preserves the up-front-failure contract.
            tokio::fs::create_dir_all(parent).await.with_context(|| {
                format!("creating log directory for stderr at {}", parent.display())
            })?;
        }
        Self::build(
            child,
            started_at,
            Some(log_paths),
            child_registry,
            slot_release,
        )
    }

    fn build(
        mut child: Child,
        started_at: DateTime<Utc>,
        log_paths: Option<LogPaths>,
        child_registry: Option<Arc<ChildProcessRegistry>>,
        slot_release: Option<SlotRelease>,
    ) -> Result<Self> {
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

        let stdout_tail = Arc::new(Mutex::new(TailBuffer::new(TAIL_BUFFER_CAP)));
        let stdout_log_path = log_paths.as_ref().map(|p| p.stdout.clone());
        let stderr_log_path = log_paths.as_ref().map(|p| p.stderr.clone());

        let stdout_tail_for_task = Arc::clone(&stdout_tail);
        let stdout_drain = tokio::spawn(async move {
            DrainOutcome {
                io: drain_to_log(stdout, stdout_log_path, Some(stdout_tail_for_task)).await,
            }
        });
        let stderr_drain = tokio::spawn(async move {
            DrainOutcome {
                io: drain_to_log(stderr, stderr_log_path, None).await,
            }
        });

        if let Some(reg) = child_registry.as_ref() {
            reg.register(pid);
        }

        // `log_paths` is consumed at construction time by being moved
        // into the per-pipe drain tasks; we don't keep a copy on the
        // handle because nothing on the handle's external surface
        // exposes the paths (the runner writes them and the user
        // greps the directory directly per `docs/commands/logs.md`).
        let _ = log_paths;

        Ok(Self {
            pid,
            started_at,
            child: Some(child),
            stdout_drain: Some(stdout_drain),
            stderr_drain: Some(stderr_drain),
            stdout_tail,
            child_registry,
            slot_release,
        })
    }
}

/// Bounded rolling tail of the most recent stdout bytes. Maintains
/// the invariant `bytes.len() <= cap`: once total bytes exceed `cap`,
/// the oldest bytes are evicted from the front. Sized to fit the
/// largest expected `result` envelope plus comfortable headroom for
/// stream-json's intermediate events.
struct TailBuffer {
    bytes: Vec<u8>,
    cap: usize,
}

impl TailBuffer {
    fn new(cap: usize) -> Self {
        Self {
            bytes: Vec::with_capacity(cap),
            cap,
        }
    }

    fn extend(&mut self, chunk: &[u8]) {
        // Fast path: if the chunk alone meets or exceeds the cap, the
        // tail is just the chunk's last `cap` bytes. Avoids paying
        // `Vec::drain` cost in the chatty / large-chunk case.
        if chunk.len() >= self.cap {
            self.bytes.clear();
            self.bytes
                .extend_from_slice(&chunk[chunk.len() - self.cap..]);
            return;
        }
        let total = self.bytes.len() + chunk.len();
        if total > self.cap {
            self.bytes.drain(0..(total - self.cap));
        }
        self.bytes.extend_from_slice(chunk);
    }

    fn snapshot(&self) -> Vec<u8> {
        self.bytes.clone()
    }
}

/// Drain `reader` to EOF, optionally teeing every chunk to `log_path`
/// and to the rolling tail buffer.
///
/// Per `docs/architecture/agent-runner.md`'s implementation safety
/// notes: the drain MUST continue even if the log file fails mid-write
/// — the only thing that must not be allowed to happen is the child
/// blocking on a full pipe. We therefore fall back to "drain bytes,
/// drop them" rather than propagating a write error.
async fn drain_to_log<R>(
    mut reader: R,
    log_path: Option<PathBuf>,
    tail: Option<Arc<Mutex<TailBuffer>>>,
) -> std::io::Result<()>
where
    R: AsyncReadExt + Unpin,
{
    let mut log_writer: Option<BufWriter<TokioFile>> = match log_path.as_ref() {
        Some(path) => {
            let file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .await
                .map_err(|err| {
                    tracing::warn!(
                        path = %path.display(),
                        error = %err,
                        "failed to open Claude Code log file; bytes will still be drained but not persisted",
                    );
                    err
                });
            // Per the architecture doc, log-file failure must not stop
            // the drain. Demote to `None` so the loop below still runs.
            file.ok().map(BufWriter::new)
        }
        None => None,
    };

    let mut buf = vec![0u8; 8 * 1024];
    let mut log_dirty = false;
    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        if let Some(tail) = tail.as_ref() {
            // Acquire/release per chunk; never holds the lock across
            // an `.await` so a poisoned `Mutex` cannot wedge the
            // drain. Poison would surface only if a concurrent
            // snapshotter panicked, which `wait()` is structured to
            // avoid.
            if let Ok(mut g) = tail.lock() {
                g.extend(&buf[..n]);
            } else {
                tracing::warn!("tail buffer mutex poisoned; rate-limit detection may miss bytes");
            }
        }
        if let Some(writer) = log_writer.as_mut() {
            if let Err(err) = writer.write_all(&buf[..n]).await {
                tracing::warn!(
                    error = %err,
                    "failed to persist Claude Code bytes to log; continuing drain",
                );
                // Demote so subsequent chunks don't repeat the error.
                log_writer = None;
            } else {
                log_dirty = true;
            }
        }
    }

    if let Some(mut writer) = log_writer {
        if log_dirty && let Err(err) = writer.flush().await {
            tracing::warn!(
                error = %err,
                "failed to flush Claude Code log buffer at EOF",
            );
        }
        // Best-effort: shutdown closes the file descriptor underneath
        // BufWriter. Errors are warned but not propagated — the bytes
        // are already safely on disk via flush.
        if let Err(err) = writer.shutdown().await {
            tracing::warn!(
                error = %err,
                "failed to shutdown Claude Code log writer at EOF",
            );
        }
    }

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

/// Scan the rolling stdout tail for the final `type=result` JSON
/// envelope and return it parsed.
///
/// Two output shapes the Claude Code CLI emits:
///
/// 1. `--output-format json`: stdout is exactly one JSON object. The
///    whole tail (or its trailing portion if the buffer rolled over)
///    parses as a `Value` with `type == "result"`.
/// 2. `--output-format stream-json`: stdout is NDJSON. The last line
///    is the `type=result` envelope; earlier lines are intermediate
///    events. Reverse iteration finds the result line.
///
/// The function returns `None` for any input that is not a recognisable
/// `result` envelope — partial JSON from a rolled-over front, malformed
/// bytes from a non-Claude-Code child (e.g. the `/bin/sh` adapter
/// smoke test), or a child that exited before printing anything.
///
/// The scan operates on raw bytes (not `&str`) because the rolling
/// 64 KiB tail buffer may begin mid–multi-byte UTF-8 character once
/// stdout exceeds the buffer cap. Going through `str::from_utf8` on
/// the whole tail would fail in that case and silently drop a valid
/// `result` envelope on the final line.
fn parse_result_event(tail: &[u8]) -> Option<Value> {
    // Fast path: `--output-format json` emits a single object that
    // covers the entire stdout. `from_slice` ignores trailing
    // whitespace, so a clean envelope (with or without trailing
    // newline) parses straight through.
    if let Ok(value) = serde_json::from_slice::<Value>(tail)
        && is_result_event(&value)
    {
        return Some(value);
    }
    // NDJSON path: split on `\n` byte boundaries (NDJSON is
    // newline-delimited and JSON itself cannot contain a literal
    // unescaped LF, so byte-level splitting is safe regardless of
    // the surrounding UTF-8 state). Walking from the back finds the
    // final `type=result` envelope without needing to validate the
    // (possibly truncated) front of the buffer as UTF-8.
    for raw_line in tail.rsplit(|b| *b == b'\n') {
        let line = trim_ascii_whitespace(raw_line);
        if line.is_empty() {
            continue;
        }
        if let Ok(value) = serde_json::from_slice::<Value>(line)
            && is_result_event(&value)
        {
            return Some(value);
        }
    }
    None
}

/// Strip ASCII whitespace from both ends of a byte slice. Equivalent
/// to `str::trim` for the ASCII subset, which is all we expect at NDJSON
/// line boundaries (`\r`, `\t`, ` `). Avoids a `from_utf8` round-trip
/// on a slice that may start mid–multi-byte char, which is the whole
/// reason `parse_result_event` operates on raw bytes.
fn trim_ascii_whitespace(bytes: &[u8]) -> &[u8] {
    let start = bytes
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    let end = bytes
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map_or(start, |i| i + 1);
    &bytes[start..end]
}

fn is_result_event(value: &Value) -> bool {
    value.get("type").and_then(Value::as_str) == Some("result")
}

/// Pull the authoritative `session_id` out of a parsed result event.
/// Empty / missing values demote to `None` so callers can rely on
/// `Some(_)` meaning "the runtime stamped a usable session id" without
/// re-checking emptiness. This matches what
/// `process_runs.session_id` expects per `docs/architecture/metadata.md`.
fn extract_session_id(result_event: &Value) -> Option<SessionId> {
    let raw = result_event.get("session_id")?.as_str()?;
    if raw.is_empty() {
        return None;
    }
    Some(raw.to_string())
}

#[async_trait]
impl AgentHandle for ClaudeCodeHandle {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn started_at(&self) -> DateTime<Utc> {
        self.started_at
    }

    fn try_wait(&mut self) -> Result<bool> {
        // `child = None` means `wait()` already reaped the child. The
        // pool's `collect_exited` should still see this as "exited" so a
        // handle held past its `wait()` is drained idempotently rather
        // than leaking in `entries`.
        let Some(child) = self.child.as_mut() else {
            return Ok(true);
        };
        match child.try_wait() {
            Ok(Some(_)) => Ok(true),
            Ok(None) => Ok(false),
            Err(err) => Err(err).context("polling Claude Code child for exit"),
        }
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
        // pathology visible in daemon logs for debugging.
        if let Some(drain) = self.stdout_drain.take() {
            log_drain_outcome(pid, "stdout", drain.await);
        }
        if let Some(drain) = self.stderr_drain.take() {
            log_drain_outcome(pid, "stderr", drain.await);
        }

        // Unregister BEFORE returning so a shutdown sweep that fires
        // between `wait()` resolving and the caller dropping the
        // `AgentExit` does not signal an already-reaped PID. `Drop`
        // also unregisters as a backstop, but `Drop` only fires once
        // and idempotent unregister keeps the invariant simple.
        if let Some(reg) = self.child_registry.as_ref() {
            reg.unregister(pid);
        }

        let tail_snapshot = match self.stdout_tail.lock() {
            Ok(guard) => guard.snapshot(),
            Err(err) => {
                tracing::warn!(
                    pid,
                    error = %err,
                    "stdout tail mutex poisoned; rate-limit / session-id parsing skipped",
                );
                Vec::new()
            }
        };

        let mut final_session_id: Option<SessionId> = None;
        let mut rate_limit: Option<RateLimitHit> = None;

        if !tail_snapshot.is_empty()
            && let Some(result_event) = parse_result_event(&tail_snapshot)
        {
            final_session_id = extract_session_id(&result_event);
            rate_limit = detect_rate_limit(&result_event);
        }

        Ok(AgentExit {
            exit_status: translate_exit_status(status),
            final_session_id,
            rate_limit,
            // Structured-output parsing (PR draft, thread replies)
            // belongs to per-skill parsers landing in a follow-up
            // slice. Issue #121 only wires the rate-limit / session-id
            // halves of `result` envelope parsing; the parse-failure
            // branch in Resolve already covers `parsed_output = None`.
            parsed_output: None,
        })
    }
}

fn log_drain_outcome(
    pid: u32,
    pipe: &'static str,
    outcome: std::result::Result<DrainOutcome, JoinError>,
) {
    match outcome {
        Ok(DrainOutcome { io: Ok(()) }) => {}
        Ok(DrainOutcome { io: Err(io_err) }) => {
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
    /// handle is gone, and the registry entry is unwound so a
    /// shutdown sweep that runs *after* this Drop does not signal a
    /// dead PID.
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
        if let Some(reg) = self.child_registry.as_ref() {
            reg.unregister(self.pid);
        }
        // Capacity returns to the runner exactly once per spawned
        // handle: `wait()` reap or any non-`wait` Drop both flow
        // through here. `Option::take` makes the call idempotent —
        // a future code path that explicitly fires the release before
        // Drop (e.g. a manual relinquish API) cannot accidentally
        // double-decrement the runner's in-flight counter.
        if let Some(release) = self.slot_release.take() {
            release();
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn result_event_json(
        session_id: &str,
        is_error: bool,
        api_error_status: Option<i64>,
    ) -> String {
        let mut obj = serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": is_error,
            "session_id": session_id,
            "result": "ok",
        });
        if let Some(s) = api_error_status {
            obj["api_error_status"] = Value::from(s);
        }
        obj.to_string()
    }

    #[test]
    fn tail_buffer_keeps_only_the_last_cap_bytes() {
        let mut tail = TailBuffer::new(8);
        tail.extend(b"abcdef");
        assert_eq!(tail.snapshot(), b"abcdef");
        tail.extend(b"123456");
        // total 12 -> last 8 are "ef123456"
        assert_eq!(tail.snapshot(), b"ef123456");
    }

    #[test]
    fn tail_buffer_handles_chunk_larger_than_cap() {
        let mut tail = TailBuffer::new(4);
        tail.extend(b"abcdefghij");
        // last 4 of "abcdefghij" -> "ghij"
        assert_eq!(tail.snapshot(), b"ghij");
    }

    #[test]
    fn parse_result_event_finds_single_object() {
        let raw = result_event_json("abc-123", false, None);
        let v = parse_result_event(raw.as_bytes()).expect("must parse single-object result");
        assert_eq!(extract_session_id(&v).as_deref(), Some("abc-123"));
    }

    #[test]
    fn parse_result_event_finds_last_line_in_ndjson_stream() {
        // Stream-JSON: a few intermediate events, then the final result.
        let stream = format!(
            "{}\n{}\n{}\n",
            r#"{"type":"system","subtype":"init"}"#,
            r#"{"type":"assistant","content":"hi"}"#,
            result_event_json("session-final", true, Some(429)),
        );
        let v = parse_result_event(stream.as_bytes()).expect("must parse last NDJSON result");
        assert_eq!(extract_session_id(&v).as_deref(), Some("session-final"));
        // detect_rate_limit driven by the parsed value: 429 + "ok"
        // (text doesn't match any window/quota signature, so falls back
        // to Other("unclassified_429")).
        let hit = detect_rate_limit(&v).expect("429 + is_error must classify");
        match hit.kind {
            crate::application::port::agent_runner::RateLimitKind::Other(label) => {
                assert_eq!(label, "unclassified_429");
            }
            other => panic!("expected unclassified_429, got {other:?}"),
        }
    }

    #[test]
    fn parse_result_event_returns_none_for_non_json_output() {
        // /bin/sh smoke-test child emits random bytes, never JSON.
        assert!(parse_result_event(b"\x00\x01\x02 not json at all").is_none());
    }

    /// Regression: when the rolling tail buffer overflows mid–multi-byte
    /// UTF-8 character (`å` is two bytes; truncating after the first
    /// byte leaves an invalid UTF-8 prefix), the scan must still find
    /// the final NDJSON `result` line. The earlier implementation
    /// converted the whole buffer to `&str` first and would silently
    /// drop the valid trailing envelope here.
    #[test]
    fn parse_result_event_recovers_when_tail_starts_mid_multibyte_char() {
        // `0xc3` is the lead byte of `å` (`0xc3 0xa5`); on its own it
        // is invalid UTF-8 and is what a buffer rolled mid-character
        // would expose at the front.
        let mut bytes: Vec<u8> = vec![0xc3];
        bytes.extend_from_slice(b"\nleftover non-json line\n");
        bytes.extend_from_slice(result_event_json("session-tail", false, None).as_bytes());
        bytes.push(b'\n');
        let v = parse_result_event(&bytes)
            .expect("must parse trailing result line despite invalid UTF-8 prefix");
        assert_eq!(extract_session_id(&v).as_deref(), Some("session-tail"));
    }

    /// Trailing CR (`\r\n`) and intermediate whitespace must not
    /// prevent line-level matching — `trim_ascii_whitespace`
    /// normalises both ends of every candidate.
    #[test]
    fn parse_result_event_tolerates_crlf_and_blank_lines() {
        let envelope = result_event_json("session-crlf", false, None);
        let stream = format!(
            "{}\r\n\r\n   \r\n{}\r\n",
            r#"{"type":"system","subtype":"init"}"#, envelope,
        );
        let v = parse_result_event(stream.as_bytes())
            .expect("CRLF / blank lines must not block matching");
        assert_eq!(extract_session_id(&v).as_deref(), Some("session-crlf"));
    }

    #[test]
    fn extract_session_id_demotes_empty_string_to_none() {
        let v: Value = serde_json::from_str(r#"{"type":"result","session_id":""}"#)
            .expect("inline fixture must parse");
        assert!(extract_session_id(&v).is_none());
    }

    /// Acceptance: the documented 5-hour-window `result` envelope
    /// classifies through `parse_result_event` + `detect_rate_limit`.
    /// This pins the wiring `wait()` does to surface rate-limit hits
    /// to Resolve.
    #[test]
    fn five_hour_window_envelope_yields_rate_limit_hit() {
        let envelope = serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": true,
            "api_error_status": 429,
            "session_id": "session-five-hour",
            "result": "5-hour limit reached ∙ resets 12pm",
        })
        .to_string();
        let v = parse_result_event(envelope.as_bytes()).expect("envelope must parse");
        let hit = detect_rate_limit(&v).expect("expected FiveHourWindow classification");
        assert!(matches!(
            hit.kind,
            crate::application::port::agent_runner::RateLimitKind::FiveHourWindow
        ));
        assert_eq!(extract_session_id(&v).as_deref(), Some("session-five-hour"));
    }
}
