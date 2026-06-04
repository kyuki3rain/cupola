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
    AgentExit, AgentExitStatus, AgentHandle, KillSignal, ParsedOutput, RateLimitHit, SessionId,
    SkillName, SlotRelease,
};
use crate::domain::process_run::ThreadReply;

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
    /// Skill that drove this spawn. `Some(...)` for production handles
    /// minted through [`ClaudeCodeHandle::from_spawned_with_logs`]; the
    /// test-only [`ClaudeCodeHandle::from_spawned`] entry point leaves
    /// it `None` because its `/bin/sh` children never emit a parseable
    /// skill envelope. `wait()` uses it to dispatch to the matching
    /// per-skill parser when the final `result` envelope is present.
    skill: Option<SkillName>,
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
    ///
    /// Skill-less: the test path never feeds a real Claude `result`
    /// envelope through this constructor, so [`AgentExit::parsed_output`]
    /// stays `None` regardless of what the wrapped child emits.
    pub fn from_spawned(child: Child, started_at: DateTime<Utc>) -> Result<Self> {
        Self::build(child, started_at, None, None, None, None)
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
        skill: SkillName,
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
            Some(skill),
        )
    }

    fn build(
        mut child: Child,
        started_at: DateTime<Utc>,
        log_paths: Option<LogPaths>,
        child_registry: Option<Arc<ChildProcessRegistry>>,
        slot_release: Option<SlotRelease>,
        skill: Option<SkillName>,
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
            skill,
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

/// Translate one parsed `result` envelope into a typed
/// [`ParsedOutput`] for the given skill.
///
/// Per-skill mapping (issue #244 — splits the previous single
/// `parse_pr_draft` arm so fix skills produce the
/// [`ParsedOutput::ThreadReplies`] variant the
/// `decide_design_fixing_succeeded` / `decide_impl_fixing_succeeded`
/// row tables already consume):
///
/// - [`SkillName::Design`] / [`SkillName::Impl`] → derive
///   [`ParsedOutput::PrDraft`] from the envelope's `result` string. The
///   first non-empty line (with leading markdown `#` stripped) becomes
///   `pr_title`; the full trimmed text becomes `pr_body` so the title
///   stays embedded in the PR body alongside any subsequent commentary
///   the agent emitted.
/// - [`SkillName::DesignFix`] / [`SkillName::ImplFix`] → derive
///   [`ParsedOutput::ThreadReplies`] by scanning the `result` text for
///   the fenced ```json``` block the `fix.md` prompt asks the agent to
///   emit. Each `{thread_id, response, resolved}` entry inside the
///   block becomes one [`ThreadReply`]; an empty `threads` array (the
///   documented CI/conflict-only shape) is still a valid output that
///   advances the row through `decide_*_fixing_succeeded` Row 8.
/// - [`SkillName::Steering`] → [`ParsedOutput::Empty`]. Steering
///   currently has no PR / thread-reply surface area, so the resolved
///   row carries no typed payload.
///
/// Returns `None` when the envelope has no usable `result` text (empty
/// string, missing field, or whitespace-only) so Resolve's parse-failure
/// branch fires instead of persisting a meaningless empty payload.
fn parse_skill_output(skill: SkillName, result_event: &Value) -> Option<ParsedOutput> {
    match skill {
        SkillName::Design | SkillName::Impl => parse_pr_draft(result_event),
        SkillName::DesignFix | SkillName::ImplFix => parse_thread_replies(result_event),
        SkillName::Steering => Some(ParsedOutput::Empty),
    }
}

/// Extract a [`ParsedOutput::PrDraft`] from a `result` envelope.
///
/// Three paths, tried in order:
///
/// 1. **Top-level `structured_output` (issue #272, preferred).** When the
///    Design / Impl spawn passed `--json-schema` (see
///    [`SkillName::structured_output_schema`]), the Claude CLI puts the
///    schema-conformant `{"pr_title", "pr_body"}` object in the envelope's
///    **`structured_output`** field and leaves **`result` empty** (the
///    layout `cupola-old`'s `application/io.rs::parse_pr_creation_output`
///    read, and the one `cupola-old`'s `research.md` documents). #268
///    added `--json-schema` but the parser still read `result`, so every
///    Design / Impl run failed to parse — this arm is the fix.
/// 2. **Structured-in-`result` (legacy / fake-driven).** Some outputs put
///    the `{pr_title, pr_body}` JSON *into* the `result` string instead.
///    [`parse_pr_draft_object`] reads `pr_title` verbatim — no
///    heading-scraping. `pr_body` falls back to `pr_title` when the agent
///    emitted an empty body.
/// 3. **Heuristic fallback.** When `result` is plain markdown (older
///    agents, schema not honoured), the first-heading heuristic below
///    runs.
///
/// Heuristic contract:
///
/// - `pr_title` = first non-empty, non-horizontal-rule line of the
///   trimmed `result` text, with leading `#` characters (any heading
///   level) stripped and surrounding whitespace removed. Markdown
///   horizontal rules (`---`, `***`, `___` on their own line) are
///   skipped because Claude Code agents routinely emit one as a
///   "thinking ↔ output" separator before the real title — issue #250
///   observed 100% recurrence on PR #249, #251 before this guard.
/// - `pr_body` = the trimmed `result` text in full. Keeping the title
///   line and any leading horizontal rule in the body matches the
///   conventional `gh pr create --body` shape so downstream PR-creation
///   does not have to re-stitch a summary; it also preserves the
///   agent's verbatim output when the title was synthesised from a
///   heading further down.
///
/// Returns `None` when neither `structured_output` nor `result` yields a
/// usable draft (no `structured_output`, `result` absent / not a string /
/// trims to empty / carries nothing but separators). The caller treats
/// that as a parse failure so Resolve can mark the run `Failed` rather
/// than silently materialising an empty PR draft.
fn parse_pr_draft(result_event: &Value) -> Option<ParsedOutput> {
    // Path 1 (issue #272): the `--json-schema` framing puts the object in
    // the top-level `structured_output` field and empties `result`. Prefer
    // it verbatim — this is the production layout for Design / Impl spawns.
    if let Some(draft) = result_event
        .get("structured_output")
        .and_then(Value::as_object)
        .and_then(parse_pr_draft_object)
    {
        return Some(draft);
    }

    let raw = result_event.get("result").and_then(Value::as_str)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Path 2: some outputs carry the `{pr_title, pr_body}` JSON inside the
    // `result` string instead. Use it verbatim when present; otherwise
    // fall through to the heading heuristic.
    if let Some(draft) = serde_json::from_str::<Value>(trimmed)
        .ok()
        .as_ref()
        .and_then(Value::as_object)
        .and_then(parse_pr_draft_object)
    {
        return Some(draft);
    }
    // Path 3: skip blanks and horizontal-rule lines so a leading `---`
    // (which is what Claude Code agents emit between their internal
    // monologue and the rendered output) does not become the PR title.
    // The body still carries the original separators verbatim — only the
    // title extraction looks past them.
    let title_line = trimmed
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !is_markdown_horizontal_rule(line))?;
    let title = strip_markdown_heading(title_line).trim().to_string();
    if title.is_empty() {
        return None;
    }
    Some(ParsedOutput::PrDraft {
        pr_title: title,
        pr_body: trimmed.to_string(),
    })
}

/// Build a [`ParsedOutput::PrDraft`] from an already-parsed JSON object
/// carrying the schema-conformant `{pr_title, pr_body}` shape (issue #264
/// / #272). Used for both the top-level `structured_output` object and a
/// `{...}` payload embedded in the `result` string.
///
/// Returns `Some(PrDraft)` only when the object has a non-empty string
/// `pr_title`. `pr_body` is taken from the `pr_body` string when non-empty
/// and falls back to `pr_title` otherwise — once we know this is a
/// structured payload, scraping a "body" out of the raw JSON would be
/// nonsense.
///
/// Returns `None` (so [`parse_pr_draft`] falls back to the next path) when
/// the object lacks a usable `pr_title`.
fn parse_pr_draft_object(obj: &serde_json::Map<String, Value>) -> Option<ParsedOutput> {
    let pr_title = obj
        .get("pr_title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let pr_body = obj
        .get("pr_body")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(pr_title);
    Some(ParsedOutput::PrDraft {
        pr_title: pr_title.to_string(),
        pr_body: pr_body.to_string(),
    })
}

/// Detect a markdown ATX-style horizontal rule on a single line.
///
/// CommonMark calls a thematic break "a sequence of three or more
/// matching `-`, `_`, or `*` characters, each followed optionally by
/// any number of spaces or tabs, forms a thematic break". We only
/// look at the canonical no-internal-whitespace case (`---`, `***`,
/// `___`) because that is what Claude Code emits — the goal here is
/// to filter the specific agent-output pattern from issue #250, not
/// to implement the full CommonMark spec.
///
/// The input is expected to already be trimmed; callers in this file
/// pass `str::trim` output.
fn is_markdown_horizontal_rule(line: &str) -> bool {
    if line.len() < 3 {
        return false;
    }
    let first = match line.chars().next() {
        Some(c @ ('-' | '_' | '*')) => c,
        _ => return false,
    };
    line.chars().all(|c| c == first)
}

/// Extract a [`ParsedOutput::ThreadReplies`] from a fix-skill `result`
/// envelope (issue #244).
///
/// Scans the `result` text for fenced ```json``` code blocks. The first
/// block whose JSON parses as `{"threads": [...]}` wins. Each entry in
/// the `threads` array becomes one [`ThreadReply`]; entries missing
/// `thread_id` / `response` / `resolved` (or carrying an empty
/// `thread_id` / `response`) are dropped with a WARN log rather than
/// failing the whole parse, so a partially-malformed agent output still
/// produces some forward progress and the well-formed entries still
/// resolve.
///
/// Returns:
///
/// - `None` when the `result` field is absent, not a string, or trims
///   to empty — same parse-failure contract as [`parse_pr_draft`] so
///   Resolve's parse-failure branch fires.
/// - `Some(ParsedOutput::ThreadReplies(vec))` with the parsed entries
///   when a valid ```json``` block is found. The documented
///   CI / conflict-only shape (`fix.md`: *"emit `{"threads": []}`"*)
///   lands here as `vec![]` and `decide_*_fixing_succeeded` Row 8
///   advances cleanly with no `ReplyAndResolveThread` actions emitted.
/// - `Some(ParsedOutput::ThreadReplies(Vec::new()))` as a permissive
///   fallback when the result text is non-empty but carries no fenced
///   JSON block matching the `{"threads": [...]}` shape. This case is
///   **off-contract** (the `fix.md` prompt requires the fence even for
///   the empty-threads case); we accept it with a WARN log rather than
///   surfacing as a parse failure so a single mis-formatted agent run
///   does not pin the issue in a `*Fixing → *ReviewWaiting → *Fixing`
///   loop. Use the WARN log volume as the operator signal that the
///   prompt needs another pass.
fn parse_thread_replies(result_event: &Value) -> Option<ParsedOutput> {
    let raw = result_event.get("result").and_then(Value::as_str)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    for block in iter_fenced_json_blocks(trimmed) {
        if let Some(replies) = try_extract_thread_replies(&block) {
            return Some(ParsedOutput::ThreadReplies(replies));
        }
    }
    tracing::warn!(
        "fix-skill result text contained no parseable `{{\"threads\": [...]}}` JSON block; \
         treating as empty thread-replies (CI/conflict-only fix or malformed agent output)",
    );
    Some(ParsedOutput::ThreadReplies(Vec::new()))
}

/// Iterate over the bodies of fenced ```json``` code blocks within
/// `text`. Each opener is a line whose trimmed form starts with three
/// backticks followed by the `json` info string; the matching closer is
/// the next line whose trimmed form starts with three backticks. The
/// returned strings carry the in-block content joined by `\n`, ready
/// for [`serde_json::from_str`].
///
/// Implements just enough of CommonMark fenced-code-block syntax to
/// match what the `fix.md` prompt asks the agent to emit (a literal
/// ```json fence on its own line, then JSON, then ``` on its own
/// line). Nesting, tilde fences, and indented fences are out of scope.
fn iter_fenced_json_blocks(text: &str) -> Vec<String> {
    let mut blocks: Vec<String> = Vec::new();
    let mut current: Option<Vec<&str>> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        match &mut current {
            None => {
                if let Some(after_fence) = trimmed.strip_prefix("```")
                    && after_fence.trim().eq_ignore_ascii_case("json")
                {
                    current = Some(Vec::new());
                }
            }
            Some(collected) => {
                if trimmed.starts_with("```") {
                    blocks.push(collected.join("\n"));
                    current = None;
                } else {
                    collected.push(line);
                }
            }
        }
    }
    blocks
}

/// Try to parse one JSON block body as `{"threads": [<entries>]}`.
///
/// Returns `Some(vec)` when the block parses as a JSON object whose
/// `threads` field is an array — even when the array is empty. Per-entry
/// validation is lenient: entries missing any of `thread_id` /
/// `response` / `resolved` (or carrying the wrong JSON type, an empty
/// `thread_id`, or a `response` that trims to empty) are dropped with
/// a WARN log, but the surrounding well-formed entries still make it
/// into the returned vec.
///
/// The `response` text is preserved verbatim (only checked for
/// non-emptiness after trimming) because it is forwarded to
/// `Tracker::reply_and_resolve_thread` as the GitHub reply body — the
/// agent's chosen whitespace and indentation are operator-meaningful
/// and the GitHub API accepts them.
///
/// Returns `None` when the block does not parse as JSON, the top-level
/// is not an object, or the `threads` field is missing / not an array
/// — the caller then tries the next fenced block, or falls through to
/// the warn-and-empty path.
fn try_extract_thread_replies(block: &str) -> Option<Vec<ThreadReply>> {
    let value: Value = serde_json::from_str(block).ok()?;
    let threads = value.get("threads")?.as_array()?;
    let mut out: Vec<ThreadReply> = Vec::with_capacity(threads.len());
    let mut malformed: usize = 0;
    for entry in threads {
        let Some(thread_id) = entry.get("thread_id").and_then(Value::as_str) else {
            malformed += 1;
            continue;
        };
        if thread_id.is_empty() {
            malformed += 1;
            continue;
        }
        let Some(response) = entry.get("response").and_then(Value::as_str) else {
            malformed += 1;
            continue;
        };
        // Empty-or-whitespace-only responses are dropped because the
        // downstream `Tracker::reply_and_resolve_thread` posts the body
        // to GitHub verbatim — an empty comment is either rejected by
        // the GitHub API or produces a useless reply that the reviewer
        // still has to respond to, re-arming the loop this issue fixes.
        if response.trim().is_empty() {
            malformed += 1;
            continue;
        }
        let Some(resolved) = entry.get("resolved").and_then(Value::as_bool) else {
            malformed += 1;
            continue;
        };
        out.push(ThreadReply {
            thread_id: thread_id.to_string(),
            body: response.to_string(),
            resolved,
        });
    }
    if malformed > 0 {
        tracing::warn!(
            malformed_entries = malformed,
            valid_entries = out.len(),
            "fix-skill thread-reply entries dropped — missing/empty thread_id/response or missing resolved",
        );
    }
    Some(out)
}

/// Strip a leading markdown ATX-style heading marker from a single
/// line. Any run of `#` characters at the start (after any leading
/// indentation) is removed, then all subsequent leading whitespace is
/// trimmed — so `"# title"`, `"## Feature: foo"`, `"###  spaced"`, and
/// `"#title"` (no separating space) all collapse to the bare heading
/// text. Lines without a leading `#` pass through unchanged except for
/// left-trimming any indentation. The trim is left-only because
/// trailing `#` characters in ATX-style headings are a rarely-used
/// syntax and we preserve them verbatim if the agent emitted them
/// deliberately.
fn strip_markdown_heading(line: &str) -> &str {
    let start = line.trim_start();
    match start.strip_prefix('#') {
        Some(rest) => rest.trim_start_matches('#').trim_start(),
        None => start,
    }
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
        let mut parsed_output: Option<ParsedOutput> = None;

        if !tail_snapshot.is_empty()
            && let Some(result_event) = parse_result_event(&tail_snapshot)
        {
            final_session_id = extract_session_id(&result_event);
            rate_limit = detect_rate_limit(&result_event);
            // Per-skill structured-output parsing (issue #213). Skipped
            // when this handle has no skill (the test-only
            // `from_spawned` path) and when the envelope carried a
            // rate-limit signal: Resolve drops `parsed_output` on the
            // rate-limit branch anyway, and feeding a 429 error message
            // through `parse_pr_draft` would synthesise a meaningless
            // PR title like `"API Error: ..."`. The non-zero-exit
            // branch in Resolve discards `parsed_output` for the same
            // reason, so we leave that filtering to the application
            // layer rather than peeking at `exit_status` here.
            if rate_limit.is_none()
                && let Some(skill) = self.skill
            {
                parsed_output = parse_skill_output(skill, &result_event);
            }
        }

        Ok(AgentExit {
            exit_status: translate_exit_status(status),
            final_session_id,
            rate_limit,
            parsed_output,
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

    fn result_event_with_text(text: &str) -> Value {
        serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "session_id": "session-parser-test",
            "result": text,
        })
    }

    /// Build the envelope the Claude CLI actually emits for a `--json-schema`
    /// run (issue #272): the schema-conformant object rides in the top-level
    /// `structured_output` field and `result` is an **empty string**.
    fn result_event_with_structured_output(structured: Value) -> Value {
        serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "session_id": "session-parser-test",
            "result": "",
            "structured_output": structured,
        })
    }

    #[test]
    fn strip_markdown_heading_strips_one_or_more_hashes_and_space() {
        assert_eq!(strip_markdown_heading("# title"), "title");
        assert_eq!(strip_markdown_heading("## Feature: foo"), "Feature: foo");
        assert_eq!(strip_markdown_heading("###  spaced"), "spaced");
        assert_eq!(strip_markdown_heading("plain title"), "plain title");
        assert_eq!(strip_markdown_heading("   ## indented"), "indented");
        // `#title` with no separator is still treated as a heading —
        // the docs note this is intentional so the parser stays
        // forgiving of agents that omit the canonical separating space.
        assert_eq!(strip_markdown_heading("#title"), "title");
    }

    /// Design skill: the agent's `result` text becomes a `PrDraft` whose
    /// title is the first non-empty line (with leading `#` heading
    /// markers stripped) and whose body is the full trimmed text — the
    /// title stays embedded in the body so downstream PR-creation does
    /// not have to re-stitch a summary.
    #[test]
    fn parse_skill_output_design_extracts_pr_draft_from_result_text() {
        let event = result_event_with_text(
            "# Feature: add foo bar\n\nThis implements requirements 1.1 and 1.2.\n\nCloses #42.",
        );
        let parsed =
            parse_skill_output(SkillName::Design, &event).expect("design must yield PrDraft");
        match parsed {
            ParsedOutput::PrDraft { pr_title, pr_body } => {
                assert_eq!(pr_title, "Feature: add foo bar");
                assert!(
                    pr_body.contains("# Feature: add foo bar"),
                    "body must keep the heading marker so the original summary survives verbatim, got {pr_body:?}",
                );
                assert!(
                    pr_body.contains("This implements requirements 1.1 and 1.2."),
                    "body must include the agent's full summary, got {pr_body:?}",
                );
                assert!(
                    pr_body.contains("Closes #42."),
                    "body must include the trailer the agent emitted, got {pr_body:?}",
                );
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// Issue #264: with `--json-schema` the agent's `result` is a JSON
    /// object string `{pr_title, pr_body}`. The title is read verbatim —
    /// not scraped from the body's first heading — so a body that opens
    /// with a `## Summary` heading no longer leaks into the PR title.
    #[test]
    fn parse_skill_output_design_reads_structured_pr_title_verbatim() {
        let result = serde_json::json!({
            "pr_title": "feat: add foo bar (#42)",
            "pr_body": "## Summary\n\nImplements requirements 1.1 and 1.2.\n\nCloses #42.",
        })
        .to_string();
        let event = result_event_with_text(&result);
        let parsed =
            parse_skill_output(SkillName::Design, &event).expect("structured result must parse");
        match parsed {
            ParsedOutput::PrDraft { pr_title, pr_body } => {
                assert_eq!(pr_title, "feat: add foo bar (#42)");
                assert!(
                    pr_body.starts_with("## Summary"),
                    "body must be the verbatim pr_body field, got {pr_body:?}",
                );
                assert!(
                    pr_body.contains("Closes #42."),
                    "body must include the agent trailer, got {pr_body:?}",
                );
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// Issue #272 regression guard: the **production** `--json-schema`
    /// layout puts the `{pr_title, pr_body}` object in the top-level
    /// `structured_output` field and leaves `result` an empty string. The
    /// parser must read `structured_output` — reading `result` (as the
    /// pre-#272 code did) yields `""` → parse failure → the run is wrongly
    /// marked `Failed` even though the agent succeeded (run id=12).
    #[test]
    fn parse_skill_output_reads_top_level_structured_output_with_empty_result() {
        let event = result_event_with_structured_output(serde_json::json!({
            "pr_title": "feat: add --keep-repo and --reuse-repo flags",
            "pr_body": "## Summary\n\n- adds flags\n\nCloses #262.",
        }));
        for skill in [SkillName::Design, SkillName::Impl] {
            let parsed = parse_skill_output(skill, &event)
                .expect("top-level structured_output must parse despite empty result");
            match parsed {
                ParsedOutput::PrDraft { pr_title, pr_body } => {
                    assert_eq!(pr_title, "feat: add --keep-repo and --reuse-repo flags");
                    assert!(
                        pr_body.starts_with("## Summary"),
                        "body must be the verbatim structured pr_body, got {pr_body:?}",
                    );
                    assert!(pr_body.contains("Closes #262."));
                }
                other => panic!("expected ParsedOutput::PrDraft for {skill}, got {other:?}"),
            }
        }
    }

    /// `structured_output` with an empty `pr_body` reuses the title as the
    /// body (same fallback as the in-`result` structured path), rather than
    /// surfacing an empty body.
    #[test]
    fn parse_pr_draft_top_level_structured_empty_body_falls_back_to_title() {
        let event = result_event_with_structured_output(serde_json::json!({
            "pr_title": "fix: bug",
            "pr_body": "",
        }));
        let parsed = parse_skill_output(SkillName::Impl, &event).expect("structured must parse");
        match parsed {
            ParsedOutput::PrDraft { pr_title, pr_body } => {
                assert_eq!(pr_title, "fix: bug");
                assert_eq!(pr_body, "fix: bug");
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// A `structured_output` object lacking a usable `pr_title` is not a
    /// valid draft, so the parser falls through to the `result` paths. Here
    /// `result` carries plain markdown, so the heuristic produces the draft
    /// — proving the fall-through from a malformed `structured_output`.
    #[test]
    fn parse_pr_draft_malformed_structured_output_falls_back_to_result() {
        let mut event = result_event_with_text("# Heading From Result\n\nbody");
        event["structured_output"] = serde_json::json!({ "pr_body": "no title here" });
        let parsed =
            parse_skill_output(SkillName::Design, &event).expect("must fall back to result");
        match parsed {
            ParsedOutput::PrDraft { pr_title, .. } => {
                assert_eq!(pr_title, "Heading From Result");
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// Structured path with an empty `pr_body`: the title is reused as
    /// the body rather than falling through to the heading heuristic
    /// (which would otherwise scrape garbage out of the raw JSON text).
    #[test]
    fn parse_pr_draft_structured_empty_body_falls_back_to_title() {
        let event = result_event_with_text(r#"{"pr_title":"fix: bug","pr_body":""}"#);
        let parsed = parse_skill_output(SkillName::Impl, &event).expect("structured must parse");
        match parsed {
            ParsedOutput::PrDraft { pr_title, pr_body } => {
                assert_eq!(pr_title, "fix: bug");
                assert_eq!(pr_body, "fix: bug");
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// Plain markdown (not a structured `{pr_title, pr_body}` object)
    /// falls through to the heading heuristic: the first non-empty,
    /// non-horizontal-rule line becomes the title with its leading `#`
    /// markers stripped. This is the pre-#264 agent output shape.
    #[test]
    fn parse_pr_draft_plain_markdown_falls_back_to_heuristic() {
        let event = result_event_with_text("# Real Heading\n\nbody text");
        let parsed = parse_skill_output(SkillName::Design, &event).expect("heuristic must parse");
        match parsed {
            ParsedOutput::PrDraft { pr_title, .. } => {
                assert_eq!(pr_title, "Real Heading");
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// A JSON object that parses but lacks a usable `pr_title` is not
    /// structured PR output — `parse_pr_draft_object` returns `None`
    /// and the heuristic runs on the raw JSON text, treating its single
    /// line as both title and body. This guards the fall-through branch
    /// for malformed structured output (vs. the plain-markdown case
    /// above).
    #[test]
    fn parse_pr_draft_json_without_pr_title_falls_back_to_heuristic() {
        let raw = r#"{"pr_body":"only a body, no title"}"#;
        let event = result_event_with_text(raw);
        let parsed = parse_skill_output(SkillName::Design, &event).expect("heuristic must parse");
        match parsed {
            ParsedOutput::PrDraft { pr_title, pr_body } => {
                assert_eq!(pr_title, raw);
                assert_eq!(pr_body, raw);
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// Single-line `result` text still yields a `PrDraft`: the title and
    /// body collapse to the same string. This is the shape the
    /// `fake_claude_success.sh` E2E shim emits, so the matching
    /// scenarios can drive Design → DesignReviewWaiting end-to-end once
    /// this parser is in place.
    #[test]
    fn parse_skill_output_design_handles_single_line_summary() {
        let event = result_event_with_text("fake_claude_success: synthesised stub output");
        let parsed =
            parse_skill_output(SkillName::Design, &event).expect("single-line text must parse");
        match parsed {
            ParsedOutput::PrDraft { pr_title, pr_body } => {
                assert_eq!(pr_title, "fake_claude_success: synthesised stub output");
                assert_eq!(pr_body, "fake_claude_success: synthesised stub output");
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// `Impl` shares the Design parser: PR-producing skills (Design /
    /// Impl) map onto `PrDraft`. Issue #244 split `DesignFix` and
    /// `ImplFix` onto a separate `parse_thread_replies` arm — those
    /// have their own test below.
    #[test]
    fn parse_skill_output_impl_yields_pr_draft_like_design() {
        let event = result_event_with_text("# Impl: T6.6\n\nclosed #38");
        let parsed = parse_skill_output(SkillName::Impl, &event).expect("impl must yield PrDraft");
        match parsed {
            ParsedOutput::PrDraft { pr_title, pr_body } => {
                assert_eq!(pr_title, "Impl: T6.6");
                assert!(
                    pr_body.contains("closed #38"),
                    "body must include the agent trailer, got {pr_body:?}",
                );
            }
            other => panic!("expected PrDraft for Impl, got {other:?}"),
        }
    }

    /// Issue #244: `DesignFix` / `ImplFix` extract the
    /// `{"threads": [...]}` JSON block from the `result` text so the
    /// `decide_*_fixing_succeeded` row table can emit
    /// `ReplyAndResolveThread` post-processing. Before this fix the
    /// parser folded both skills onto `PrDraft`, leaving
    /// `ParsedOutput::ThreadReplies` with zero production constructors
    /// and the trust snapshot loop unbounded.
    #[test]
    fn parse_skill_output_design_fix_and_impl_fix_yield_thread_replies() {
        let event = result_event_with_text(
            "Addressed the trusted review comment.\n\
             \n\
             ```json\n\
             {\"threads\": [{\"thread_id\": \"PRRT_abc\", \"response\": \"Updated wording.\", \"resolved\": true}]}\n\
             ```\n\
             \n\
             Commit pushed locally.",
        );
        for skill in [SkillName::DesignFix, SkillName::ImplFix] {
            let parsed = parse_skill_output(skill, &event)
                .expect("fix skill must yield ThreadReplies when result carries a json fence");
            match parsed {
                ParsedOutput::ThreadReplies(replies) => {
                    assert_eq!(replies.len(), 1, "for {skill:?}");
                    let reply = &replies[0];
                    assert_eq!(reply.thread_id, "PRRT_abc", "for {skill:?}");
                    assert_eq!(reply.body, "Updated wording.", "for {skill:?}");
                    assert!(reply.resolved, "for {skill:?}");
                }
                other => panic!("expected ThreadReplies for {skill:?}, got {other:?}"),
            }
        }
    }

    /// Boundary (issue #244 §4.2 row 2): a fix run with a non-empty
    /// result text but no `{"threads": [...]}` JSON block is the
    /// documented CI / conflict-only fix shape. Parser must yield
    /// `Some(ThreadReplies(vec![]))` so `decide_*_fixing_succeeded`
    /// Row 8 advances cleanly to `*ReviewWaiting` rather than treating
    /// it as a parse failure that re-spawns the fix.
    #[test]
    fn parse_thread_replies_returns_empty_when_no_json_block_present() {
        let event = result_event_with_text(
            "Fixed the cargo clippy warning in spawn_pool.rs. No review threads addressed.",
        );
        let parsed = parse_skill_output(SkillName::DesignFix, &event)
            .expect("non-empty result without json block must still parse");
        match parsed {
            ParsedOutput::ThreadReplies(replies) => {
                assert!(
                    replies.is_empty(),
                    "expected empty replies, got {replies:?}"
                );
            }
            other => panic!("expected ThreadReplies, got {other:?}"),
        }
    }

    /// Boundary (issue #244 §4.2 row 2 explicit form): the documented
    /// "no threads to address" output from `fix.md`
    /// (`{"threads": []}`) parses as the same
    /// `Some(ThreadReplies(vec![]))` shape as the no-block case.
    #[test]
    fn parse_thread_replies_handles_explicit_empty_threads_array() {
        let event = result_event_with_text(
            "Resolved the merge conflict.\n\n```json\n{\"threads\": []}\n```",
        );
        let parsed = parse_skill_output(SkillName::ImplFix, &event)
            .expect("explicit {threads:[]} must parse as empty ThreadReplies");
        match parsed {
            ParsedOutput::ThreadReplies(replies) => {
                assert!(
                    replies.is_empty(),
                    "expected empty replies, got {replies:?}"
                );
            }
            other => panic!("expected ThreadReplies, got {other:?}"),
        }
    }

    /// Boundary (issue #244 §4.2 row 3): whitespace-only result text
    /// must surface as parse failure (`None`) so Resolve marks the run
    /// `Failed` rather than persisting an empty `ThreadReplies(vec![])`
    /// that would falsely advance the row to `*ReviewWaiting`.
    #[test]
    fn parse_thread_replies_returns_none_for_empty_result_text() {
        let event = result_event_with_text("   \n\t  \n");
        assert!(
            parse_skill_output(SkillName::DesignFix, &event).is_none(),
            "whitespace-only result text must surface as parse failure for fix skills",
        );
        assert!(
            parse_skill_output(SkillName::ImplFix, &event).is_none(),
            "whitespace-only result text must surface as parse failure for fix skills",
        );
    }

    /// Boundary (issue #244 §4.2 row 4): when the result text carries
    /// multiple fenced ```json``` blocks, the first block whose JSON
    /// matches the `{"threads": [...]}` shape wins. Subsequent blocks
    /// (including ones with reply data) are ignored so the parser
    /// behavior is deterministic on the order the agent emitted.
    #[test]
    fn parse_thread_replies_first_matching_block_wins() {
        let event = result_event_with_text(
            "Block one:\n\
             \n\
             ```json\n\
             {\"threads\": [{\"thread_id\": \"PRRT_first\", \"response\": \"first wins\", \"resolved\": true}]}\n\
             ```\n\
             \n\
             Block two (ignored):\n\
             \n\
             ```json\n\
             {\"threads\": [{\"thread_id\": \"PRRT_second\", \"response\": \"should not appear\", \"resolved\": false}]}\n\
             ```",
        );
        let parsed = parse_skill_output(SkillName::DesignFix, &event)
            .expect("first matching block must produce ThreadReplies");
        match parsed {
            ParsedOutput::ThreadReplies(replies) => {
                assert_eq!(replies.len(), 1, "only the first block's threads survive");
                assert_eq!(replies[0].thread_id, "PRRT_first");
                assert_eq!(replies[0].body, "first wins");
                assert!(replies[0].resolved);
            }
            other => panic!("expected ThreadReplies, got {other:?}"),
        }
    }

    /// Boundary (issue #244 §4.2 row 5): a JSON block that parses but
    /// has entries missing required keys must fall back to
    /// `Some(ThreadReplies(vec![]))` so the fix does not loop on a
    /// malformed agent output — the well-formed entries (if any) are
    /// kept; the malformed ones are dropped with a WARN log.
    #[test]
    fn parse_thread_replies_drops_malformed_entries_keeps_valid_ones() {
        let event = result_event_with_text(
            "```json\n\
             {\"threads\": [\
                {\"thread_id\": \"PRRT_good\", \"response\": \"valid entry\", \"resolved\": true}, \
                {\"thread_id\": \"PRRT_missing_response\", \"resolved\": false}, \
                {\"response\": \"missing thread_id\", \"resolved\": true}, \
                {\"thread_id\": \"PRRT_missing_resolved\", \"response\": \"hi\"}\
             ]}\n\
             ```",
        );
        let parsed = parse_skill_output(SkillName::ImplFix, &event)
            .expect("partially-malformed block must still produce ThreadReplies");
        match parsed {
            ParsedOutput::ThreadReplies(replies) => {
                assert_eq!(replies.len(), 1, "only the well-formed entry survives");
                assert_eq!(replies[0].thread_id, "PRRT_good");
                assert_eq!(replies[0].body, "valid entry");
                assert!(replies[0].resolved);
            }
            other => panic!("expected ThreadReplies, got {other:?}"),
        }
    }

    /// Regression for the PR #246 review comment: a `response` value
    /// that is empty or trims to whitespace-only must be dropped (with
    /// a WARN log) rather than forwarded to
    /// `Tracker::reply_and_resolve_thread`. The GitHub API rejects
    /// empty bodies, and even where it doesn't, an empty reply produces
    /// a useless comment that the reviewer still has to respond to —
    /// re-arming the loop this issue fixes.
    #[test]
    fn parse_thread_replies_drops_entries_with_empty_or_whitespace_response() {
        let event = result_event_with_text(
            "```json\n\
             {\"threads\": [\
                {\"thread_id\": \"PRRT_empty\", \"response\": \"\", \"resolved\": true}, \
                {\"thread_id\": \"PRRT_blank\", \"response\": \"   \\n\\t \", \"resolved\": false}, \
                {\"thread_id\": \"PRRT_real\", \"response\": \"actual reply\", \"resolved\": true}\
             ]}\n\
             ```",
        );
        let parsed = parse_skill_output(SkillName::DesignFix, &event)
            .expect("block with mixed empty/non-empty responses must still produce ThreadReplies");
        match parsed {
            ParsedOutput::ThreadReplies(replies) => {
                assert_eq!(
                    replies.len(),
                    1,
                    "only the entry with a non-empty trimmed response survives, got {replies:?}",
                );
                assert_eq!(replies[0].thread_id, "PRRT_real");
                assert_eq!(replies[0].body, "actual reply");
                assert!(replies[0].resolved);
            }
            other => panic!("expected ThreadReplies, got {other:?}"),
        }
    }

    /// Boundary: a JSON block with no `threads` field at all must fall
    /// through to the next block (or, if none, the warn-and-empty
    /// path). This protects against the agent emitting an unrelated
    /// JSON block (e.g. a fenced sample of `review_threads.json` input)
    /// being mistaken for the output schema.
    #[test]
    fn parse_thread_replies_falls_through_blocks_without_threads_key() {
        let event = result_event_with_text(
            "First block has no `threads` key:\n\
             \n\
             ```json\n\
             {\"comments\": [{\"author\": \"copilot-bot\"}]}\n\
             ```\n\
             \n\
             Second block is the real output:\n\
             \n\
             ```json\n\
             {\"threads\": [{\"thread_id\": \"PRRT_real\", \"response\": \"final\", \"resolved\": true}]}\n\
             ```",
        );
        let parsed = parse_skill_output(SkillName::DesignFix, &event)
            .expect("must skip non-threads block and pick the real one");
        match parsed {
            ParsedOutput::ThreadReplies(replies) => {
                assert_eq!(replies.len(), 1);
                assert_eq!(replies[0].thread_id, "PRRT_real");
            }
            other => panic!("expected ThreadReplies, got {other:?}"),
        }
    }

    /// Steering carries no PR / thread-reply surface area yet, so the
    /// parser returns `ParsedOutput::Empty`. Resolve persists `Empty` on
    /// the success path without triggering the parse-failure branch, so
    /// a successful steering run becomes a `Succeeded` row with a
    /// `null`-equivalent typed payload.
    #[test]
    fn parse_skill_output_steering_returns_empty() {
        let event = result_event_with_text("# Steering refresh\n\nUpdated product.md.");
        let parsed = parse_skill_output(SkillName::Steering, &event)
            .expect("steering must always yield Empty");
        assert_eq!(parsed, ParsedOutput::Empty);
    }

    /// Empty / whitespace-only `result` text fails parsing for the
    /// PR-producing skills. Resolve's parse-failure branch then fires,
    /// rather than the adapter materialising a meaningless empty PR
    /// draft that the post-processing PR-creation step could not act on.
    #[test]
    fn parse_skill_output_returns_none_for_empty_result_text() {
        let event = result_event_with_text("   \n\t  \n");
        assert!(
            parse_skill_output(SkillName::Design, &event).is_none(),
            "whitespace-only result text must surface as parse failure",
        );
    }

    /// Result envelope without a `result` field at all also surfaces as
    /// parse failure for PR-producing skills. The Steering branch is
    /// total and still returns `Empty` because it does not depend on
    /// the result text.
    #[test]
    fn parse_skill_output_returns_none_when_result_field_absent() {
        let event = serde_json::json!({
            "type": "result",
            "subtype": "success",
            "session_id": "no-result-field",
        });
        assert!(parse_skill_output(SkillName::Design, &event).is_none());
        assert!(parse_skill_output(SkillName::ImplFix, &event).is_none());
        assert_eq!(
            parse_skill_output(SkillName::Steering, &event),
            Some(ParsedOutput::Empty),
        );
    }

    /// Heading-only `result` (no body lines) still produces a usable
    /// `PrDraft` whose title and body are the same single non-empty
    /// line after the heading marker is stripped.
    #[test]
    fn parse_skill_output_handles_heading_only_result() {
        let event = result_event_with_text("# Just the title");
        let parsed = parse_skill_output(SkillName::Impl, &event).expect("heading-only must parse");
        match parsed {
            ParsedOutput::PrDraft { pr_title, pr_body } => {
                assert_eq!(pr_title, "Just the title");
                assert_eq!(pr_body, "# Just the title");
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// Leading blank lines must not produce an empty title: the parser
    /// trims the result text first, then takes the first non-empty
    /// line.
    #[test]
    fn parse_skill_output_skips_leading_blank_lines_for_title() {
        let event = result_event_with_text("\n\n  \n# Real title\n\nbody text");
        let parsed = parse_skill_output(SkillName::Design, &event)
            .expect("leading blanks must not block parsing");
        match parsed {
            ParsedOutput::PrDraft { pr_title, .. } => {
                assert_eq!(pr_title, "Real title");
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// Regression for issue #250: Claude Code agents routinely emit a
    /// markdown horizontal rule (`---`) before the rendered output as
    /// a separator between the model's internal monologue and the
    /// final summary. The earlier parser took that line as-is, so
    /// PR #249 and #251 both ended up with literal `"---"` as their
    /// title. The parser must skip the leading separator and pick the
    /// next meaningful line.
    #[test]
    fn parse_pr_draft_skips_leading_horizontal_rule_dashes() {
        let event = result_event_with_text("---\n\n# Real title\n\nbody text");
        let parsed = parse_skill_output(SkillName::Design, &event)
            .expect("leading `---` separator must not block title parsing");
        match parsed {
            ParsedOutput::PrDraft { pr_title, pr_body } => {
                assert_eq!(pr_title, "Real title");
                assert!(
                    pr_body.starts_with("---"),
                    "body must preserve the original separator verbatim, got {pr_body:?}",
                );
                assert!(
                    pr_body.contains("# Real title"),
                    "body must still include the heading, got {pr_body:?}",
                );
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// Companion to the `---` case: `***` thematic breaks are equally
    /// common in CommonMark output and must be filtered the same way.
    #[test]
    fn parse_pr_draft_skips_leading_horizontal_rule_asterisks() {
        let event = result_event_with_text("***\n\n# Real title\n\nbody text");
        let parsed = parse_skill_output(SkillName::Design, &event)
            .expect("leading `***` separator must not block title parsing");
        match parsed {
            ParsedOutput::PrDraft { pr_title, .. } => {
                assert_eq!(pr_title, "Real title");
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// Companion to the `---` case: `___` thematic breaks are equally
    /// valid CommonMark and must be filtered the same way.
    #[test]
    fn parse_pr_draft_skips_leading_horizontal_rule_underscores() {
        let event = result_event_with_text("___\n\n# Real title\n\nbody text");
        let parsed = parse_skill_output(SkillName::Design, &event)
            .expect("leading `___` separator must not block title parsing");
        match parsed {
            ParsedOutput::PrDraft { pr_title, .. } => {
                assert_eq!(pr_title, "Real title");
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// Multiple stacked separators (e.g. `---` then `***` then a
    /// heading) must all be skipped, not just the first one. The
    /// `.find(...)` predicate handles this naturally; this test pins
    /// the behaviour against a future refactor that special-cases
    /// "skip one separator".
    #[test]
    fn parse_pr_draft_skips_multiple_leading_separators() {
        let event = result_event_with_text("---\n\n***\n\n___\n\n# Title\n\nbody");
        let parsed = parse_skill_output(SkillName::Design, &event)
            .expect("stacked separators must all be skipped");
        match parsed {
            ParsedOutput::PrDraft { pr_title, .. } => {
                assert_eq!(pr_title, "Title");
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// When the separator is followed by a plain text line (no heading
    /// marker), that line becomes the title — the parser does not
    /// require a `#` to recognise something as a title-candidate, it
    /// just requires it to not be blank and not a separator.
    #[test]
    fn parse_pr_draft_uses_plain_text_after_separator_as_title() {
        let event = result_event_with_text("---\n\nfeat: add foo\n\nmore body");
        let parsed = parse_skill_output(SkillName::Design, &event)
            .expect("plain text after separator must be eligible as title");
        match parsed {
            ParsedOutput::PrDraft { pr_title, .. } => {
                assert_eq!(pr_title, "feat: add foo");
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// When the trimmed result is nothing but separators and blanks,
    /// the parser must surface that as a parse failure (`None`) so
    /// Resolve's parse-failure branch fires rather than synthesising
    /// a meaningless PR with no title at all.
    #[test]
    fn parse_pr_draft_returns_none_when_only_separators() {
        let event = result_event_with_text("---\n\n***\n\n___\n\n");
        assert!(
            parse_skill_output(SkillName::Design, &event).is_none(),
            "separators-only result must surface as parse failure",
        );
    }

    /// Regression: a horizontal rule that appears *inside* the body
    /// (after a real heading) must be left untouched. The parser
    /// only filters separators when scanning for the title; the
    /// `pr_body` carries the original text verbatim.
    #[test]
    fn parse_pr_draft_keeps_horizontal_rule_inside_body() {
        let event = result_event_with_text("# Title\n\n---\n\nrest of body");
        let parsed = parse_skill_output(SkillName::Design, &event)
            .expect("heading-first input must still parse");
        match parsed {
            ParsedOutput::PrDraft { pr_title, pr_body } => {
                assert_eq!(pr_title, "Title");
                assert!(
                    pr_body.contains("\n---\n") || pr_body.contains("\n\n---\n\n"),
                    "in-body separator must be preserved verbatim, got {pr_body:?}",
                );
            }
            other => panic!("expected ParsedOutput::PrDraft, got {other:?}"),
        }
    }

    /// Unit-level cover for the predicate itself — separators come
    /// in multiple lengths and characters; non-matching lines (mixed
    /// chars, fewer than three chars, contains text) must not be
    /// classified as horizontal rules.
    #[test]
    fn is_markdown_horizontal_rule_matches_canonical_forms_only() {
        assert!(is_markdown_horizontal_rule("---"));
        assert!(is_markdown_horizontal_rule("----"));
        assert!(is_markdown_horizontal_rule("***"));
        assert!(is_markdown_horizontal_rule("___"));
        assert!(is_markdown_horizontal_rule("------------"));

        // Too short.
        assert!(!is_markdown_horizontal_rule("--"));
        assert!(!is_markdown_horizontal_rule("**"));
        // Mixed characters.
        assert!(!is_markdown_horizontal_rule("-*-"));
        assert!(!is_markdown_horizontal_rule("---*"));
        // Carries text.
        assert!(!is_markdown_horizontal_rule("--- title"));
        assert!(!is_markdown_horizontal_rule("# heading"));
        assert!(!is_markdown_horizontal_rule(""));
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
