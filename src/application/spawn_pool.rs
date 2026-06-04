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
//! ## `RunnerPool` (issue #122)
//!
//! [`RunnerPool`] is the struct shell that owns the live `entries`
//! [`AgentHandle`] map alongside the `runners` slice. It wraps the
//! [`admit_spawn`] free function above on the admit path and adds the
//! three lifetime-management surfaces the polling loop needs:
//!
//! - [`RunnerPool::collect_exited`] — drained per cycle by Phase 1
//!   Resolve so terminal `ProcessRun` rows can be persisted.
//! - [`RunnerPool::scan_stalls`] — per cycle, sends `Terminate` to any
//!   entry whose runtime exceeds the configured stall timeout per
//!   `docs/architecture/agent-runner.md` "Stall detection ownership".
//! - [`RunnerPool::shutdown`] — graceful `SIGTERM → wait → SIGKILL` on
//!   every still-live entry, then drained for a final Resolve pass per
//!   `docs/architecture/polling-loop.md` "Graceful shutdown".

use std::cmp::Reverse;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};

use crate::application::port::agent_runner::{
    AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal, RunnerUnavailable, SkillName,
    SpawnError,
};
use crate::application::port::process_run_repository::ProcessRunRepository;
use crate::domain::decision::SpawnAction;
use crate::domain::process_run::{NewProcessRun, ProcessRunKind};
use crate::domain::state::State;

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
    /// Per-issue feature identifier (`issue-{n}`, from
    /// `Issue.feature_name`) forwarded to
    /// [`AgentRequest::feature_name`] so spec skills receive it as their
    /// `$1` positional argument (issue #266). `None` only for callers
    /// that pre-date the field; Execute always populates it.
    pub feature_name: Option<String>,
}

/// Successful admission. The DB row is in `state = Running` and the
/// caller now owns the live [`AgentHandle`] for the rest of the lease
/// lifetime (until reap by Resolve or forced kill on shutdown).
///
/// `runner` carries the admitting runner forward so the pool reap path
/// can call [`AgentRunner::record_rate_limit`] when
/// [`crate::application::port::agent_runner::AgentExit::rate_limit`]
/// surfaces a post-spawn rate-limit hit (path 3 of the rate-limit
/// contract per `docs/architecture/agent-runner.md`).
pub struct AdmittedSpawn {
    pub run_id: i64,
    pub handle: Box<dyn AgentHandle>,
    pub runner: Arc<dyn AgentRunner>,
}

impl std::fmt::Debug for AdmittedSpawn {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AdmittedSpawn")
            .field("run_id", &self.run_id)
            .field("handle.pid", &self.handle.pid())
            .field("handle.started_at", &self.handle.started_at())
            .field("runner.id", &self.runner.id())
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
/// Iterates `runners` in slice order. [`RunnerPool::new`] sorts its
/// runners by `priority` descending (higher value = higher priority,
/// stable tie-break) before handing the slice down, so slice order
/// here *is* priority order — admission picks the first runner whose
/// `try_acquire_slot` succeeds and whose `spawn` returns `Ok`. A
/// `Running` `ProcessRun` row is inserted via `repo` and the live
/// `AgentHandle` is returned in [`AdmittedSpawn`].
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
    runners: &[Arc<dyn AgentRunner>],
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
        feature_name: ctx.feature_name,
    };

    for runner in runners {
        let runner: &Arc<dyn AgentRunner> = runner;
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
                // Immediate `pid` write per `docs/architecture/metadata.md`
                // (`pid SET / Execute / after successful spawn`). Failure
                // is logged but not propagated: `set_pid` is pure
                // observability and a missed write only degrades the
                // `cupola status` per-issue `pid:` cell to `-`. Failing
                // admission here would orphan the live `handle` we have
                // already returned in the success branch below and turn
                // a status-rendering glitch into a cycle-fatal error.
                let pid = handle.pid();
                if let Err(e) = repo.set_pid(run_id, pid) {
                    tracing::warn!(
                        run_id,
                        pid,
                        error = %e,
                        "set_pid failed; status display will be degraded for this run",
                    );
                }
                return Ok(AdmissionOutcome::Admitted(AdmittedSpawn {
                    run_id,
                    handle,
                    runner: Arc::clone(runner),
                }));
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

/// One live spawn the [`RunnerPool`] is tracking. Stored in
/// [`RunnerPool::entries`] keyed on the `process_runs.id` returned by
/// [`admit_spawn`] so Resolve can correlate the reaped handle back to
/// its DB row.
///
/// The fields mirror the inputs Resolve needs to run
/// `resolve_exited_run` end-to-end:
///
/// - `handle` is consumed by `wait()` inside Resolve.
/// - `registered_state` is the `Issue.state` at admission time, which
///   is the stale-guard's "before" half — Resolve compares it to the
///   live `current_state` read from the DB at reap.
/// - `issue_id` is the FK into `issues.id` so the cycle can find the
///   live `current_state` (via [`crate::application::port::issue_repository::IssueRepository::find_state_by_issue_id`])
///   without re-walking the `process_runs` row.
pub struct SpawnEntry {
    pub handle: Box<dyn AgentHandle>,
    pub registered_state: State,
    pub issue_id: i64,
    /// Runner that admitted this entry. Carried through the reap path
    /// so Resolve can call [`AgentRunner::record_rate_limit`] when
    /// [`crate::application::port::agent_runner::AgentExit::rate_limit`]
    /// surfaces a post-spawn rate-limit hit, per path 3 of the
    /// rate-limit contract in `docs/architecture/agent-runner.md`.
    pub runner: Arc<dyn AgentRunner>,
}

impl std::fmt::Debug for SpawnEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SpawnEntry")
            .field("handle.pid", &self.handle.pid())
            .field("handle.started_at", &self.handle.started_at())
            .field("registered_state", &self.registered_state)
            .field("issue_id", &self.issue_id)
            .field("runner.id", &self.runner.id())
            .finish()
    }
}

/// Composition root for the application's coding-agent runners.
///
/// Owns the live [`AgentHandle`] map alongside the configured
/// `runners`, so the polling loop has a single object that can be
/// asked to:
///
/// - [`Self::admit`]: convert a `SpawnAction::Process` into a live
///   `Running` `ProcessRun` row + tracked entry, wrapping
///   [`admit_spawn`] above.
/// - [`Self::collect_exited`]: drain entries whose underlying process
///   has exited, ready for Resolve to call `resolve_exited_run` on.
/// - [`Self::scan_stalls`]: send `KillSignal::Terminate` to entries
///   that have been running longer than the configured stall timeout
///   per `docs/architecture/agent-runner.md` "Stall detection
///   ownership". Stall detection is pool-owned, *not* runner-owned;
///   the runner trait deliberately does not expose a stall API.
/// - [`Self::shutdown`]: graceful `SIGTERM → wait → SIGKILL` on every
///   still-live entry, then return them so a final Resolve pass can
///   persist their terminal rows.
///
/// The entries map is keyed on `run_id` (the `process_runs` primary
/// key) so a `(run_id, SpawnEntry)` round-trip survives reaping
/// without per-entry SQL lookups. All methods take `&mut self`
/// because the entries map is mutated on every drain.
pub struct RunnerPool {
    runners: Vec<Arc<dyn AgentRunner>>,
    entries: HashMap<i64, SpawnEntry>,
}

/// A runner paired with its configured `priority` per `cupola.toml`.
///
/// Per R-PL.7 / R-AR.13 the pool admits to runners in descending
/// priority order (higher value = higher priority). The application
/// layer hands the pool runners alongside their declared priority via
/// this struct so [`RunnerPool::new`] can sort once at construction;
/// the runner trait itself stays priority-agnostic.
///
/// Tie-break is the caller's declaration order (stable sort), so a
/// `cupola.toml` listing two runners at `priority = 100` admits to the
/// first-declared one first.
pub struct ConfiguredRunner {
    pub runner: Arc<dyn AgentRunner>,
    pub priority: u32,
}

impl ConfiguredRunner {
    pub fn new(runner: Arc<dyn AgentRunner>, priority: u32) -> Self {
        Self { runner, priority }
    }
}

impl RunnerPool {
    /// Construct a pool over the given runners. The pool starts empty
    /// — entries arrive through [`Self::admit`].
    ///
    /// Runners are sorted by `priority` descending (higher value =
    /// higher priority) with a stable sort, so runners at the same
    /// priority preserve the caller's declaration order. [`admit_spawn`]
    /// walks the sorted slice and picks the first runner whose
    /// `try_acquire_slot()` succeeds, satisfying R-PL.7 / R-AR.13.
    pub fn new(mut configured: Vec<ConfiguredRunner>) -> Self {
        configured.sort_by_key(|c| Reverse(c.priority));
        let runners = configured.into_iter().map(|c| c.runner).collect();
        Self {
            runners,
            entries: HashMap::new(),
        }
    }

    /// Number of in-flight entries currently tracked. Useful for tests
    /// and `cupola status`-shaped surfaces; the production loop relies
    /// on `collect_exited` / `shutdown` to drain instead.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Wraps [`admit_spawn`] with entry tracking. On
    /// [`AdmissionOutcome::Admitted`], the [`AdmittedSpawn::handle`]
    /// is moved into a [`SpawnEntry`] keyed on `run_id`. On
    /// [`AdmissionOutcome::Deferred`], no entry is recorded.
    ///
    /// `registered_state` is captured into the entry so the future
    /// Resolve pass can run the stale-guard comparison without
    /// re-reading the issue row at admission time.
    pub async fn admit(
        &mut self,
        repo: &dyn ProcessRunRepository,
        ctx: AdmissionContext,
        action: SpawnAction,
        registered_state: State,
    ) -> Result<PoolAdmissionOutcome> {
        let issue_id = ctx.issue_id;
        match admit_spawn(repo, &self.runners, ctx, action).await? {
            AdmissionOutcome::Admitted(AdmittedSpawn {
                run_id,
                handle,
                runner,
            }) => {
                let entry = SpawnEntry {
                    handle,
                    registered_state,
                    issue_id,
                    runner,
                };
                let prior = self.entries.insert(run_id, entry);
                debug_assert!(
                    prior.is_none(),
                    "RunnerPool::admit observed a duplicate run_id={run_id}; \
                     ProcessRunRepository::insert_running must mint unique keys"
                );
                Ok(PoolAdmissionOutcome::Admitted(run_id))
            }
            AdmissionOutcome::Deferred(reason) => Ok(PoolAdmissionOutcome::Deferred(reason)),
        }
    }

    /// Drain every entry whose underlying process has exited, leaving
    /// still-running entries in `self.entries`. Returned in ascending
    /// `run_id` order so logs and assertions are deterministic.
    ///
    /// Per `docs/architecture/polling-loop.md`'s Phase 1 pseudocode the
    /// caller (the cycle's Resolve phase) iterates the returned vector
    /// and calls
    /// [`crate::application::resolve::resolve_exited_run`] on each
    /// entry's handle. The pool itself does not call Resolve so the
    /// ordering / failure-isolation policy stays with cycle.rs.
    ///
    /// A handle whose [`AgentHandle::try_wait`] returns `Err` is left
    /// in the pool — draining it would hand a possibly-still-running
    /// handle to Resolve, whose `wait()` could block the cycle
    /// indefinitely. The error is logged at warn level so a regression
    /// in the underlying probe surfaces in daemon logs; if the probe
    /// is permanently broken the entry will be reaped by the
    /// SIGTERM → SIGKILL → drain path in [`Self::shutdown`].
    pub fn collect_exited(&mut self) -> Vec<(i64, SpawnEntry)> {
        let mut exited_ids: Vec<i64> = Vec::new();
        for (run_id, entry) in self.entries.iter_mut() {
            match entry.handle.try_wait() {
                Ok(true) => exited_ids.push(*run_id),
                Ok(false) => {}
                Err(err) => {
                    tracing::warn!(
                        run_id,
                        issue_id = entry.issue_id,
                        pid = entry.handle.pid(),
                        error = %err,
                        "RunnerPool::collect_exited try_wait failed; entry stays in pool until shutdown reaps it",
                    );
                }
            }
        }
        // Sorted output keeps caller-side log lines and test assertions
        // stable regardless of HashMap iteration order.
        exited_ids.sort_unstable();
        let mut out = Vec::with_capacity(exited_ids.len());
        for run_id in exited_ids {
            if let Some(entry) = self.entries.remove(&run_id) {
                out.push((run_id, entry));
            }
        }
        out
    }

    /// `run_id`s of every entry still in the pool, sorted ascending.
    /// Used by the daemon's graceful-shutdown reap (issue #206) to
    /// snapshot the set of in-flight rows that need preemptive
    /// terminal writes before [`Self::shutdown`] runs — without that
    /// snapshot, a `cupola stop` SIGKILL that races the post-drain
    /// resolve loop would leave `state=Running` rows behind in the DB
    /// in violation of the polling-loop "Graceful shutdown" contract.
    ///
    /// Read-only and non-consuming so the caller can iterate the
    /// snapshot and `mark_stale` each row, then hand the same pool
    /// to [`Self::shutdown`] for the actual SIGTERM/SIGKILL dance.
    /// The caller writes one row per id rather than batching: today's
    /// in-flight pool size matches `agent.runners[].max_concurrent`
    /// (typically 1–3), so the per-id loop is well-bounded; if a
    /// future configuration pushes the cap into the dozens, a bulk-
    /// update repo method becomes worthwhile.
    pub fn pending_run_ids(&self) -> Vec<i64> {
        let mut ids: Vec<i64> = self.entries.keys().copied().collect();
        ids.sort_unstable();
        ids
    }

    /// Send [`KillSignal::Terminate`] to every entry whose
    /// `started_at` is older than `stall_timeout` per
    /// `docs/architecture/agent-runner.md` "Stall detection
    /// ownership". Returns the `run_id`s that received a terminate, in
    /// ascending order.
    ///
    /// The entry stays in `self.entries`: capacity does not return
    /// until the underlying process exits and Resolve reaps the row.
    /// A subsequent [`Self::collect_exited`] cycle will drain the
    /// entry once `request_kill(Terminate)` translates into a real
    /// process exit. If the process ignores SIGTERM, the
    /// shutdown-time SIGKILL escalation (or the runner's own Drop
    /// fallback) eventually reaps it.
    pub async fn scan_stalls(&mut self, stall_timeout: Duration) -> Vec<i64> {
        // Capture "now" once so a `started_at` exactly at the boundary
        // is not classified differently across iterations.
        let now = chrono::Utc::now();
        let mut stalled: Vec<i64> = self
            .entries
            .iter()
            .filter(|(_, entry)| {
                let elapsed = now.signed_duration_since(entry.handle.started_at());
                // `to_std` returns `Err` for negative durations (clock
                // skew on the spawn side), which is treated as "not
                // stalled" rather than infinite.
                elapsed.to_std().map(|d| d > stall_timeout).unwrap_or(false)
            })
            .map(|(run_id, _)| *run_id)
            .collect();
        stalled.sort_unstable();

        for run_id in &stalled {
            if let Some(entry) = self.entries.get_mut(run_id) {
                let pid = entry.handle.pid();
                if let Err(err) = entry.handle.request_kill(KillSignal::Terminate).await {
                    tracing::warn!(
                        run_id,
                        issue_id = entry.issue_id,
                        pid,
                        error = %err,
                        "RunnerPool::scan_stalls request_kill(Terminate) failed; entry stays",
                    );
                } else {
                    tracing::info!(
                        run_id,
                        issue_id = entry.issue_id,
                        pid,
                        stall_timeout_secs = stall_timeout.as_secs(),
                        "stall timeout exceeded; sent SIGTERM",
                    );
                }
            }
        }
        stalled
    }

    /// Graceful shutdown: send `SIGTERM` to every still-live entry,
    /// poll for exits up to `timeout`, then `SIGKILL` whatever is
    /// still alive, drain the wait, and return every entry the pool
    /// was tracking. The caller is expected to run a final Resolve
    /// pass over the returned vector so the terminal `ProcessRun` rows
    /// are persisted.
    ///
    /// Per `docs/architecture/polling-loop.md` "Graceful shutdown":
    /// SIGTERM first; if the agent honours it within the timeout the
    /// resulting `AgentExit` carries the agent's natural status. If
    /// the timeout elapses, SIGKILL is sent unconditionally so the
    /// daemon does not leak orphan agent processes. The returned
    /// entries are sorted by `run_id` ascending so the final Resolve
    /// pass and any logs read deterministically.
    ///
    /// The pool is left empty on return: any future `cupola start`
    /// receives a fresh pool from its own bootstrap step.
    pub async fn shutdown(&mut self, timeout: Duration) -> Vec<(i64, SpawnEntry)> {
        // Snapshot keys up front so we can mutate `self.entries` in the
        // loop bodies without holding an iterator borrow across an
        // await.
        let mut run_ids: Vec<i64> = self.entries.keys().copied().collect();
        run_ids.sort_unstable();

        // SIGTERM pass — best-effort, log failures.
        for run_id in &run_ids {
            if let Some(entry) = self.entries.get_mut(run_id) {
                let pid = entry.handle.pid();
                if let Err(err) = entry.handle.request_kill(KillSignal::Terminate).await {
                    tracing::warn!(
                        run_id,
                        issue_id = entry.issue_id,
                        pid,
                        error = %err,
                        "RunnerPool::shutdown SIGTERM failed; will escalate to SIGKILL",
                    );
                }
            }
        }

        // Wait up to `timeout` polling try_wait. The `Instant`-based
        // deadline keeps the wait bounded even if timeouts are short
        // and the polling cadence overshoots. 100 ms matches the
        // session-manager poll cadence in the legacy implementation; tight enough to
        // exit promptly when the agent honours SIGTERM, slack enough
        // to avoid spinning on processes mid-flush.
        let poll_interval = Duration::from_millis(100);
        let deadline = Instant::now() + timeout;
        loop {
            let still_running = run_ids.iter().any(|run_id| {
                self.entries
                    .get_mut(run_id)
                    .map(|entry| match entry.handle.try_wait() {
                        Ok(exited) => !exited,
                        Err(err) => {
                            tracing::warn!(
                                run_id,
                                issue_id = entry.issue_id,
                                pid = entry.handle.pid(),
                                error = %err,
                                "RunnerPool::shutdown try_wait error during SIGTERM wait; treating as still running",
                            );
                            // A broken probe is treated as still
                            // running: the deadline still bounds the
                            // wait, and the SIGKILL escalation pass
                            // below will fire if the probe stays
                            // broken — better than skipping SIGKILL on
                            // a child that is actually alive.
                            true
                        }
                    })
                    .unwrap_or(false)
            });
            if !still_running {
                break;
            }
            if Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(poll_interval).await;
        }

        // SIGKILL escalation for whatever is still running. A
        // try_wait error is treated as "still alive" so a broken
        // probe falls through to SIGKILL rather than being silently
        // skipped — the alternative would let the final-drain `wait()`
        // block on a live child whose exit we never forced.
        for run_id in &run_ids {
            if let Some(entry) = self.entries.get_mut(run_id) {
                let still_alive = match entry.handle.try_wait() {
                    Ok(exited) => !exited,
                    Err(err) => {
                        tracing::warn!(
                            run_id,
                            issue_id = entry.issue_id,
                            pid = entry.handle.pid(),
                            error = %err,
                            "RunnerPool::shutdown try_wait error before SIGKILL; treating as still alive",
                        );
                        true
                    }
                };
                if still_alive {
                    let pid = entry.handle.pid();
                    if let Err(err) = entry.handle.request_kill(KillSignal::Kill).await {
                        tracing::warn!(
                            run_id,
                            issue_id = entry.issue_id,
                            pid,
                            error = %err,
                            "RunnerPool::shutdown SIGKILL failed; entry will still be drained",
                        );
                    } else {
                        tracing::info!(
                            run_id,
                            issue_id = entry.issue_id,
                            pid,
                            "shutdown: sent SIGKILL after SIGTERM grace expired",
                        );
                    }
                }
            }
        }

        // Drain everything. Even entries whose try_wait still says
        // running are removed: the caller's final Resolve pass will
        // call `wait()` which awaits the now-killed child.
        let mut out = Vec::with_capacity(run_ids.len());
        for run_id in run_ids {
            if let Some(entry) = self.entries.remove(&run_id) {
                out.push((run_id, entry));
            }
        }
        out
    }
}

/// Outcome of [`RunnerPool::admit`]. Mirrors [`AdmissionOutcome`] but
/// returns only `run_id` on the admitted branch — the live handle is
/// retained inside the pool's `entries`, not handed back to the caller.
#[derive(Debug)]
pub enum PoolAdmissionOutcome {
    Admitted(i64),
    Deferred(DeferReason),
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
