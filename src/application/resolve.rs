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
//! T5.5 landed the smallest viable end of that flow: given one
//! admitted `Running` `ProcessRun` and the live [`AgentHandle`] the
//! spawn-pool admission returned, await the handle and persist `state
//! = Succeeded` + `parsed_output` when the agent reports a clean
//! exit. T5.6 closes the adjacent parse-failure branch: a clean exit
//! whose adapter could not produce a typed `ParsedOutput` becomes a
//! `Failed` row with a parse-related `error_message`.
//!
//! ## Out of scope here
//!
//! Each remaining branch has a dedicated future slice; folding them
//! in now would couple this slice to a write surface (the stale
//! guard's combined update, the post-spawn rate-limit's `is_stale =
//! true` flag) the failing test does not exercise:
//!
//! - **T5.7 — stale guard.** The `registered_state != current_state`
//!   check that drops `parsed_output` and marks `is_stale = true` is
//!   T5.7's territory. T5.5's primary test ensures `is_stale = false`
//!   on the success branch; T5.6's primary test pins the same on the
//!   parse-failure branch.
//! - **Non-zero exit handling.** Exit codes outside `Code(0)` flow
//!   into the same `mark_failed` write that T5.6 wires up, but the
//!   error-message shape and the test surface that pin it down
//!   belong to a later slice. Until that slice lands, the resolver
//!   continues to refuse the branch with an `Err` so a regression
//!   cannot silently re-route through the success path.
//! - **Post-spawn rate-limit handling.** `AgentExit.rate_limit =
//!   Some(_)` requires the `Failed + is_stale=true` combined write
//!   that lives with the rate-limit slice. The resolver continues to
//!   refuse this branch for the same reason.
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

    // Non-zero exit handling reuses T5.6's `mark_failed` write but the
    // error-message shape and the failing test that pins it belong to a
    // later slice. Surfacing the observed exit status keeps the test
    // expectations honest while that slice is still pending — a
    // regression that re-routed a non-zero exit through `mark_succeeded`
    // would still fail loudly here.
    if !exit.exit_status.success() {
        return Err(anyhow!(
            "non-zero exit handling is owned by a later slice (Failed path); \
             ProcessRun id={run_id} reported {:?}",
            exit.exit_status,
        ));
    }

    // `parsed_output = None` on a clean exit means the adapter could
    // not produce a typed `ParsedOutput`. Per
    // `docs/architecture/agent-runner.md` and `docs/architecture/
    // polling-loop.md`, parse failure is an ordinary `Failed` run that
    // consumes retry budget — there is no fallback that converts it
    // into synthetic success output. The error-message phrasing is
    // intentionally short and substring-stable (`parse failure`) so
    // log scans and downstream surfaces can route on it without
    // depending on the exact wording. The final session id (when the
    // adapter surfaced one) is still propagated so a future
    // `Continue` retry can resume the same session.
    let Some(parsed) = exit.parsed_output else {
        repo.mark_failed(
            run_id,
            "parse failure: agent exited cleanly but adapter surfaced no ParsedOutput",
            exit.final_session_id.as_deref(),
        )
        .with_context(|| format!("persisting Failed (parse failure) for ProcessRun id={run_id}"))?;
        return Ok(());
    };

    repo.mark_succeeded(run_id, &parsed, exit.final_session_id.as_deref())
        .with_context(|| format!("persisting Succeeded for ProcessRun id={run_id}"))?;

    Ok(())
}
