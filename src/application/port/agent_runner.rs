//! Outbound port for the underlying coding-agent runner.
//!
//! Authoritative for: R-AR.* per `docs/architecture/agent-runner.md`.
//!
//! T5.2 locks the trait surface so downstream slices (T5.3 slot lease,
//! T5.4 spawn pool, T5.5–T5.7 resolve paths) can be implemented against
//! a stable port and a single test double. Cupola v1 ships only a
//! Claude Code adapter in production, but the trait stays multi-runner
//! shaped so a future second backend (or a fake in tests) does not
//! force a redesign.
//!
//! The trait is built around **slot acquisition**: a single
//! synchronous method answers "can you take a job right now?" and folds
//! together concurrency cap, rate-limit cooldown, and backend health.
//! `Slot` is the runner-owned capacity lease that `spawn` consumes —
//! T5.3 layers Drop-based capacity-return semantics on top of this
//! type without changing the trait shape.
//!
//! Per the architecture doc:
//!
//! - rate-limit state is *runner-local*; the pool does not own it
//! - session selection is *application-owned*; the runner does not
//!   look up prior sessions itself
//! - stall detection is *pool-owned*; the trait deliberately does not
//!   expose a stall API
//!
//! Those invariants are why the trait is shaped the way it is — they
//! also mean later changes to retry counting or stall timing must not
//! sneak new methods in here.

use std::collections::BTreeMap;
use std::path::PathBuf;

use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use thiserror::Error;

// `SessionId` and `SessionMode` are domain types — `SpawnAction::Process`
// (in `crate::domain::decision`) carries `SessionMode` too, and clean
// architecture forbids domain depending on application. The port re-
// exports them so existing imports through `crate::application::port::
// agent_runner::{SessionId, SessionMode}` keep resolving without churning
// every call site.
pub use crate::domain::session::{SessionId, SessionMode};

// `ParsedOutput` is the domain shape of structured agent output. The
// runner adapter parses runtime output into this enum and delivers it
// through `AgentExit.parsed_output` so Resolve can persist it verbatim
// without re-implementing per-skill parsing on the application side.
// Re-exporting it through the port keeps existing `crate::application::
// port::agent_runner::ParsedOutput` imports stable as the trait grows.
pub use crate::domain::process_run::ParsedOutput;

/// One of the five Cupola skills materialised on disk by `cupola init`
/// and routed into the runner per
/// `docs/architecture/agent-runner.md#skill-installation`.
///
/// The MVP autospawn path uses every variant except `Steering`, which
/// is reserved for a future operator-driven flow. It still appears
/// here because the runner port must accept it without a trait change
/// when that flow lands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SkillName {
    Design,
    Impl,
    DesignFix,
    ImplFix,
    Steering,
}

impl SkillName {
    /// Canonical wire form. Matches the architecture doc's skill
    /// vocabulary verbatim so log lines, command-file names, and the
    /// per-skill input contract table stay in lockstep with this enum.
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Design => "design",
            Self::Impl => "impl",
            Self::DesignFix => "design-fix",
            Self::ImplFix => "impl-fix",
            Self::Steering => "steering",
        }
    }

    /// Slash-command file stem under `.claude/commands/cupola/`.
    ///
    /// Issue #207 — the modern Claude CLI dropped the `--skill <name>`
    /// flag in favour of slash-command resolution. The runner now
    /// passes `/cupola:<stem>` as the positional prompt; `<stem>` is
    /// the basename (without `.md`) of the matching command file.
    ///
    /// The mapping is asymmetric because `DesignFix` and `ImplFix`
    /// share `fix.md` per `application/init/assets.rs:60` — the
    /// skill enum splits the kind so the runner can log it precisely,
    /// but on disk there is one shared template. Keep this in lockstep
    /// with the file list in `application/init/assets.rs`.
    pub const fn command_file_stem(&self) -> &'static str {
        match self {
            Self::Design => "spec-design",
            Self::Impl => "spec-impl",
            Self::DesignFix | Self::ImplFix => "fix",
            Self::Steering => "steering",
        }
    }

    /// JSON Schema to pass via the Claude CLI `--json-schema` flag so the
    /// agent's `result` envelope carries a structured
    /// `{ "pr_title", "pr_body" }` object instead of free-form markdown
    /// (issue #264).
    ///
    /// Only the PR-draft-producing skills (`Design` / `Impl`) request a
    /// schema. Without it the runner had to scrape the PR title from the
    /// first markdown heading of the agent's prose, which surfaced the
    /// agent's leading section heading as the PR title. The legacy implementation
    /// constrained the output the same way (see
    /// `claude_code_process.rs::build_command`'s `--json-schema`).
    ///
    /// `DesignFix` / `ImplFix` keep their own fenced-JSON `{"threads": []}`
    /// contract (parsed from prose by `parse_thread_replies`), and
    /// `Steering` has no PR / structured surface, so both return `None`.
    pub const fn structured_output_schema(&self) -> Option<&'static str> {
        match self {
            Self::Design | Self::Impl => Some(
                r#"{"type":"object","properties":{"pr_title":{"type":"string"},"pr_body":{"type":"string"}},"required":["pr_title","pr_body"]}"#,
            ),
            Self::DesignFix | Self::ImplFix | Self::Steering => None,
        }
    }

    /// Whether the slash-command consumes the feature name (`issue-{n}`)
    /// as its `$1` positional argument (issue #266).
    ///
    /// `Design` / `Impl` (`spec-design` / `spec-impl`) operate on
    /// `.cupola/specs/{feature}/` and must be told which spec to run —
    /// without `$1` the agent guesses among every spec on `main` and can
    /// implement the wrong feature (the PR #265 failure). The legacy implementation's
    /// `build_implementation_prompt()` passed `/cupola:spec-impl
    /// {feature_name}` for exactly this reason.
    ///
    /// `DesignFix` / `ImplFix` share `fix.md`, whose `$1` is the *phase*
    /// (`design` / `impl`), not the feature name — the runner derives that
    /// from the [`SkillName`] itself, so neither consumes the feature
    /// name. `Steering` takes no positional argument.
    pub const fn takes_feature_name_arg(&self) -> bool {
        matches!(self, Self::Design | Self::Impl)
    }
}

impl std::fmt::Display for SkillName {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// File payload materialised under `{worktree}/.cupola/inputs/` before
/// `spawn`. Per the data-model doc, the adapter clears stale files
/// from previous runs before writing this bundle.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InputBundle {
    /// Relative paths under `{worktree}/.cupola/inputs/`. `BTreeMap`
    /// keeps materialisation order deterministic so adapter logs and
    /// the on-disk layout don't reshuffle between identical requests.
    pub files: BTreeMap<PathBuf, Vec<u8>>,
}

/// All inputs the application supplies to spawn one agent invocation.
///
/// The runner adapter does *not* mutate this struct; it consumes it to
/// drive the underlying process and writes outputs back through
/// `AgentExit` / `AgentHandle`. The application layer owns every
/// decision encoded here (skill, model, session, language).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentRequest {
    pub skill: SkillName,
    pub worktree: PathBuf,
    pub inputs: InputBundle,
    /// Optional override; the MVP application layer always passes
    /// `Some("claude-sonnet-4-6")`. Kept `Option` so future autospawn
    /// policies can defer the choice to the adapter without a trait
    /// change.
    pub model: Option<String>,
    pub session: SessionMode,
    pub language: String,
    /// Per-issue feature identifier (`issue-{n}`) the runner appends as
    /// the slash-command's `$1` positional argument for skills where
    /// [`SkillName::takes_feature_name_arg`] is true (`Design` / `Impl`).
    /// `None` falls back to invoking the command without `$1` — the
    /// pre-#266 behaviour — so non-feature skills and test doubles that
    /// don't set it keep compiling.
    pub feature_name: Option<String>,
}

/// One-shot capacity-return callback fired when a [`Slot`] is dropped
/// (or by the spawned [`AgentHandle`]'s Drop after the lease has been
/// transferred via [`Slot::take_release`]). Adapters mint this through
/// [`Slot::for_runner_with_release`] so the runner-local capacity
/// counter is decremented exactly once when the lease ends.
///
/// `FnOnce + Send` is the minimum bound the lease needs:
///
/// - `FnOnce` because the closure runs at most once (Drop is the only
///   site that calls it, and the [`Option`] inside [`Slot`] guarantees
///   take-once semantics).
/// - `Send` because [`AgentRunner::spawn`] is `async`, so a held
///   [`Slot`] crosses an `.await` and must therefore be `Send`.
///
/// Intentionally not `Sync`: there is no shared reference to a release
/// callback, only owned transfer between [`Slot`] and [`AgentHandle`].
pub type SlotRelease = Box<dyn FnOnce() + Send>;

/// Opaque, runner-owned capacity lease.
///
/// A successful [`AgentRunner::try_acquire_slot`] returns a `Slot`
/// stamped with the runner's id and (for T5.3 onward) carrying a
/// one-shot capacity-return callback. `spawn` consumes the lease by
/// value; on the success path it pulls the callback out via
/// [`Slot::take_release`] and hands it to the spawned handle, so
/// capacity stays held until reap. On any path that drops the `Slot`
/// without transferring its release — synchronous spawn failure,
/// foreign-runner rejection, deliberate caller-side `drop` — the
/// callback fires from the `Slot`'s Drop and capacity returns immediately.
///
/// **Adapter-implementation use only.** Application code obtains a
/// `Slot` exclusively via [`AgentRunner::try_acquire_slot`] and
/// consumes it via [`AgentRunner::spawn`] — it never calls
/// [`Slot::for_runner`] / [`Slot::for_runner_with_release`] /
/// [`Slot::take_release`] directly. The construction surface stays
/// `pub` (rather than `pub(crate)`) because the fake runners used by
/// integration tests live in separate test crates.
#[must_use = "an unconsumed Slot represents an admitted job — pass it to AgentRunner::spawn or drop it deliberately so any reserved runner capacity can be reclaimed"]
pub struct Slot {
    runner_id: String,
    on_release: Option<SlotRelease>,
}

impl Slot {
    /// Construct an identity-stamped lease without a capacity-return
    /// callback. Useful for fakes that only exercise the trait surface
    /// (and therefore don't track capacity); production runners should
    /// prefer [`Slot::for_runner_with_release`] so admission stays
    /// capacity-aware.
    pub fn for_runner(runner: &dyn AgentRunner) -> Self {
        Self {
            runner_id: runner.id().to_string(),
            on_release: None,
        }
    }

    /// Construct a fresh lease stamped for the given runner id and
    /// armed with a one-shot capacity-return callback. The runner's
    /// `try_acquire_slot` impl is the only intended caller — it
    /// increments its internal counter and packages the matching
    /// decrement into `on_release` so the lease ends correctly no
    /// matter which path runs the closure.
    pub fn for_runner_with_release(runner: &dyn AgentRunner, on_release: SlotRelease) -> Self {
        Self {
            runner_id: runner.id().to_string(),
            on_release: Some(on_release),
        }
    }

    pub fn runner_id(&self) -> &str {
        &self.runner_id
    }

    /// Adapter-only: pull the capacity-return callback out so the
    /// spawned handle can carry it for the rest of the lease. After
    /// this call dropping the `Slot` becomes a no-op, because the
    /// lease's end is now tied to the handle's reap. Production
    /// adapters call this on the success branch of `spawn`; refusal
    /// branches leave the callback in place so the dropped `Slot`
    /// releases capacity.
    pub fn take_release(&mut self) -> Option<SlotRelease> {
        self.on_release.take()
    }
}

impl std::fmt::Debug for Slot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Slot")
            .field("runner_id", &self.runner_id)
            .field("has_release", &self.on_release.is_some())
            .finish()
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        if let Some(release) = self.on_release.take() {
            release();
        }
    }
}

/// Categories the Claude Code adapter can extract from runtime output.
/// `Other` carries the verbatim adapter-supplied label so future
/// quota names do not require enum churn here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RateLimitKind {
    FiveHourWindow,
    WeeklyQuota,
    TokenQuota,
    Other(String),
}

/// Why a synchronous slot acquisition refused.
///
/// Shapes the three pre-spawn outcomes the pool must distinguish:
/// concurrency exhaustion (try another runner), rate-limit cooldown
/// (defer; the adapter has already recorded internal state), and
/// backend health failure (report).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum RunnerUnavailable {
    #[error("runner at concurrency limit")]
    AtConcurrencyLimit,
    #[error("runner rate limited (kind={kind:?}, until={until:?})")]
    RateLimited {
        until: Option<DateTime<Utc>>,
        kind: RateLimitKind,
    },
    #[error("runner unhealthy: {reason}")]
    Unhealthy { reason: String },
}

/// Why a `spawn` call rejected the request *after* a slot was acquired
/// but *before* the agent process started.
///
/// `RateLimitedAtSpawn` is the spawn-time dual of
/// [`RunnerUnavailable::RateLimited`]: the runner has already updated
/// its own cooldown state and the pool defers without moving retry
/// counters. `Other` carries unexpected adapter errors verbatim so
/// callers can log them without flattening the failure mode.
#[derive(Debug, Error)]
pub enum SpawnError {
    #[error("rate limited at spawn (kind={kind:?}, until={until:?})")]
    RateLimitedAtSpawn {
        until: Option<DateTime<Utc>>,
        kind: RateLimitKind,
    },
    #[error("spawn failed: {0}")]
    Other(#[source] anyhow::Error),
}

/// Termination request the pool issues through [`AgentHandle`] when a
/// stall timeout fires or shutdown begins. The handle is responsible
/// for translating this into the underlying process signal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KillSignal {
    Terminate,
    Kill,
}

/// Adapter-defined exit status returned through [`AgentExit`].
///
/// Cupola does not use `std::process::ExitStatus` directly so test
/// doubles can fabricate exits without spawning a real process. Unix
/// signal exits surface through `Signal`; non-Unix backends report
/// only `Code`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentExitStatus {
    Code(i32),
    Signal(i32),
}

impl AgentExitStatus {
    pub fn success(&self) -> bool {
        matches!(self, Self::Code(0))
    }
}

/// Post-spawn rate-limit detection result delivered through
/// [`AgentExit::rate_limit`]. Resolve marks the run
/// `Failed + is_stale=true` and does not move retry counters when this
/// is `Some(...)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RateLimitHit {
    pub kind: RateLimitKind,
    pub until: Option<DateTime<Utc>>,
}

/// What the runner observed when the agent process finished. The
/// adapter has already drained stdout/stderr, written per-run logs,
/// and accumulated structured output before returning this struct.
#[derive(Debug)]
pub struct AgentExit {
    pub exit_status: AgentExitStatus,
    /// Authoritative session id observed from runtime output / exit
    /// handling. Persisted in `process_runs.session_id` so future
    /// business logic can pass it back via `SessionMode::Continue`.
    pub final_session_id: Option<SessionId>,
    /// `Some` when the adapter detected a rate-limit signal during
    /// the run. Resolve treats this as adapter-internal cooldown
    /// state, not a workflow failure.
    pub rate_limit: Option<RateLimitHit>,
    /// Strongly-typed agent output the adapter parsed from runtime
    /// output. `Some` on a clean exit when parsing succeeded; `None`
    /// when the exit failed or the adapter could not produce a valid
    /// `ParsedOutput`. Per `docs/architecture/agent-runner.md` the
    /// adapter "accumulates structured output for `wait()`" and
    /// surfaces it here; Resolve persists it verbatim into
    /// `process_runs.parsed_output` on the success path (T5.5). The
    /// parse-failure branch (T5.6) translates `None` into a `Failed`
    /// row with a parse-related `error_message`.
    pub parsed_output: Option<ParsedOutput>,
}

/// `cupola doctor` / `cupola start` probe result.
///
/// Per the architecture doc, startup may continue if at least one
/// configured runner reports `ok = true`; failed runners are reported
/// individually.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeReport {
    pub runner_id: String,
    pub ok: bool,
    pub message: Option<String>,
}

/// Live, runner-owned handle to one spawned agent process.
///
/// The trait is intentionally narrow: callers cannot reach the
/// underlying child or its pipes. The adapter drains stdout/stderr
/// internally, keeps a small tail buffer for rate-limit detection, and
/// accumulates structured output for `wait()`.
#[async_trait]
pub trait AgentHandle: Send {
    fn pid(&self) -> u32;
    fn started_at(&self) -> DateTime<Utc>;

    /// Non-consuming exit poll. Returns `Ok(true)` when the underlying
    /// process has exited (a subsequent `wait()` will resolve without
    /// blocking on the child) and `Ok(false)` when the process is still
    /// running. Used by the [`crate::application::spawn_pool::RunnerPool`]
    /// to drain finished entries from `entries` without consuming the
    /// handle prematurely — `wait()` then runs in the Resolve phase to
    /// produce the [`AgentExit`].
    fn try_wait(&mut self) -> Result<bool>;

    /// Ask the underlying process to exit. The pool calls this on
    /// stall timeout and shutdown; the corresponding capacity does
    /// **not** return until [`AgentHandle::wait`] resolves and Resolve
    /// reaps the run.
    async fn request_kill(&mut self, signal: KillSignal) -> Result<()>;

    /// Block until the process exits, then return the observed
    /// [`AgentExit`]. Consumes the handle so the lease lifetime
    /// terminates exactly once.
    async fn wait(self: Box<Self>) -> Result<AgentExit>;
}

/// Outbound port for one configured runner backend.
///
/// Implementations carry their own concurrency cap, rate-limit
/// cooldown, and health state. The pool composes multiple
/// `AgentRunner`s without owning any of that state itself.
#[async_trait]
pub trait AgentRunner: Send + Sync {
    /// Stable id used in logs, `ProbeReport.runner_id`, and (in T5.3)
    /// to reject foreign slots at spawn time.
    fn id(&self) -> &str;

    /// Synchronous slot acquisition. The folded answer to "can you
    /// take a job right now?" — concurrency, cooldown, and health.
    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable>;

    /// Consume the lease and start the agent process. Rate-limited
    /// refusals at this stage surface as
    /// [`SpawnError::RateLimitedAtSpawn`]; the adapter has already
    /// recorded its cooldown by the time this returns.
    async fn spawn(
        &self,
        slot: Slot,
        req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError>;

    /// `cupola doctor` / `cupola start` probe. The minimal Claude Code
    /// implementation runs `claude --version`.
    async fn probe(&self) -> Result<ProbeReport>;

    /// Record a post-spawn rate-limit hit so subsequent
    /// [`AgentRunner::try_acquire_slot`] calls refuse with
    /// [`RunnerUnavailable::RateLimited`] until the cooldown elapses.
    ///
    /// Called by the pool reap path when an [`AgentExit::rate_limit`] is
    /// surfaced (path 3 of the rate-limit contract in
    /// `docs/architecture/agent-runner.md`). The default no-op keeps
    /// non-Claude fakes opted out — only adapters that track a real
    /// cooldown need to override.
    fn record_rate_limit(&self, _kind: RateLimitKind, _until: Option<DateTime<Utc>>) {}
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn skill_name_as_str_matches_doc_vocabulary() {
        // The architecture doc's skill table uses these exact strings;
        // an unintended rename here would silently break command-file
        // routing for one skill while leaving the others working.
        assert_eq!(SkillName::Design.as_str(), "design");
        assert_eq!(SkillName::Impl.as_str(), "impl");
        assert_eq!(SkillName::DesignFix.as_str(), "design-fix");
        assert_eq!(SkillName::ImplFix.as_str(), "impl-fix");
        assert_eq!(SkillName::Steering.as_str(), "steering");
    }

    /// Issue #264: only the PR-draft skills request the structured
    /// `{pr_title, pr_body}` schema; the others must stay schema-less so
    /// their own output contracts are not constrained. The schema must
    /// also be valid JSON declaring both required fields.
    #[test]
    fn structured_output_schema_only_for_pr_draft_skills() {
        for skill in [SkillName::Design, SkillName::Impl] {
            let Some(schema) = skill.structured_output_schema() else {
                panic!("PR-draft skill {skill} must request a schema");
            };
            let parsed: serde_json::Value = match serde_json::from_str(schema) {
                Ok(v) => v,
                Err(e) => panic!("schema must be valid JSON: {e}"),
            };
            let Some(required) = parsed.get("required").and_then(|v| v.as_array()) else {
                panic!("schema must declare required fields");
            };
            assert!(required.iter().any(|v| v == "pr_title"));
            assert!(required.iter().any(|v| v == "pr_body"));
        }
        for skill in [
            SkillName::DesignFix,
            SkillName::ImplFix,
            SkillName::Steering,
        ] {
            assert!(
                skill.structured_output_schema().is_none(),
                "{skill} must not request a PR-draft schema",
            );
        }
    }

    /// Issue #266: only the spec skills (`Design` / `Impl`) take the
    /// feature name as `$1`; the fix skills use `$1` for the phase and
    /// `Steering` takes no argument, so none of them consume it.
    #[test]
    fn takes_feature_name_arg_only_for_spec_skills() {
        assert!(SkillName::Design.takes_feature_name_arg());
        assert!(SkillName::Impl.takes_feature_name_arg());
        assert!(!SkillName::DesignFix.takes_feature_name_arg());
        assert!(!SkillName::ImplFix.takes_feature_name_arg());
        assert!(!SkillName::Steering.takes_feature_name_arg());
    }

    #[test]
    fn agent_exit_status_success_only_for_code_zero() {
        assert!(AgentExitStatus::Code(0).success());
        assert!(!AgentExitStatus::Code(1).success());
        assert!(!AgentExitStatus::Signal(9).success());
    }

    // `Slot::for_runner` round-trip is covered by the integration test
    // `tests/agent_runner_port.rs::happy_path_round_trip_pins_every_trait_method`,
    // which asserts the runner-id stamp through the real trait surface.
    // A unit-level duplicate would need a stub `AgentRunner` impl with
    // async-trait scaffolding for one assertion, so it is left to the
    // integration test that already exercises it end-to-end.
}
