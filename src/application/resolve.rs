//! Resolve phase of the polling loop.
//!
//! Authoritative for: the **success path slice** of Phase 1 (`Resolve`)
//! in `docs/architecture/polling-loop.md`:
//!
//! ```text
//! for entry in spawn_pool.collect_exited():
//!     persist stdout/stderr to disk
//!     if entry.registered_state != DB.read_issue_state(entry.issue_id):
//!         mark run stale + failed/succeeded, drop parsed_output
//!         continue
//!     if exit carried a known rate-limit signal:
//!         mark run failed + is_stale=true + error_message
//!         continue
//!     if exit failed:
//!         mark run failed + error_message
//!         continue
//!     parse stdout to ParsedOutput
//!     mark run succeeded + parsed_output
//! ```
//!
//! T5.5 lands the smallest viable end of that flow: given one admitted
//! `Running` `ProcessRun` and the live [`AgentHandle`] the spawn-pool
//! admission returned, await the handle and persist `state =
//! Succeeded` + `parsed_output` when the agent reports a clean exit.
//!
//! ## Out of scope here
//!
//! Each branch below has a dedicated future slice; folding them in now
//! would couple this slice to a write surface (`mark_failed`, the
//! stale guard's combined update) the failing test does not exercise:
//!
//! - **T5.6 — parse-failure path.** `AgentExit.parsed_output = None`
//!   means the adapter could not produce a typed `ParsedOutput`; T5.6
//!   will translate that into a `Failed` row with a parse-related
//!   `error_message`. Until then, the resolver propagates an `Err` so
//!   a missing parse cannot land as a pretend-succeeded row.
//! - **T5.7 — stale guard.** The `registered_state != current_state`
//!   check that drops `parsed_output` and marks `is_stale = true` is
//!   T5.7's territory. T5.5's primary test ensures `is_stale = false`
//!   on the success branch.
//! - **Non-zero exit handling.** Exit codes outside `Code(0)` and
//!   post-spawn rate-limit hits (`AgentExit.rate_limit = Some(_)`)
//!   feed into the `Failed` paths owned by T5.6 / the rate-limit
//!   slice. The resolver guards each unhandled branch with an `Err`
//!   today so a regression cannot silently re-route through the
//!   success path.
//!
//! ## Why a free function and not a `Resolver` struct
//!
//! `polling-loop.md`'s pseudocode shows the daemon iterating
//! `spawn_pool.collect_exited()` and dispatching each entry through a
//! resolver. The pool's collection mechanism (live-handle iteration,
//! `try_wait`-style polling) lands with the slice that introduces a
//! struct shell over `RunnerPool.entries` and stall detection — none
//! of that is required to satisfy T5.5's primary test. A free function
//! taking `(repo, run_id, handle)` is the smallest surface area the
//! test can drive end-to-end; the struct grows in alongside the slice
//! that needs it.

use anyhow::{Context, Result, anyhow};

use crate::application::port::agent_runner::AgentHandle;
use crate::application::port::process_run_repository::ProcessRunRepository;

/// Reap one exited spawn and persist Succeeded + parsed_output.
///
/// Awaits `handle.wait()` to observe the [`AgentExit`], then on the
/// clean-exit / parsed-output success branch updates the
/// `process_runs` row identified by `run_id` to terminal `Succeeded`
/// state. The handle is consumed because reap is the lease's end —
/// per `docs/architecture/agent-runner.md`, capacity returns through
/// the spawned handle's Drop after `wait()` resolves.
///
/// See the module-level docs for which branches are deliberately not
/// handled here. Each unhandled branch returns `Err(...)` so a future
/// slice that lands its owning logic adds a positive arm rather than
/// peeling away a silent fall-through.
///
/// [`AgentExit`]: crate::application::port::agent_runner::AgentExit
pub async fn resolve_exited_run(
    repo: &dyn ProcessRunRepository,
    run_id: i64,
    handle: Box<dyn AgentHandle>,
) -> Result<()> {
    let exit = handle
        .wait()
        .await
        .with_context(|| format!("waiting on AgentHandle for ProcessRun id={run_id}"))?;

    // Post-spawn rate-limit detection (`AgentExit.rate_limit = Some`)
    // is its own slice: per `polling-loop.md` the run is marked
    // `Failed + is_stale=true` and retry counters do not move. Until
    // that slice lands, refuse to silently re-route through the
    // success path.
    if exit.rate_limit.is_some() {
        return Err(anyhow!(
            "post-spawn rate-limit handling is owned by a later slice; \
             AgentExit carried rate_limit for ProcessRun id={run_id}"
        ));
    }

    // Non-zero exit handling lands with T5.6's `Failed + error_message`
    // surface. Surfacing the observed exit status keeps the test
    // expectations honest while that slice is still pending.
    if !exit.exit_status.success() {
        return Err(anyhow!(
            "non-zero exit handling is owned by T5.6+ (Failed path); \
             ProcessRun id={run_id} reported {:?}",
            exit.exit_status,
        ));
    }

    // `parsed_output = None` on a clean exit means the adapter could
    // not produce a typed `ParsedOutput`. T5.6 turns that into a
    // `Failed` row with a parse-related `error_message`; until then,
    // refuse rather than persist a half-empty success.
    let parsed = exit.parsed_output.ok_or_else(|| {
        anyhow!(
            "parse-failure handling is owned by T5.6; ProcessRun id={run_id} \
             reported a clean exit but the adapter surfaced no ParsedOutput"
        )
    })?;

    repo.mark_succeeded(run_id, &parsed, exit.final_session_id.as_deref())
        .with_context(|| format!("persisting Succeeded for ProcessRun id={run_id}"))?;

    Ok(())
}
