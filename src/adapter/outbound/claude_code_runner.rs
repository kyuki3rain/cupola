//! Production [`AgentRunner`] adapter for the Claude Code CLI.
//!
//! Issue #121 closes the loop on the agent-runner port: T5.2 locked
//! the trait surface, T5.9 shipped the per-handle drain, S1 produced
//! the rate-limit matcher, and this module now wires those together
//! into a runner that:
//!
//! - tracks its own concurrency cap (`max_concurrent`) via an atomic
//!   counter, returning `RunnerUnavailable::AtConcurrencyLimit` once
//!   every slot is leased
//! - tracks rate-limit cooldown locally; pre-spawn slot acquisition
//!   refuses with `RateLimited { until, kind }` while the cooldown
//!   has not elapsed
//! - clears the inherited environment on every spawn and re-adds
//!   only [`BASE_ALLOWLIST`] (mirrors the legacy safeguard the
//!   architecture doc calls out under "Implementation safety notes")
//! - launches `claude --print --output-format json` with the request's
//!   skill / model / session, captures the child PID through the
//!   shared [`ChildProcessRegistry`], and hands stdout/stderr to
//!   [`ClaudeCodeHandle::from_spawned_with_logs`] so per-run logs
//!   land at `{logs_dir}/pid-{pid}-{stdout|stderr}.log`
//! - implements [`AgentRunner::probe`] as `claude --version`, the
//!   minimal Doctor probe per `docs/architecture/agent-runner.md`
//!
//! The runner does **not** parse `parsed_output` (that belongs to a
//! per-skill parser slice) and does **not** drive session selection
//! (per the architecture doc, session selection is application-owned).
//! It only carries `final_session_id` back through the handle's
//! tail-buffer scan so a future `Continue(session_id)` request can
//! reach the same conversation.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use tokio::process::Command;
use tokio::time::timeout;

use crate::adapter::outbound::child_process_registry::ChildProcessRegistry;
use crate::adapter::outbound::claude_code::{ClaudeCodeHandle, LogPaths};
use crate::application::port::agent_runner::{
    AgentHandle, AgentRequest, AgentRunner, ProbeReport, RateLimitKind, RunnerUnavailable,
    SessionMode, Slot, SlotRelease, SpawnError,
};

/// Conservative fallback cooldown when the runner sees a
/// rate-limit hit but cannot extract a precise reset hint. Matches
/// the duration `docs/architecture/agent-runner.md` § "Detection
/// responsibility" prescribes ("a conservative 1-hour fallback
/// cooldown when the adapter cannot extract a precise reset hint").
const FALLBACK_COOLDOWN: Duration = Duration::from_secs(60 * 60);

/// Default base environment allowlist re-added after `env_clear`
/// before spawn. Lifted from the legacy `src/domain/claude_code_env_config.rs`
/// per the architecture doc's reference. Only fields the agent
/// genuinely needs at runtime — `HOME` / `USER` for filesystem
/// resolution, `PATH` for the agent's own subprocesses, locale for
/// UTF-8 output. Claude Code authenticates via credentials stored
/// under `~/.claude/` (accessible because `HOME` is in this list);
/// `ANTHROPIC_API_KEY`-style env-var injection is intentionally not
/// supported in v1 to keep the spawn surface narrow.
pub const BASE_ALLOWLIST: &[&str] = &["HOME", "PATH", "USER", "LANG", "LC_ALL", "TERM"];

/// Default executable name. The runner falls back to PATH lookup; the
/// caller can override at construction to point at a vendored binary
/// or a test stub.
pub const DEFAULT_CLAUDE_EXECUTABLE: &str = "claude";

/// Baseline `--allowedTools` patterns passed to every spawn (R-AR.7).
///
/// These are the tools an autonomous Cupola agent legitimately needs:
/// file reads/writes/edits and the read-mostly local git plumbing the
/// skill prompts drive. This baseline is what the agent is allowed to use
/// out of the box; operators widen it for their project via
/// `[agent.permissions].allowed_tools`, whose entries are merged on top
/// (see `merge_tools`). Kept in lockstep with the `[agent.permissions]`
/// documentation in `cupola.toml`'s init template.
pub const DEFAULT_ALLOWED_TOOLS: &[&str] = &[
    "Read",
    "Write",
    "Edit",
    "Bash(git status*)",
    "Bash(git diff*)",
    "Bash(git log*)",
    "Bash(git add*)",
    "Bash(git commit*)",
    "Bash(git checkout*)",
    "Bash(git branch*)",
    "Bash(git fetch*)",
    "Bash(git pull*)",
    "Bash(git stash*)",
    "Bash(git show*)",
    "Bash(git rm*)",
    "Bash(ls*)",
    "Bash(find*)",
    "Bash(grep*)",
    "Bash(cat*)",
    "Bash(echo*)",
    "Bash(mkdir*)",
    "Bash(cp*)",
    "Bash(mv*)",
    "Bash(touch*)",
];

/// Baseline `--disallowedTools` patterns passed to every spawn (R-AR.7).
///
/// A deny entry wins over an allow entry in Claude Code, so this list is
/// the hard floor of the spawn policy: it forbids pushing to the remote,
/// any tracker / GitHub CLI use, arbitrary network egress, the built-in
/// web tools, and recursive force-deletes — the operations Cupola's
/// architecture reserves for itself (`gh` / push happen on the host side,
/// never inside the agent). Both Bash and PowerShell spellings are listed
/// so the floor holds on Windows hosts too. Operators can append to this
/// via `[agent.permissions].disallowed_tools` but cannot drop entries.
pub const DEFAULT_DISALLOWED_TOOLS: &[&str] = &[
    "Bash(git push*)",
    "PowerShell(git push*)",
    "Bash(gh*)",
    "PowerShell(gh*)",
    "Bash(curl*)",
    "Bash(wget*)",
    "Bash(ssh*)",
    "PowerShell(curl*)",
    "PowerShell(wget*)",
    "PowerShell(ssh*)",
    "PowerShell(Invoke-WebRequest*)",
    "PowerShell(Invoke-RestMethod*)",
    "WebFetch",
    "WebSearch",
    "Bash(rm -rf*)",
    "PowerShell(Remove-Item -Recurse -Force*)",
];

/// Merge a hardcoded default tool list with the operator-supplied extras
/// from `[agent.permissions]`, preserving order (defaults first) and
/// dropping duplicates so a tool the operator re-lists does not appear
/// twice in the CSV. Returns the merged patterns ready to `join(",")`.
fn merge_tools(defaults: &[&str], extra: &[String]) -> Vec<String> {
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::with_capacity(defaults.len() + extra.len());
    for d in defaults {
        if seen.insert(*d) {
            out.push((*d).to_string());
        }
    }
    for e in extra {
        if seen.insert(e.as_str()) {
            out.push(e.clone());
        }
    }
    out
}

/// Construction parameters for [`ClaudeCodeRunner`]. Bundled into a
/// struct rather than a long argument list because (a) the field set
/// will grow as later slices land per-runner permission templates and
/// extra-env knobs, (b) the field set straddles the `[[agent.runners]]`
/// → adapter mapping the bootstrap layer owns, so a struct is what
/// the wiring code actually wants to pass anyway.
#[derive(Debug, Clone)]
pub struct RunnerConfig {
    /// Stable id stamped on every `Slot` and reported through
    /// [`AgentRunner::id`]. Must match the `id` in `cupola.toml`'s
    /// `[[agent.runners]]` so multi-runner pools can route admission
    /// errors back to the right config block.
    pub id: String,
    /// Maximum number of in-flight spawns. Treated as `usize`
    /// internally because `AtomicUsize` is the natural counter type;
    /// the config layer accepts `u32` for TOML simplicity.
    pub max_concurrent: usize,
    /// Path or argv0 of the `claude` CLI. Defaults to
    /// `DEFAULT_CLAUDE_EXECUTABLE`; tests override this to a fake
    /// shell script so spawn semantics can be verified without
    /// depending on a real Claude install.
    pub executable: PathBuf,
    /// Directory where per-run stdout/stderr are persisted. The
    /// runner appends `pid-{pid}-stdout.log` / `pid-{pid}-stderr.log`
    /// per spawn. Caller is responsible for arranging the directory
    /// to live on persistent storage; the runner creates it lazily
    /// inside [`ClaudeCodeHandle::from_spawned_with_logs`].
    pub logs_dir: PathBuf,
    /// Shared child-PID registry for shutdown sweeps. `None` is
    /// supported for unit tests that want to exercise the runner
    /// without instantiating a registry.
    pub child_registry: Option<Arc<ChildProcessRegistry>>,
    /// Operator-supplied `--allowedTools` patterns from
    /// `[agent.permissions].allowed_tools`, merged on top of
    /// [`DEFAULT_ALLOWED_TOOLS`] at spawn (R-AR.7). Empty by default so
    /// a runner with no `[agent.permissions]` section ships the
    /// defaults alone.
    pub extra_allowed_tools: Vec<String>,
    /// Operator-supplied `--disallowedTools` patterns from
    /// `[agent.permissions].disallowed_tools`, merged on top of
    /// [`DEFAULT_DISALLOWED_TOOLS`] at spawn (R-AR.7).
    pub extra_disallowed_tools: Vec<String>,
}

impl RunnerConfig {
    /// Smallest valid config: id, max_concurrent, and a logs dir.
    /// Defaults the executable to `claude` (PATH lookup) and leaves
    /// the child registry empty. Callers that need production wiring
    /// (shutdown sweep) replace the defaults explicitly so a forgotten
    /// field does not silently degrade the spawn.
    pub fn new(id: impl Into<String>, max_concurrent: usize, logs_dir: PathBuf) -> Self {
        Self {
            id: id.into(),
            max_concurrent,
            executable: PathBuf::from(DEFAULT_CLAUDE_EXECUTABLE),
            logs_dir,
            child_registry: None,
            extra_allowed_tools: Vec::new(),
            extra_disallowed_tools: Vec::new(),
        }
    }
}

/// Internal cooldown record shared between `try_acquire_slot` and the
/// post-spawn rate-limit recorder.
#[derive(Debug, Clone)]
struct Cooldown {
    until: DateTime<Utc>,
    kind: RateLimitKind,
}

/// Production [`AgentRunner`] for the Claude Code CLI.
///
/// Cheap-to-clone: the inner state lives behind `Arc`s so the runner
/// can be moved between tasks without losing concurrency / cooldown
/// state. The cli wiring constructs one per `[[agent.runners]]`
/// entry and hands it to `admit_spawn` and `doctor::run` through a
/// boxed trait object.
pub struct ClaudeCodeRunner {
    cfg: RunnerConfig,
    /// Atomically-incremented count of in-flight slots. Compared
    /// against `cfg.max_concurrent` inside `try_acquire_slot` via
    /// CAS so two callers cannot both observe `count = cap - 1` and
    /// each push to `count = cap` non-atomically.
    in_flight: Arc<AtomicUsize>,
    /// Local cooldown state. `None` means the runner is not in
    /// cooldown; `Some` is the `(until, kind)` pair `try_acquire_slot`
    /// surfaces as `RunnerUnavailable::RateLimited`. Mutated through
    /// the `AgentRunner::record_rate_limit` trait method, which the
    /// Resolve phase calls on the entry's runner when
    /// `AgentExit.rate_limit` surfaces (option B / path 3 of
    /// `docs/architecture/agent-runner.md` "Three paths, one outcome").
    cooldown: Arc<Mutex<Option<Cooldown>>>,
}

impl ClaudeCodeRunner {
    pub fn new(cfg: RunnerConfig) -> Self {
        Self {
            cfg,
            in_flight: Arc::new(AtomicUsize::new(0)),
            cooldown: Arc::new(Mutex::new(None)),
        }
    }

    /// Read the current cooldown without mutating it. Used by the
    /// integration tests to assert post-spawn handoff; not on the
    /// production hot path.
    pub fn cooldown_snapshot(&self) -> Option<(DateTime<Utc>, RateLimitKind)> {
        self.cooldown
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|c| (c.until, c.kind.clone())))
    }
}

#[async_trait]
impl AgentRunner for ClaudeCodeRunner {
    fn id(&self) -> &str {
        &self.cfg.id
    }

    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
        // Cooldown check first: a runner under rate-limit cooldown
        // cannot legally hand out slots even if its concurrency is
        // free. Reading then expiring lazily means a stale entry from
        // a prior cycle clears itself on the first acquire after the
        // window elapses.
        if let Ok(mut g) = self.cooldown.lock()
            && let Some(cd) = g.as_ref()
        {
            if Utc::now() < cd.until {
                return Err(RunnerUnavailable::RateLimited {
                    until: Some(cd.until),
                    kind: cd.kind.clone(),
                });
            }
            // Expired — clear so subsequent calls bypass the check
            // entirely.
            *g = None;
        }
        // Note: a poisoned mutex (lock() == Err) silently falls
        // through to the concurrency check rather than refusing every
        // acquire. Refusing here would freeze the runner permanently
        // for any callers after the panic that poisoned it; failing
        // open lets the application keep making progress while the
        // operator sees the original panic in `tracing::error!`.

        // CAS-based slot acquisition. `compare_exchange_weak` is fine
        // here: spurious failures are rare and the surrounding loop
        // re-reads. We intentionally do not use `fetch_add` — that
        // would let a concurrent caller observe `count = cap + 1`
        // mid-flight before being undone, which other observers might
        // briefly see.
        let mut current = self.in_flight.load(Ordering::Acquire);
        loop {
            if current >= self.cfg.max_concurrent {
                return Err(RunnerUnavailable::AtConcurrencyLimit);
            }
            match self.in_flight.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(actual) => current = actual,
            }
        }

        let counter = Arc::clone(&self.in_flight);
        let release: SlotRelease = Box::new(move || {
            counter.fetch_sub(1, Ordering::AcqRel);
        });
        Ok(Slot::for_runner_with_release(self, release))
    }

    async fn spawn(
        &self,
        mut slot: Slot,
        req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
        if slot.runner_id() != self.cfg.id {
            return Err(SpawnError::Other(anyhow!(
                "ClaudeCodeRunner {:?} got a slot stamped for {:?}",
                self.cfg.id,
                slot.runner_id(),
            )));
        }

        // Issue #207 — the modern Claude CLI (≥ 2.x) dropped the
        // `--skill <name>` and `--lang <code>` flags this adapter used
        // to pass. Skills now resolve through slash-command lookup
        // against `.claude/commands/cupola/<stem>.md`, fed in as a
        // positional `prompt` argument; the language hint moves to
        // `--append-system-prompt`. The `--print` + `--output-format
        // json` framing and the optional `--model` / `--resume` flags
        // are unchanged.
        let mut command = Command::new(&self.cfg.executable);
        command.arg("--print").arg("--output-format").arg("json");

        // Issue #293 (R-AR.7) — constrain the agent's tool surface at
        // spawn. The hardcoded [`DEFAULT_ALLOWED_TOOLS`] /
        // [`DEFAULT_DISALLOWED_TOOLS`] are the baseline; the operator's
        // `[agent.permissions]` extras are merged on top (defaults first,
        // duplicates dropped). Both lists are always non-empty (the
        // defaults guarantee it), so the flags are unconditionally
        // present and the agent never silently falls back to the host's
        // unconstrained `~/.claude/settings.json` policy.
        let allowed = merge_tools(DEFAULT_ALLOWED_TOOLS, &self.cfg.extra_allowed_tools);
        if !allowed.is_empty() {
            command.arg("--allowedTools").arg(allowed.join(","));
        }
        let disallowed = merge_tools(DEFAULT_DISALLOWED_TOOLS, &self.cfg.extra_disallowed_tools);
        if !disallowed.is_empty() {
            command.arg("--disallowedTools").arg(disallowed.join(","));
        }

        if let Some(model) = req.model.as_deref() {
            command.arg("--model").arg(model);
        }
        match &req.session {
            SessionMode::New => {}
            SessionMode::Continue(session_id) => {
                command.arg("--resume").arg(session_id);
            }
        }

        // Append a coarse "respond in <language>" hint as a system
        // prompt. The per-skill template already reads the language
        // from `spec.json` (see `init/assets/spec-design.md` etc.) so
        // this is a defense-in-depth nudge, not the authoritative
        // source of language guidance.
        command
            .arg("--append-system-prompt")
            .arg(format!("Respond in {}.", req.language));

        // Positional prompt slot is the slash-command invocation.
        // `req.skill.command_file_stem()` maps `SkillName` to the
        // matching file name under `.claude/commands/cupola/` (e.g.
        // `Design → spec-design`, `DesignFix → fix`).
        //
        // Issue #266 — spec skills (`Design` / `Impl`) take the feature
        // name (`issue-{n}`) as their `$1` positional argument so
        // `spec-design` / `spec-impl` operate on the right
        // `.cupola/specs/{feature}/` instead of guessing among every spec
        // on `main`. It rides in the same prompt string as the slash
        // command (`/cupola:spec-impl issue-42`), matching the legacy implementation's
        // `build_implementation_prompt()`. `fix` / `steering` skills
        // don't consume it (`takes_feature_name_arg() == false`).
        let mut prompt = format!("/cupola:{}", req.skill.command_file_stem());
        if req.skill.takes_feature_name_arg() {
            match req.feature_name.as_deref() {
                Some(feature_name) => {
                    use std::fmt::Write as _;
                    let _ = write!(prompt, " {feature_name}");
                }
                None => tracing::warn!(
                    skill = %req.skill,
                    "spec skill spawned without a feature_name; agent will pick a spec itself",
                ),
            }
        }
        command.arg(prompt);

        // Issue #264 — constrain PR-draft skills (Design/Impl) to emit a
        // structured `{pr_title, pr_body}` object in the `result` field
        // so `parse_pr_draft` reads the title verbatim instead of
        // scraping the agent's first markdown heading. Fix / steering
        // skills carry their own output contract and request no schema.
        if let Some(schema) = req.skill.structured_output_schema() {
            command.arg("--json-schema").arg(schema);
        }

        // Worktree must exist for both the agent's CWD and the inputs
        // bundle path it materialises. Failure to chdir is a hard
        // SpawnError::Other — the agent has nothing to do without a
        // valid worktree.
        if !req.worktree.is_dir() {
            return Err(SpawnError::Other(anyhow!(
                "worktree {:?} does not exist or is not a directory",
                req.worktree,
            )));
        }
        command.current_dir(&req.worktree);

        // Materialise the input bundle to `{worktree}/.cupola/inputs/`.
        // Per the architecture doc, the adapter clears stale files
        // first so a re-spawn cannot leak inputs from a previous run.
        if let Err(err) = materialise_inputs(&req.worktree, &req.inputs.files).await {
            return Err(SpawnError::Other(err));
        }

        // Environment scrubbing per the architecture doc: clear
        // inherited env, then re-add only the explicit allowlist.
        // This must happen on the `Command` itself before spawn,
        // not via `tokio::process::Child::env_clear` (no such API).
        command.env_clear();
        for name in BASE_ALLOWLIST {
            if let Ok(val) = std::env::var(name) {
                command.env(name, val);
            }
        }

        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        // Tokio's Command::kill_on_drop is intentionally NOT set: the
        // `ClaudeCodeHandle::Drop` impl owns kill semantics so the
        // shutdown / cancellation behaviour stays single-sourced.
        let started_at = Utc::now();
        let child = command.spawn().map_err(|err| {
            SpawnError::Other(anyhow::Error::new(err).context(format!(
                "spawning claude executable {:?}",
                self.cfg.executable,
            )))
        })?;

        let pid = child
            .id()
            .ok_or_else(|| SpawnError::Other(anyhow!("spawned child has no pid")))?;

        let log_paths = LogPaths {
            stdout: self.cfg.logs_dir.join(format!("pid-{pid}-stdout.log")),
            stderr: self.cfg.logs_dir.join(format!("pid-{pid}-stderr.log")),
        };

        let registry = self.cfg.child_registry.clone();
        // Transfer the slot's capacity-return callback to the handle.
        // Per `docs/architecture/agent-runner.md`, capacity returns at
        // reap (not at spawn-success), so the callback must outlive
        // this function: the spawned `ClaudeCodeHandle` fires it from
        // its `Drop`, which runs after `wait()` consumes the Box (or
        // after a cancellation drop if the handle never reaches
        // `wait()`). Leaving the callback inside the slot would let
        // the slot's Drop fire it as `slot` falls out of scope here,
        // double-counting against the in-flight counter once the
        // handle eventually drops.
        let slot_release = slot.take_release();

        let handle = ClaudeCodeHandle::from_spawned_with_logs(
            child,
            started_at,
            log_paths,
            registry,
            slot_release,
            req.skill,
        )
        .await
        .map_err(SpawnError::Other)?;

        Ok(Box::new(handle))
    }

    /// Record an observed rate-limit hit so subsequent
    /// `try_acquire_slot` calls refuse with the documented kind /
    /// until pair. Overrides the trait's default no-op so the pool
    /// reap path persists cooldown for the Claude Code backend.
    ///
    /// **R-AR.14 fallback policy is owned here.** When `until` is
    /// `None` — the matcher in
    /// [`crate::adapter::outbound::claude_code_rate_limit::detect_rate_limit`]
    /// returns `None` for informal phrasings like `"resets 12pm"` that
    /// it deliberately does not parse — this method substitutes
    /// [`FALLBACK_COOLDOWN`] (1 hour) and emits a `tracing::warn!` so
    /// operators can correlate the imprecision with the originating
    /// rate-limit signal. The warn is the audit trail required by
    /// `docs/requirements.md` R-AR.14 ("the adapter sets a conservative
    /// 1-hour fallback cooldown and logs the imprecision"). The warn
    /// is emitted **only when the fallback cooldown is actually
    /// persisted** — if the later-window guard keeps an existing longer
    /// cooldown, or the mutex is poisoned and the hit is dropped, no
    /// "applying" warn fires (the message would otherwise misrepresent
    /// the runner state). The poisoned-mutex case has its own
    /// dedicated warn.
    fn record_rate_limit(&self, kind: RateLimitKind, until: Option<DateTime<Utc>>) {
        // Conservative 1-hour fallback per
        // `docs/architecture/agent-runner.md` §"Detection responsibility".
        // `Duration::from_std` cannot fail for a one-hour `std::time::Duration`,
        // so the saturating fallback below is purely defensive.
        let fell_back = until.is_none();
        let until = until.unwrap_or_else(|| {
            Utc::now()
                + chrono::Duration::from_std(FALLBACK_COOLDOWN).unwrap_or_else(|_| {
                    chrono::Duration::seconds(
                        i64::try_from(FALLBACK_COOLDOWN.as_secs()).unwrap_or(3600),
                    )
                })
        });
        let Ok(mut g) = self.cooldown.lock() else {
            tracing::warn!("ClaudeCodeRunner cooldown mutex poisoned; rate-limit hit dropped",);
            return;
        };
        // Take the later of the two cooldown windows so a transient
        // lower-precedence hit (e.g. token quota) does not clobber a
        // longer-precedence outstanding cooldown (e.g. weekly).
        let persisted = match g.as_ref() {
            Some(existing) if existing.until >= until => false,
            _ => {
                *g = Some(Cooldown {
                    until,
                    kind: kind.clone(),
                });
                true
            }
        };
        drop(g);
        if fell_back && persisted {
            // R-AR.14: log the imprecision only after the fallback
            // cooldown is actually persisted. `kind` and `runner_id`
            // are attached so multi-runner pools can correlate the
            // entry back to the originating runner config block.
            tracing::warn!(
                target: "agent-runner",
                runner_id = %self.cfg.id,
                kind = ?kind,
                "rate limit detected but reset hint missing; applying {}s fallback cooldown",
                FALLBACK_COOLDOWN.as_secs(),
            );
        }
    }

    async fn probe(&self) -> Result<ProbeReport> {
        // The minimal Claude Code probe per
        // `docs/architecture/agent-runner.md` is `claude --version`.
        // Wrap in a 5-second timeout so a hanging executable cannot
        // wedge `cupola doctor` indefinitely (a real Claude install
        // returns the version line in tens of milliseconds).
        let mut command = Command::new(&self.cfg.executable);
        command
            .arg("--version")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env_clear();
        for name in BASE_ALLOWLIST {
            if let Ok(val) = std::env::var(name) {
                command.env(name, val);
            }
        }

        let probe_future = command.output();
        let probe_output = match timeout(Duration::from_secs(5), probe_future).await {
            Ok(Ok(o)) => o,
            Ok(Err(err)) => {
                return Ok(ProbeReport {
                    runner_id: self.cfg.id.clone(),
                    ok: false,
                    message: Some(format!("failed to spawn {:?}: {err}", self.cfg.executable)),
                });
            }
            Err(_) => {
                return Ok(ProbeReport {
                    runner_id: self.cfg.id.clone(),
                    ok: false,
                    message: Some(format!(
                        "timed out waiting for `{} --version`",
                        self.cfg.executable.display()
                    )),
                });
            }
        };

        if probe_output.status.success() {
            let version = String::from_utf8_lossy(&probe_output.stdout)
                .trim()
                .to_string();
            Ok(ProbeReport {
                runner_id: self.cfg.id.clone(),
                ok: true,
                message: if version.is_empty() {
                    None
                } else {
                    Some(version)
                },
            })
        } else {
            let stderr = String::from_utf8_lossy(&probe_output.stderr)
                .trim()
                .to_string();
            let detail = if stderr.is_empty() {
                format!(
                    "{} --version exited non-zero",
                    self.cfg.executable.display()
                )
            } else {
                stderr
            };
            Ok(ProbeReport {
                runner_id: self.cfg.id.clone(),
                ok: false,
                message: Some(detail),
            })
        }
    }
}

/// Materialise the request's [`InputBundle`] under
/// `{worktree}/.cupola/inputs/`.
///
/// Per `docs/architecture/agent-runner.md`: "Before spawn, Cupola
/// materializes the bundle to `{worktree}/.cupola/inputs/` and clears
/// stale files from previous runs." Failure to clear / write surfaces
/// as `SpawnError::Other` so a regression that left stale fix-input
/// files in place could not silently re-feed them to the next agent.
async fn materialise_inputs(
    worktree: &std::path::Path,
    files: &std::collections::BTreeMap<PathBuf, Vec<u8>>,
) -> Result<()> {
    let inputs_dir = worktree.join(".cupola").join("inputs");
    // Clear the directory if it exists. We deliberately do not
    // recreate `inputs_dir` itself with `remove_dir_all` then
    // `create_dir_all` because removing a directory that's open
    // elsewhere on Windows would race; we instead remove each entry
    // and leave the directory in place.
    if inputs_dir.is_dir() {
        let mut read_dir = tokio::fs::read_dir(&inputs_dir)
            .await
            .with_context(|| format!("reading inputs dir at {}", inputs_dir.display()))?;
        while let Some(entry) = read_dir.next_entry().await? {
            let path = entry.path();
            if entry.file_type().await?.is_dir() {
                tokio::fs::remove_dir_all(&path)
                    .await
                    .with_context(|| format!("removing stale inputs subdir {}", path.display()))?;
            } else {
                tokio::fs::remove_file(&path)
                    .await
                    .with_context(|| format!("removing stale inputs file {}", path.display()))?;
            }
        }
    } else {
        tokio::fs::create_dir_all(&inputs_dir)
            .await
            .with_context(|| format!("creating inputs dir at {}", inputs_dir.display()))?;
    }

    for (relative, bytes) in files {
        ensure_safe_relative(relative)?;
        let target = inputs_dir.join(relative);
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .with_context(|| format!("creating inputs subdir at {}", parent.display()))?;
        }
        tokio::fs::write(&target, bytes)
            .await
            .with_context(|| format!("writing input file {}", target.display()))?;
    }

    Ok(())
}

/// Reject input-bundle paths that could escape `{worktree}/.cupola/inputs/`.
///
/// The bundle keys are nominally untrusted: they originate from the
/// application's `InputBundle`, but the agent-runner adapter is the
/// last hop before bytes hit the worktree, so the trust boundary lives
/// here. A path that contains `..` or anchors to the filesystem root
/// could write outside the inputs sandbox once joined to `inputs_dir`,
/// which would let a malicious / buggy upstream clobber arbitrary
/// worktree files (or, worse, files outside the worktree on platforms
/// where `Path::join` happily walks past the parent).
///
/// We therefore require every path component to be a plain `Normal`
/// segment — no `ParentDir` (`..`), no `RootDir` (`/`), no Windows
/// `Prefix` (`C:\`), and no `CurDir` (`.`) anywhere in the chain. The
/// is_absolute() check is folded in via the `RootDir` / `Prefix` reject.
fn ensure_safe_relative(relative: &std::path::Path) -> Result<()> {
    use std::path::Component;
    if relative.as_os_str().is_empty() {
        return Err(anyhow!(
            "input bundle path is empty; relative paths under .cupola/inputs/ must be non-empty",
        ));
    }
    for component in relative.components() {
        match component {
            Component::Normal(_) => {}
            Component::ParentDir => {
                return Err(anyhow!(
                    "input bundle path {:?} contains `..`; paths must stay within .cupola/inputs/",
                    relative,
                ));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(anyhow!(
                    "input bundle path {:?} is absolute; only relative paths are accepted under .cupola/inputs/",
                    relative,
                ));
            }
            Component::CurDir => {
                return Err(anyhow!(
                    "input bundle path {:?} contains a `.` segment; paths must use plain components only",
                    relative,
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn fake_logs_dir() -> PathBuf {
        // The runner only needs the dir to exist if a spawn fires;
        // these unit tests don't spawn, so a placeholder is fine.
        PathBuf::from("/tmp/cupola-tests-logs-dir-does-not-need-to-exist")
    }

    #[test]
    fn merge_tools_appends_extras_and_dedupes_preserving_order() {
        let defaults = &["Read", "Write", "Edit"];
        let extra = vec![
            "Bash(cargo test*)".to_string(),
            // `Read` is already a default — must not be duplicated.
            "Read".to_string(),
            "Bash(cargo build*)".to_string(),
        ];
        let merged = merge_tools(defaults, &extra);
        assert_eq!(
            merged,
            vec![
                "Read",
                "Write",
                "Edit",
                "Bash(cargo test*)",
                "Bash(cargo build*)",
            ],
        );
    }

    #[test]
    fn merge_tools_with_no_extras_is_just_defaults() {
        let merged = merge_tools(DEFAULT_ALLOWED_TOOLS, &[]);
        assert_eq!(merged.len(), DEFAULT_ALLOWED_TOOLS.len());
        assert_eq!(merged.first().map(String::as_str), Some("Read"));
    }

    #[test]
    fn try_acquire_slot_caps_at_max_concurrent() {
        let runner = ClaudeCodeRunner::new(RunnerConfig::new("primary", 2, fake_logs_dir()));
        let _s1 = runner.try_acquire_slot().expect("first acquire");
        let _s2 = runner.try_acquire_slot().expect("second acquire");
        match runner.try_acquire_slot() {
            Err(RunnerUnavailable::AtConcurrencyLimit) => {}
            other => panic!("expected AtConcurrencyLimit, got {other:?}"),
        }
    }

    #[test]
    fn slot_drop_returns_capacity() {
        let runner = ClaudeCodeRunner::new(RunnerConfig::new("primary", 1, fake_logs_dir()));
        {
            let _s = runner.try_acquire_slot().expect("first acquire");
            // At cap.
            assert!(matches!(
                runner.try_acquire_slot(),
                Err(RunnerUnavailable::AtConcurrencyLimit),
            ));
        }
        // After drop the capacity-return callback fired; a fresh
        // acquire must succeed.
        let _again = runner.try_acquire_slot().expect("post-drop reacquire");
    }

    #[test]
    fn record_rate_limit_blocks_subsequent_acquire() {
        let runner = ClaudeCodeRunner::new(RunnerConfig::new("primary", 1, fake_logs_dir()));
        let until = Utc::now() + chrono::Duration::seconds(60);
        runner.record_rate_limit(RateLimitKind::FiveHourWindow, Some(until));
        match runner.try_acquire_slot() {
            Err(RunnerUnavailable::RateLimited {
                until: u,
                kind: RateLimitKind::FiveHourWindow,
            }) => assert_eq!(u, Some(until)),
            other => panic!("expected RateLimited, got {other:?}"),
        }
    }

    #[test]
    fn record_rate_limit_uses_fallback_when_until_missing() {
        let runner = ClaudeCodeRunner::new(RunnerConfig::new("primary", 1, fake_logs_dir()));
        runner.record_rate_limit(RateLimitKind::WeeklyQuota, None);
        let snap = runner
            .cooldown_snapshot()
            .expect("cooldown must be recorded");
        // Fallback ~1h from now; allow generous +/- 5 min for slow
        // CI clocks.
        let now = Utc::now();
        let target = now + chrono::Duration::seconds(3600);
        let delta = (snap.0 - target).num_seconds().abs();
        assert!(delta < 300, "fallback cooldown drift {delta}s exceeds 300s");
        assert_eq!(snap.1, RateLimitKind::WeeklyQuota);
    }

    #[test]
    fn record_rate_limit_keeps_the_later_window() {
        let runner = ClaudeCodeRunner::new(RunnerConfig::new("primary", 1, fake_logs_dir()));
        let earlier = Utc::now() + chrono::Duration::seconds(60);
        let later = Utc::now() + chrono::Duration::seconds(3600);
        runner.record_rate_limit(RateLimitKind::TokenQuota, Some(earlier));
        runner.record_rate_limit(RateLimitKind::FiveHourWindow, Some(later));
        let (until, kind) = runner.cooldown_snapshot().expect("snapshot");
        assert_eq!(until, later);
        assert_eq!(kind, RateLimitKind::FiveHourWindow);

        // Reverse order — earlier hit must not overwrite a later one.
        let runner = ClaudeCodeRunner::new(RunnerConfig::new("primary", 1, fake_logs_dir()));
        runner.record_rate_limit(RateLimitKind::FiveHourWindow, Some(later));
        runner.record_rate_limit(RateLimitKind::TokenQuota, Some(earlier));
        let (until, kind) = runner.cooldown_snapshot().expect("snapshot");
        assert_eq!(until, later);
        assert_eq!(kind, RateLimitKind::FiveHourWindow);
    }

    #[tokio::test]
    async fn materialise_inputs_writes_relative_files_under_dot_cupola_inputs() -> Result<()> {
        let tmp = tempfile::TempDir::new()?;
        let mut files = BTreeMap::new();
        files.insert(PathBuf::from("issue.md"), b"# issue body".to_vec());
        files.insert(
            PathBuf::from("review_threads.json"),
            br#"{"threads":[]}"#.to_vec(),
        );
        materialise_inputs(tmp.path(), &files).await?;

        let issue = tokio::fs::read(tmp.path().join(".cupola/inputs/issue.md")).await?;
        let review = tokio::fs::read(tmp.path().join(".cupola/inputs/review_threads.json")).await?;
        assert_eq!(issue, b"# issue body");
        assert_eq!(review, br#"{"threads":[]}"#);
        Ok(())
    }

    #[tokio::test]
    async fn materialise_inputs_clears_stale_files_first() -> Result<()> {
        let tmp = tempfile::TempDir::new()?;
        let inputs_dir = tmp.path().join(".cupola").join("inputs");
        tokio::fs::create_dir_all(&inputs_dir).await?;
        tokio::fs::write(inputs_dir.join("stale.txt"), b"prior run").await?;

        let mut files = BTreeMap::new();
        files.insert(PathBuf::from("issue.md"), b"new run".to_vec());
        materialise_inputs(tmp.path(), &files).await?;

        // The stale file must be gone — leaving it would leak inputs
        // from a prior fix attempt into the next spawn.
        assert!(!inputs_dir.join("stale.txt").exists());
        let new_body = tokio::fs::read(inputs_dir.join("issue.md")).await?;
        assert_eq!(new_body, b"new run");
        Ok(())
    }

    #[tokio::test]
    async fn materialise_inputs_rejects_absolute_paths() -> Result<()> {
        let tmp = tempfile::TempDir::new()?;
        let mut files = BTreeMap::new();
        files.insert(PathBuf::from("/etc/passwd"), b"oops".to_vec());
        let err = materialise_inputs(tmp.path(), &files)
            .await
            .expect_err("absolute path must be rejected");
        assert!(
            err.to_string().contains("absolute"),
            "error must mention absolute path policy: {err}",
        );
        Ok(())
    }

    /// A bundle path that walks upward via `..` must be rejected
    /// before the runner reaches `tokio::fs::write`. Without the
    /// guard, `inputs_dir.join("../escape.txt")` would resolve to
    /// `{worktree}/.cupola/escape.txt`, which lets a malicious or
    /// buggy upstream clobber files outside the inputs sandbox.
    #[tokio::test]
    async fn materialise_inputs_rejects_parent_dir_traversal() -> Result<()> {
        let tmp = tempfile::TempDir::new()?;
        let mut files = BTreeMap::new();
        files.insert(PathBuf::from("../escape.txt"), b"oops".to_vec());
        let err = materialise_inputs(tmp.path(), &files)
            .await
            .expect_err("parent-dir traversal must be rejected");
        assert!(
            err.to_string().contains(".."),
            "error must mention `..` policy: {err}",
        );
        // Crucially: the file must not have been written outside the
        // sandbox. We verify both the legal sandbox and the parent of
        // the worktree are clean.
        assert!(!tmp.path().join(".cupola").join("escape.txt").exists());
        assert!(!tmp.path().join("escape.txt").exists());
        Ok(())
    }

    /// A nested `..` segment is just as dangerous (e.g.
    /// `subdir/../../escape`); the guard validates every component.
    #[tokio::test]
    async fn materialise_inputs_rejects_nested_parent_dir_traversal() -> Result<()> {
        let tmp = tempfile::TempDir::new()?;
        let mut files = BTreeMap::new();
        files.insert(PathBuf::from("subdir/../../escape.txt"), b"oops".to_vec());
        let err = materialise_inputs(tmp.path(), &files)
            .await
            .expect_err("nested traversal must be rejected");
        assert!(
            err.to_string().contains(".."),
            "error must mention `..` policy: {err}",
        );
        assert!(!tmp.path().join("escape.txt").exists());
        Ok(())
    }

    #[tokio::test]
    async fn materialise_inputs_rejects_empty_path() -> Result<()> {
        let tmp = tempfile::TempDir::new()?;
        let mut files = BTreeMap::new();
        files.insert(PathBuf::new(), b"oops".to_vec());
        let err = materialise_inputs(tmp.path(), &files)
            .await
            .expect_err("empty path must be rejected");
        assert!(
            err.to_string().contains("empty"),
            "error must mention empty path policy: {err}",
        );
        Ok(())
    }

    /// A bare `.` segment is benign on its own but breaks the
    /// "every component is a plain `Normal` segment" invariant we
    /// rely on; reject for strictness so a future change cannot
    /// quietly slip a `.` past a future `..` guard.
    #[tokio::test]
    async fn materialise_inputs_rejects_curdir_segment() -> Result<()> {
        let tmp = tempfile::TempDir::new()?;
        let mut files = BTreeMap::new();
        files.insert(PathBuf::from("./issue.md"), b"oops".to_vec());
        let err = materialise_inputs(tmp.path(), &files)
            .await
            .expect_err("`.` segment must be rejected");
        assert!(
            err.to_string().contains("`.`"),
            "error must mention `.` segment policy: {err}",
        );
        Ok(())
    }
}
