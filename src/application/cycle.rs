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
//! - **Phase 4 (Decide)** is dispatched through
//!   [`crate::domain::decide::decide`] — the typed top-level dispatcher
//!   added by issue #118. The `prev` argument is the widened [`Issue`]
//!   projection [`crate::application::collect::build_world_snapshots`]
//!   threads through alongside each [`WorldSnapshot`], so every
//!   per-state row (including the `Idle` trusted-ready smart-route and
//!   the active-state rows) is reachable without a forged default and
//!   without a per-issue point lookup against `issues`.
//!   `DecideConfig::from(&deps.config)` projects the application-side
//!   `Config` into the domain view the dispatcher consumes.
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

use std::sync::Arc;

use anyhow::Result;
use tracing::{info, warn};

use crate::application::collect;
use crate::application::config::Config;
use crate::application::discover;
use crate::application::execute;
use crate::application::port::git_worktree::GitWorktree;
use crate::application::port::issue_repository::IssueRepository;
use crate::application::port::process_run_repository::ProcessRunRepository;
use crate::application::port::tracker::Tracker;
use crate::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository;
use crate::domain::decide::{DecideConfig, decide};
use crate::domain::issue::Issue;
use crate::domain::snapshot::WorldSnapshot;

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
    // Issue #119 widens the call to thread the trust-filter inputs
    // through; the adapter's `observe_pr` returns raw comments and
    // the application-layer Collect filters them against the
    // configured `trusted_associations` / `trusted_reviewers`.
    let trust = collect::TrustFilter {
        trusted_associations: &deps.config.tracker.trusted_associations,
        trusted_reviewers: &deps.config.tracker.trusted_reviewers,
    };
    let snapshots = collect::build_world_snapshots(
        deps.issue_repo.as_ref(),
        deps.tracker.as_ref(),
        &open_set,
        trust,
    )
    .await?;

    // The domain-side projection of the loaded `Config`. Built once per
    // cycle so per-issue dispatch in the loop below does not reclone
    // `base_branch` for every issue.
    let decide_cfg = DecideConfig::from(deps.config.as_ref());

    // === Phases 4 + 5 + 6: per-issue Decide → Persist → Execute ===
    for (prev, snap) in snapshots {
        let issue_number = prev.tracker_issue_number;
        if let Err(error) = decide_persist_execute_one(deps, &prev, &snap, &decide_cfg).await {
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
    prev: &Issue,
    snap: &WorldSnapshot,
    decide_cfg: &DecideConfig,
) -> Result<()> {
    // Phase 4: Decide. The widened persisted projection rides through
    // from Collect via `list_issues_for_decide` so the cycle pays one
    // SQL read against `issues` per cycle — not `1 + N` once for the
    // bulk list and once per issue.
    let issue_number = prev.tracker_issue_number;
    let current_state = prev.state;
    let decision = decide(prev, snap, decide_cfg);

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
        current_state = %current_state,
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
