//! Resolve phase of the polling loop.
//!
//! Authoritative for: the **success path slice** of Phase 1 (`Resolve`)
//! in `docs/architecture/polling-loop.md`:
//!
//! ```text
//! for entry in spawn_pool.collect_exited():
//!     persist stdout/stderr to disk
//!     if entry.registered_state != DB.read_issue_state(entry.issue_id):
//!         mark run failed + is_stale=true + error_message, drop parsed_output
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
//! T5.7 closes the stale guard branch: when the issue's persisted
//! `state` changed between admission (`registered_state`) and reap
//! (`current_state`), the row flips `Failed + is_stale = true` and the
//! agent's output is discarded. The comparison is performed before the
//! existing branches so a state-mismatched run never reaches the
//! success / parse-failure write surfaces and leaks workflow-affecting
//! output.
//!
//! Issue #121 closes the two remaining branches that previously
//! returned `Err(...)` as a deliberate guard against silent
//! fall-through:
//!
//! - **Post-spawn rate-limit handling.** `AgentExit.rate_limit =
//!   Some(_)` triggers two writes in order: first
//!   [`crate::application::port::agent_runner::AgentRunner::record_rate_limit`]
//!   updates the runner-local cooldown so the next cycle's admission
//!   defers (option B per `docs/architecture/agent-runner.md` "Three
//!   paths, one outcome"); then `mark_stale` flips the row
//!   `Failed + is_stale = true` so retry counters do not move and the
//!   run is excluded from `consecutive_failures` accounting.
//!   Rate-limit is a per-runner cooldown signal, not a workflow
//!   failure.
//! - **Non-zero exit handling.** Exit codes outside `Code(0)` flow
//!   into the same `mark_failed` write T5.6 wires up, with an
//!   error-message that names the observed status (`code=N` or
//!   `signal=N` on Unix) so log scans can route on the substring.
//!
//! ## Out of scope here
//!
//! - **Reading `current_state` from the live DB.** Per
//!   `polling-loop.md`'s pseudocode the polling daemon does
//!   `DB.read_issue_state(entry.issue_id)` immediately before calling
//!   the resolver. The resolver itself takes both states as parameters
//!   so it stays unaware of the issue read path; the slice that wires
//!   Resolve into the daemon's loop is responsible for reading the live
//!   state and threading it through.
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

use anyhow::{Context, Result};

use crate::application::port::agent_runner::{
    AgentExitStatus, AgentHandle, AgentRunner, RateLimitKind,
};
use crate::application::port::process_run_repository::ProcessRunRepository;
use crate::domain::state::State;

/// Reap one exited spawn and persist its terminal state.
///
/// Awaits `handle.wait()` to observe the [`AgentExit`], then routes
/// through one of:
///
/// - **stale guard**: when `registered_state != current_state`, flips
///   the row `Failed + is_stale = true` and discards `parsed_output`
///   regardless of the exit envelope. Runs before any other branch so a
///   state-mismatched run cannot leak workflow-affecting output.
/// - **success**: clean `Code(0)` exit + parsed output → `Succeeded`.
/// - **parse failure**: clean exit but no parsed output → `Failed` with
///   a parse-related `error_message`.
///
/// The handle is consumed because reap is the lease's end — per
/// `docs/architecture/agent-runner.md`, capacity returns through the
/// spawned handle's Drop after `wait()` resolves.
///
/// `registered_state` is the issue's `state` at admission time (carried
/// on the spawn-pool entry by future slices). `current_state` is the
/// issue's live `state` read from the DB immediately before this call —
/// see the module-level "Out of scope" notes for why the resolver does
/// not perform that read itself.
///
/// See the module-level docs for which branches are deliberately not
/// handled here. Each unhandled branch returns `Err(...)` so a future
/// slice that lands its owning logic adds a positive arm rather than
/// peeling away a silent fall-through.
///
/// [`AgentExit`]: crate::application::port::agent_runner::AgentExit
pub async fn resolve_exited_run(
    repo: &dyn ProcessRunRepository,
    runner: &dyn AgentRunner,
    run_id: i64,
    registered_state: State,
    current_state: State,
    handle: Box<dyn AgentHandle>,
) -> Result<()> {
    let exit = handle
        .wait()
        .await
        .with_context(|| format!("waiting on AgentHandle for ProcessRun id={run_id}"))?;

    // Stale guard runs first. Per `polling-loop.md` Phase 1 pseudocode
    // the comparison happens immediately after `collect_exited()` and
    // short-circuits the rest of the resolve flow. The agent-surfaced
    // `parsed_output` is intentionally not threaded through to
    // `mark_stale` — the contract is *discard*, and `mark_stale` writes
    // `parsed_output = NULL` so there is no path by which the dropped
    // payload can resurface. `final_session_id` is still propagated
    // because a future `Continue` retry needs the authoritative session
    // id even when the run that produced it was discarded.
    //
    // The stale-guard error message is intentionally substring-stable
    // (`stale guard`) so log scans and downstream surfaces can route on
    // it without depending on the exact wording, mirroring the
    // `parse failure` substring T5.6 established.
    if registered_state != current_state {
        let error_message = format!(
            "stale guard: registered_state {registered_state} != current_state {current_state}"
        );
        repo.mark_stale(run_id, &error_message, exit.final_session_id.as_deref())
            .with_context(|| format!("persisting stale Failed for ProcessRun id={run_id}"))?;
        return Ok(());
    }

    // Post-spawn rate-limit detection. Per option B of
    // `docs/architecture/agent-runner.md` "Three paths, one outcome"
    // path 3, the pool reap is what wires `AgentExit.rate_limit` back
    // into the runner-local cooldown — Resolve calls
    // `AgentRunner::record_rate_limit` via the `SpawnEntry`'s runner
    // reference *before* persisting the terminal row, so the cooldown
    // is in place even if the mark_stale write fails. The matching DB
    // write per `docs/architecture/polling-loop.md` is
    // `Failed + is_stale = true` so the row is excluded from
    // `consecutive_failures` accounting and retry counters do not move.
    //
    // The error-message phrasing is intentionally substring-stable
    // (`rate limited:`) so log scans and downstream surfaces can route
    // on it without depending on the exact wording, mirroring the
    // `parse failure` and `stale guard` substrings the neighbouring
    // branches established.
    // Borrow the option rather than destructuring it by value so the
    // surrounding `exit` stays fully usable for the non-zero-exit and
    // parse-failure branches below — a future refactor that drops the
    // early `return` here should not have to revisit ownership.
    if let Some(hit) = exit.rate_limit.as_ref() {
        // Record the runner-local cooldown BEFORE persisting the row
        // so the next cycle's admission sees the cooldown even if
        // `mark_stale` returns an error and the row stays Running
        // until shutdown reaps it. Without this call the
        // runner-local cooldown stays `None` and the next admission
        // would happily re-admit against the same backend and
        // immediately hit the same 429.
        runner.record_rate_limit(hit.kind.clone(), hit.until);
        let error_message = format!("rate limited: {}", rate_limit_label(&hit.kind));
        repo.mark_stale(run_id, &error_message, exit.final_session_id.as_deref())
            .with_context(|| {
                format!("persisting rate-limited Failed for ProcessRun id={run_id}")
            })?;
        return Ok(());
    }

    // Non-zero exit reuses T5.6's `mark_failed` write surface; per
    // `docs/architecture/metadata.md` it lands as `Failed + is_stale =
    // false` (retry budget is consumed). The error-message shape names
    // the observed status — `code=N` for normal exits, `signal=N` for
    // Unix signal terminations — so a future operator scanning logs can
    // distinguish a child that exited with a recognisable code from one
    // killed by a signal (e.g. SIGTERM during shutdown). The
    // `non-zero exit:` substring stays stable so log routing does not
    // depend on the formatted suffix.
    if !exit.exit_status.success() {
        let error_message = format!("non-zero exit: {}", exit_status_label(exit.exit_status));
        repo.mark_failed(run_id, &error_message, exit.final_session_id.as_deref())
            .with_context(|| {
                format!("persisting non-zero exit Failed for ProcessRun id={run_id}")
            })?;
        return Ok(());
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

/// Stable wire form of [`RateLimitKind`] for the rate-limit branch's
/// `error_message`. Kept here rather than on the enum itself because
/// the persisted form is a Resolve-owned concern; the runner port
/// only needs structural equality on the variants. `Other` carries
/// the adapter-supplied label verbatim so transient backend-specific
/// names (e.g. `"server_burst_limit"`) survive into the log line
/// operators read.
fn rate_limit_label(kind: &RateLimitKind) -> String {
    match kind {
        RateLimitKind::FiveHourWindow => "five_hour_window".to_string(),
        RateLimitKind::WeeklyQuota => "weekly_quota".to_string(),
        RateLimitKind::TokenQuota => "token_quota".to_string(),
        RateLimitKind::Other(label) => label.clone(),
    }
}

/// Stable wire form of [`AgentExitStatus`] for the non-zero exit
/// branch's `error_message`. Distinguishing `code=N` from `signal=N`
/// keeps shutdown / stall-kill paths visible in logs without the
/// caller having to reach for `process::ExitStatusExt` after the fact.
fn exit_status_label(status: AgentExitStatus) -> String {
    match status {
        AgentExitStatus::Code(code) => format!("code={code}"),
        AgentExitStatus::Signal(sig) => format!("signal={sig}"),
    }
}
