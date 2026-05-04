//! Spawn pool admission path.
//!
//! Authoritative for: the success-path slice of the Runner pool
//! admission pseudocode in `docs/architecture/polling-loop.md`:
//!
//! ```text
//! for runner in runners by priority:
//!     if runner.try_acquire_slot() succeeds:
//!         try runner.spawn(...)
//!         on success: INSERT ProcessRun, register handle
//!         on rate-limit refusal: cache cooldown, try next runner or defer
//!         on sync failure: INSERT failed ProcessRun
//!         return
//! defer
//! ```
//!
//! T5.4 lands the smallest viable slice of that flow:
//!
//! - the **success path**: acquire a slot, consume it via `spawn`, and
//!   INSERT a `Running` `ProcessRun` whose `kind` / `issue_id` / `causes`
//!   mirror the `SpawnAction::Process` payload. The live `AgentHandle`
//!   is returned to the caller (in production, the pool stores it in
//!   `entries`; here, the caller decides).
//! - the **defer path** when every runner refuses with a refusal kind
//!   that does not consume retry budget — `AtConcurrencyLimit`,
//!   `RateLimited`, `Unhealthy`, or `RateLimitedAtSpawn`. No row is
//!   inserted and the caller observes [`AdmissionOutcome::Deferred`].
//!
//! Out of scope here:
//!
//! - the "INSERT failed ProcessRun" branch on `SpawnError::Other`.
//!   That path needs a `mark_failed` write surface owned by Resolve
//!   (T5.5/T5.6); folding it in now would couple admission to a
//!   repository method whose owner is a later slice. For T5.4
//!   `SpawnError::Other` propagates as an `Err` so callers see the real
//!   adapter error and the test exists to pin it once that surface
//!   lands.
//! - the deferred `pid` / `session_id` writes after spawn (per
//!   `docs/architecture/metadata.md`). Those are owned by a follow-up
//!   slice; T5.4's row writes admission-time defaults only.
//! - stall detection and `entries` tracking. The pool struct that owns
//!   live handles for stall detection lands when its consumer (T5.7,
//!   shutdown, startup recovery) is implemented; admitting a single
//!   spawn is an isolated function until then.
//!
//! ## Why a free function and not a `RunnerPool` struct
//!
//! `docs/architecture/polling-loop.md` describes a `RunnerPool` struct
//! that owns both `runners` and `entries`. T5.4 needs only the
//! admission half; the entries half is meaningful only once a stall
//! detector / Resolve pass actually scans live handles. A struct shell
//! with one method is more code than the slice's primary test
//! exercises, so admission is a free function for now and the struct
//! arrives with the slice that needs `entries`.

use std::path::PathBuf;

use anyhow::{Context, Result};

use crate::application::port::agent_runner::{
    AgentHandle, AgentRequest, AgentRunner, InputBundle, RunnerUnavailable, SkillName, SpawnError,
};
use crate::application::port::process_run_repository::ProcessRunRepository;
use crate::domain::decision::SpawnAction;
use crate::domain::process_run::{NewProcessRun, ProcessRunKind};

/// Per-issue execution context Decide does not carry on `SpawnAction`.
///
/// The architecture doc keeps `SpawnAction::Process` minimal so Decide
/// stays a pure function over `(prev_issue, snapshot, config)`.
/// Filesystem-derived bits — worktree path, materialised input bundle,
/// configured language / model — are gathered at Execute time and
/// handed to admission through this struct.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdmissionContext {
    /// FK target for the `ProcessRun.issue_id` column. Must reference
    /// an existing `issues.id` — the `process_runs.issue_id REFERENCES
    /// issues(id)` constraint rejects orphans at INSERT time.
    pub issue_id: i64,
    /// Per `docs/architecture/decision.md`, Execute reads
    /// `Issue.worktree_path` and forwards it to the runner. Admission
    /// does not validate the path itself; the runner adapter is
    /// responsible for materialising inputs and pointing the agent at
    /// it.
    pub worktree: PathBuf,
    /// Configured `language` from `cupola.toml`. Travels through to
    /// `AgentRequest.language` so the agent uses the right locale for
    /// generated text.
    pub language: String,
    /// MVP autospawns always pass `Some("claude-sonnet-4-6")`. The
    /// optional shape is kept on the request to stay aligned with the
    /// runner port — see the `model` field comment on
    /// [`AgentRequest`].
    pub model: Option<String>,
    /// Pre-materialised input files for the runner. The application
    /// layer builds this bundle from the persisted Issue / trusted-
    /// review snapshots before calling admission; the runner adapter is
    /// responsible for writing it under `{worktree}/.cupola/inputs/`.
    pub inputs: InputBundle,
}

/// Successful admission. The DB row is in `state = Running` and the
/// caller now owns the live [`AgentHandle`] for the rest of the lease
/// lifetime (until reap by Resolve or forced kill on shutdown).
pub struct AdmittedSpawn {
    pub run_id: i64,
    pub handle: Box<dyn AgentHandle>,
}

impl std::fmt::Debug for AdmittedSpawn {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AdmittedSpawn")
            .field("run_id", &self.run_id)
            .field("handle.pid", &self.handle.pid())
            .field("handle.started_at", &self.handle.started_at())
            .finish()
    }
}

/// Why admission deferred this cycle (no row inserted, retry counters
/// untouched).
///
/// Per `docs/architecture/polling-loop.md`, defer is a *capacity block*,
/// not a workflow failure: the same spawn decision will be reconsidered
/// next cycle. The variant set is `#[non_exhaustive]` so a future
/// finer-grained reason (separate `RateLimited` / `Unhealthy` defer
/// reasons, for example) can be added without breaking external
/// `match`es.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum DeferReason {
    /// Every configured runner refused the slot/spawn for a reason
    /// that does not consume retry budget (`AtConcurrencyLimit`,
    /// `RateLimited`, `Unhealthy`, `RateLimitedAtSpawn`).
    NoRunnerAvailable,
}

/// Outcome of one admission attempt for a single `SpawnAction::Process`.
#[derive(Debug)]
pub enum AdmissionOutcome {
    Admitted(AdmittedSpawn),
    Deferred(DeferReason),
}

/// Convert a [`SpawnAction::Process`] into a live `ProcessRun`.
///
/// Iterates `runners` in slice order. The first runner whose
/// `try_acquire_slot` succeeds and whose `spawn` returns `Ok` claims
/// the action: a `Running` `ProcessRun` row is inserted via `repo` and
/// the live `AgentHandle` is returned in [`AdmittedSpawn`].
///
/// If every runner refuses with a non-retry-consuming reason
/// (`AtConcurrencyLimit`, `RateLimited`, `Unhealthy`,
/// `RateLimitedAtSpawn`), the function returns
/// [`AdmissionOutcome::Deferred`] without touching the DB. A
/// `SpawnError::Other` propagates as an `Err` — the "INSERT failed
/// ProcessRun" branch lands with the Resolve slice that introduces
/// `mark_failed`.
///
/// Slot-lease lifetime per `docs/architecture/agent-runner.md`:
///
/// - on success, `spawn` consumes the lease and the spawned handle
///   carries the capacity-return callback until reap.
/// - on `SpawnError::RateLimitedAtSpawn`, the adapter leaves the
///   capacity-return callback inside the consumed `Slot` (per
///   `Slot::take_release` docs: refusal branches do not pull the
///   callback out), so the `Slot`'s `Drop` fires the release and
///   capacity returns immediately.
/// - on the pre-spawn next-runner-refusal path, the slot was never
///   consumed: the lease's `Drop` returns capacity for that runner
///   before we move on.
pub async fn admit_spawn(
    repo: &dyn ProcessRunRepository,
    runners: &[Box<dyn AgentRunner>],
    ctx: AdmissionContext,
    action: SpawnAction,
) -> Result<AdmissionOutcome> {
    // Exhaustive destructuring — `SpawnAction` is `#[non_exhaustive]`
    // for external crates only, so the in-crate match below stays a
    // hard compile error if a future variant lands without an admission
    // path. That's the compile-time push the multi-variant slice
    // (`docs/tasks.md` Slice 5+) needs.
    let SpawnAction::Process {
        kind,
        causes,
        session,
    } = action;

    let request = AgentRequest {
        skill: skill_for_kind(kind),
        worktree: ctx.worktree,
        inputs: ctx.inputs,
        model: ctx.model,
        session,
        language: ctx.language,
    };

    for runner in runners {
        let slot = match runner.try_acquire_slot() {
            Ok(slot) => slot,
            // None of these refusal kinds consume retry budget — they
            // signal capacity / health that another runner may not
            // share, so try the next runner. If every runner refuses,
            // the loop falls through to the deferred return below.
            Err(RunnerUnavailable::AtConcurrencyLimit)
            | Err(RunnerUnavailable::RateLimited { .. })
            | Err(RunnerUnavailable::Unhealthy { .. }) => continue,
        };

        // Cloning the request per attempt keeps each runner's `spawn`
        // call independent: a failure on runner A must not move the
        // request out of scope before runner B sees it. The clone is
        // cheap relative to the spawn it precedes (one BTreeMap +
        // small string fields).
        match runner.spawn(slot, request.clone()).await {
            Ok(handle) => {
                // INSERT happens after spawn so a synchronous spawn
                // failure cannot leave a never-reaped `Running` row in
                // the DB. The trade-off is a small window where the
                // handle is live but no row exists yet — if the INSERT
                // itself fails, the handle is dropped here and the
                // lease release fires (the slot's release callback was
                // transferred to the handle on the spawn success
                // branch). The same pattern is what
                // `polling-loop.md`'s pseudocode prescribes.
                let run_id = repo
                    .insert_running(&NewProcessRun {
                        issue_id: ctx.issue_id,
                        kind,
                        causes,
                    })
                    .with_context(|| {
                        format!(
                            "inserting Running ProcessRun for issue_id={} kind={kind} after \
                             successful spawn on runner {:?}",
                            ctx.issue_id,
                            runner.id(),
                        )
                    })?;
                return Ok(AdmissionOutcome::Admitted(AdmittedSpawn { run_id, handle }));
            }
            // Spawn-time rate limit: the adapter has already updated
            // its own cooldown state. Same handling as the pre-spawn
            // refusal — try the next runner; defer if exhausted. No
            // row is inserted and retry counters do not move.
            Err(SpawnError::RateLimitedAtSpawn { .. }) => continue,
            // The "INSERT failed ProcessRun" branch is owned by the
            // slice that lands `mark_failed`. For T5.4, propagate so
            // the caller sees the real adapter error rather than a
            // silently dropped attempt.
            Err(SpawnError::Other(e)) => {
                return Err(e).with_context(|| {
                    format!(
                        "agent runner {:?} returned a synchronous spawn error \
                         for issue_id={} kind={kind}",
                        runner.id(),
                        ctx.issue_id,
                    )
                });
            }
        }
    }

    Ok(AdmissionOutcome::Deferred(DeferReason::NoRunnerAvailable))
}

/// `kind`→`skill` mapping per `docs/architecture/agent-runner.md` and
/// `docs/architecture/decision.md`. There is no `Steering` `kind`
/// because Steering does not run as a `ProcessRun` per the data model;
/// the corresponding `SkillName::Steering` exists only on the runner
/// port for a future operator flow.
const fn skill_for_kind(kind: ProcessRunKind) -> SkillName {
    match kind {
        ProcessRunKind::Design => SkillName::Design,
        ProcessRunKind::DesignFix => SkillName::DesignFix,
        ProcessRunKind::Impl => SkillName::Impl,
        ProcessRunKind::ImplFix => SkillName::ImplFix,
    }
}

#[cfg(test)]
mod tests {
    //! Unit tests cover only what an integration test cannot reach
    //! cleanly — the in-process `kind`→`skill` mapping. The end-to-end
    //! admission flow (slot acquire → spawn → row INSERT) lives in
    //! `tests/spawn_admission.rs` per the issue's "Integration with
    //! fake runner and real DB" primary verification.
    use super::*;

    #[test]
    fn skill_for_kind_matches_architecture_doc() {
        // `docs/architecture/agent-runner.md` ties each `ProcessRunKind`
        // to the named skill file under `.claude/commands/cupola/`. A
        // regression that mapped `DesignFix` to `Design` (or to
        // `Steering`, which has no `kind`) would silently route fix
        // runs through the wrong command file in production.
        assert_eq!(skill_for_kind(ProcessRunKind::Design), SkillName::Design);
        assert_eq!(
            skill_for_kind(ProcessRunKind::DesignFix),
            SkillName::DesignFix
        );
        assert_eq!(skill_for_kind(ProcessRunKind::Impl), SkillName::Impl);
        assert_eq!(skill_for_kind(ProcessRunKind::ImplFix), SkillName::ImplFix);
    }
}
