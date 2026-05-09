//! Polling-loop cycle body — wires the six per-phase functions
//! ([`crate::application::resolve`], [`crate::application::discover`],
//! [`crate::application::collect`], [`crate::domain::decide`],
//! [`crate::application::port::issue_repository::IssueRepository::update_state`],
//! and [`crate::application::execute::execute_decision`]) into one
//! `FnMut() -> impl Future` that the [`polling_loop`] driver consumes.
//!
//! Authoritative for: the **wiring** between
//! `docs/architecture/polling-loop.md`'s "Cycle pseudocode" and the
//! per-phase functions tested in isolation today. Each phase is owned by
//! its own slice; this module's only job is to compose them in the order
//! the pseudocode prescribes and to keep per-issue failure isolation —
//! the polling-loop driver above guarantees per-cycle isolation.
//!
//! ## What this slice owns
//!
//! - **Phase 2 (Discover)** is invoked verbatim: bulk
//!   `tracker.list_open_issues()` plus `discover::insert_new_ready_issues`.
//! - **Phase 3 (Collect)** reuses the open-set from Phase 2 and calls
//!   `collect::build_world_snapshots`.
//! - **Phase 4 (Decide)** is dispatched **inline** by `prev.state`. The
//!   typed dispatcher (`decide(prev, snap, cfg) -> Decision`) lands with
//!   issue #118; until then this module branches on the persisted state
//!   tag and routes to whichever `decide_*` is implemented and reachable
//!   from the still-narrow `KnownIssueRef` projection. The reachable
//!   rows are exactly those whose Decide verdict is independent of the
//!   un-projected `Issue` columns (`worktree_path`, `init_failure_count`,
//!   `feature_name`, `ci_fix_count`):
//!
//!   - `Closed` and `Paused` (decide_closed / decide_paused never read
//!     those fields).
//!   - `Idle` rows whose verdict is fixed by `snap.issue` alone — i.e.
//!     tracker-closed → `Closed`, open + no ready label → stay `Idle`,
//!     and open + ready label + **untrusted** actor → stay `Idle` plus
//!     `RejectUntrustedReadyIssue`.
//!
//!   Every other row — `Idle` trusted-ready (which branches on
//!   `worktree_path` / `init_failure_count`) and the active states
//!   (DesignRunning, *ReviewWaiting, *Fixing, ImplementationRunning,
//!   Completed) — is skipped with a debug log. Forging
//!   `worktree_path=None, init_failure_count=0` defaults to "make the
//!   call land" would misroute initialized issues back through
//!   `InitializeWorkspace` and reset every prior init failure to zero,
//!   so #118's read-projection widen lands as a positive arm rather
//!   than peeling away a silent default.
//! - **Phase 5 (Persist)** is the `IssueRepository::update_state` call
//!   only. Decision.metadata_updates is owned by #118 because the SQL
//!   write surface and the failing tests that pin per-row behaviour live
//!   with it.
//! - **Phase 6 (Execute)** is `execute_decision` only — it dispatches the
//!   `tracker_actions` half. `local_actions` / `spawn` /
//!   `post_processing` / `git_actions` land with their respective slices
//!   (#122 etc.), and dropping any one from the wired chain today must
//!   not silently re-route the tracker_actions path; the explicit
//!   `execute_decision` call surfaces the contract.
//!
//! ## What this slice does **not** own
//!
//! - **Phase 1 (Resolve)** — needs the `RunnerPool` shell that owns live
//!   `AgentHandle` entries to iterate (`pool.collect_exited()`). The pool
//!   lands in #122; this module simply does not call Resolve until then.
//!   The cycle body is still useful: Discover → Collect → Decide →
//!   Persist → Execute exercises the tracker path independently of any
//!   spawn-pool state.
//! - The full `decide(prev, snap, cfg)` dispatcher and the widened
//!   `KnownIssueRef` read path that surfaces every column Decide reads.
//!   #118 owns both; this module's inline state-match is a **compile-time
//!   bridge** that keeps the wired path observably alive without hiding
//!   the missing arms behind a wildcard.
//!
//! ## Why a free function and not an `Orchestrator` struct
//!
//! Mirrors the structural choice in [`crate::application::resolve`] and
//! [`crate::application::spawn_pool`]: the cycle is a single composition
//! step, not a stateful object. The state that *would* live on a struct
//! (the live spawn-pool entries) is owned by the future `RunnerPool`
//! shell #122 introduces, not by the cycle composer. Until then,
//! `CycleDeps` is the smallest dependency carrier the wiring needs and
//! `cycle()` is a free function that takes it.
//!
//! ## Why `CycleDeps` holds owned `Arc<dyn ...>`
//!
//! `polling_loop::run` requires `F: FnMut() -> Fut, Fut: Future<...>` —
//! a single `Fut` type, with no per-call lifetime parameter. To satisfy
//! the trait, each call's future must own its data rather than borrow
//! from the closure environment (the standard `'static` future pattern
//! the polling-loop tests already exercise via `Arc::clone`). Holding
//! the deps as `Arc<dyn Trait>` lets `CycleDeps` derive `Clone` cheaply
//! and the per-cycle closure clone the whole thing into the future
//! without any further wrapping.

use std::collections::HashMap;
use std::sync::Arc;

use anyhow::Result;
use tracing::{debug, info, warn};

use crate::application::collect;
use crate::application::config::Config;
use crate::application::discover;
use crate::application::execute;
use crate::application::port::git_worktree::GitWorktree;
use crate::application::port::issue_repository::IssueRepository;
use crate::application::port::process_run_repository::ProcessRunRepository;
use crate::application::port::tracker::Tracker;
use crate::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository;
use crate::domain::decide::{decide_closed, decide_idle, decide_paused};
use crate::domain::issue::Issue;
use crate::domain::snapshot::{IssueSnapshot, WorldSnapshot};
use crate::domain::state::State;

/// Dependency carrier for one polling-loop cycle.
///
/// Holds owned `Arc<dyn Trait>` references rather than borrowed `&dyn
/// Trait` so the per-cycle closure that polling-loop accepts can clone
/// the carrier into a `'static` future. See the module-level note on
/// "Why `CycleDeps` holds owned `Arc<dyn ...>`" for the polling-loop
/// trait shape that drives this choice.
///
/// The `pool` field promised by the issue's design sketch is intentionally
/// absent: `RunnerPool` is owned by issue #122 and there is nothing for
/// `cycle()` to do with one until that slice introduces it. Adding a stub
/// type now would require choosing an API surface this slice does not
/// exercise; the field arrives with its consumer instead.
#[derive(Clone)]
pub struct CycleDeps {
    pub tracker: Arc<dyn Tracker>,
    pub issue_repo: Arc<dyn IssueRepository>,
    pub process_run_repo: Arc<dyn ProcessRunRepository>,
    pub snapshot_repo: Arc<dyn TrustedReviewSnapshotRepository>,
    pub worktree: Arc<dyn GitWorktree>,
    pub config: Arc<Config>,
}

/// Drive one polling-loop cycle: Discover → Collect → Decide → Persist →
/// Execute, per `docs/architecture/polling-loop.md`.
///
/// Per-issue failures (Persist or Execute) are logged and the cycle moves
/// on to the next issue per the spec's "Failure isolation summary" table.
/// Phase-level failures (Discover's `list_open_issues`, Collect's bulk
/// snapshot read) propagate as `Err` so the polling-loop driver above can
/// log "polling cycle failed; continuing" and proceed to the next tick.
///
/// Resolve is intentionally not invoked here — see the module-level "What
/// this slice does **not** own" section.
pub async fn cycle(deps: &CycleDeps) -> Result<()> {
    // === Phase 1: Resolve ===
    // Owned by issue #122. No call here on purpose — see module docs.

    // === Phase 2: Discover ===
    // `list_open_issues` is the bulk tracker call whose failure aborts
    // the rest of this cycle per `docs/architecture/polling-loop.md`'s
    // "Failure isolation summary" table. Returning Err here delegates
    // the "log and continue" decision to the polling-loop driver.
    let open_set = deps.tracker.list_open_issues().await?;
    let inserted = discover::insert_new_ready_issues(deps.issue_repo.as_ref(), &open_set)?;
    if inserted > 0 {
        info!(
            inserted_issues = inserted,
            "discover: inserted new ready-labelled issues",
        );
    }

    // === Phase 3: Collect ===
    // Reuses `open_set` so the tracker open-listing call is paid once
    // per cycle, per the observation budget in `world-snapshot.md`.
    let snapshots =
        collect::build_world_snapshots(deps.issue_repo.as_ref(), deps.tracker.as_ref(), &open_set)
            .await?;

    // Map issue_number → persisted state. Decide row dispatch needs the
    // typed `State` enum and the persisted `Issue` projection;
    // `KnownIssueRef` is the read path Collect already consumes, so the
    // duplicate read is the smallest surface area until #118 widens
    // `build_world_snapshots` to return state alongside the snapshot.
    let known = deps.issue_repo.list_known_issues()?;
    let known_state_by_number: HashMap<u64, String> = known
        .into_iter()
        .map(|k| (k.tracker_issue_number, k.state))
        .collect();

    // === Phases 4 + 5 + 6: per-issue Decide → Persist → Execute ===
    for (issue_number, snap) in snapshots {
        if let Err(error) =
            decide_persist_execute_one(deps, issue_number, &snap, &known_state_by_number).await
        {
            // Per-issue isolation: a failure here must not stop the rest
            // of the cycle, mirroring the `decision.md` "Fail-fast vs
            // best-effort" surface. Phase-level Errs were already
            // returned above; anything reaching this arm is a per-issue
            // anomaly worth logging at WARN.
            warn!(
                issue_number,
                error = %error,
                "cycle: per-issue decide/persist/execute failed; continuing",
            );
        }
    }

    Ok(())
}

/// Run Decide + Persist + Execute for one issue. Extracted so the
/// per-issue isolation in `cycle()` is one tidy `Err` boundary rather
/// than a sequence of `if let Err(...)` arms inside the loop.
async fn decide_persist_execute_one(
    deps: &CycleDeps,
    issue_number: u64,
    snap: &WorldSnapshot,
    known_state_by_number: &HashMap<u64, String>,
) -> Result<()> {
    let Some(state_str) = known_state_by_number.get(&issue_number) else {
        // Snapshot exists but no row in `list_known_issues` — only
        // possible if the issue was just deleted between Collect's
        // internal read and the cycle-level read above. Skip silently
        // rather than synthesise a state.
        return Ok(());
    };
    let Some(state) = State::from_persisted(state_str) else {
        warn!(
            issue_number,
            state = %state_str,
            "cycle: skipping issue with unrecognised persisted state",
        );
        return Ok(());
    };

    // Phase 4: Decide. Inline state-match dispatcher — see the
    // module-level "What this slice owns" section for the deliberate
    // narrow scope. The widened `Issue` projection (`worktree_path`,
    // `init_failure_count`, `feature_name`, `ci_fix_count`) is owned by
    // #118; until those columns are surfaced from `KnownIssueRef`, only
    // the rows whose Decide verdict is independent of those fields can
    // be reached without forging inputs.
    //
    // For Idle specifically, `decide_idle` reads `prev.worktree_path`
    // and `prev.init_failure_count` for the trusted-ready rows
    // (initialized → smart-route by PR; uninitialized → emit
    // `InitializeWorkspace` until the retry budget is exhausted).
    // Constructing `prev` with hard-coded `None` / `0` defaults would
    // misroute those rows — every initialized issue would look like a
    // fresh init candidate again, and every prior init failure would
    // look like the first attempt. Skip the trusted-ready row here
    // and surface a debug log so #118's read-projection widen lands as
    // a positive arm rather than peeling away a forged default. The
    // remaining `Idle` rows (`Closed`, no ready label, untrusted
    // ready) all return before `decide_idle` reads either field, so
    // the placeholder `Issue::new(...)` below is safe for them.
    if let State::Idle = state
        && matches!(
            snap.issue,
            IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                ..
            }
        )
    {
        debug!(
            issue_number,
            "cycle: Idle trusted-ready row needs widened KnownIssueRef projection from #118; \
             skipping (worktree_path / init_failure_count not surfaced yet)",
        );
        return Ok(());
    }

    let prev = Issue::new(state, None, 0, format!("issue-{issue_number}"));
    let decision = match state {
        State::Idle => decide_idle(&prev, snap, deps.config.max_retries),
        State::Paused => decide_paused(&prev),
        State::Closed => decide_closed(&prev),
        // Active states (DesignRunning, *ReviewWaiting, *Fixing,
        // ImplementationRunning, Completed) read columns the current
        // `KnownIssueRef` projection does not surface. Skip with debug
        // so #118's wiring lands as a positive `match` arm.
        other => {
            debug!(
                issue_number,
                state = %other,
                "cycle: decide dispatcher for this state lands with #118; skipping",
            );
            return Ok(());
        }
    };

    // Phase 5: Persist. Only `update_state` is wired today —
    // `Decision.metadata_updates` (e.g. `ci_fix_count`) and the trusted
    // review snapshot persist that `docs/architecture/polling-loop.md`
    // groups under Phase 5 land with their owning slices. Per the spec,
    // Persist failure for one issue skips Execute for that issue this
    // cycle; the `?` here returns to the per-issue isolation boundary
    // in `cycle()`.
    deps.issue_repo
        .update_state(issue_number, decision.next_state)?;

    // Per-cycle structured INFO log per the issue's spec. Emitted after
    // the persist so the line reflects the durable transition, not the
    // pure-function output that may have been rejected by Persist.
    info!(
        issue_number,
        current_state = %state,
        next_state = %decision.next_state,
        "cycle decided",
    );

    // Phase 6: Execute. `execute_decision` walks `tracker_actions`
    // best-effort per `decision.md`'s "Fail-fast vs best-effort" table;
    // local_actions / spawn / post_processing / git_actions are owned
    // by their respective slices and must not be silently re-routed
    // through this seam.
    execute::execute_decision(deps.tracker.as_ref(), issue_number, &decision).await?;

    Ok(())
}
