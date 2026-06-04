//! Polling-loop cycle body — wires the six per-phase functions
//! ([`crate::application::resolve`], [`crate::application::discover`],
//! [`crate::application::collect`], [`crate::domain::decide`],
//! [`crate::application::persist`], and
//! [`crate::application::execute::execute_decision`]) into one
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
//! - **Phase 5 (Persist)** is the two-class write surface
//!   `docs/architecture/polling-loop.md` Phase 5 prescribes:
//!   - `persist::persist_trusted_snapshots` writes every newly trusted
//!     review-comment Collect gathered. This runs once per cycle right
//!     after Collect and before any Decide / Execute work, because the
//!     spec calls snapshot persistence "the security-critical
//!     fail-closed boundary". A failure here aborts the cycle so no
//!     downstream phase consumes unfrozen text.
//!   - `persist::persist_decision` applies `Decision.next_state` plus
//!     `Decision.metadata_updates` for one issue inside the per-issue
//!     loop. The two writes ride one atomic
//!     [`crate::application::port::issue_repository::IssueRepository::apply_persist_writes`]
//!     statement so a partial success can never be observed by the
//!     next cycle's Decide.
//! - **Phase 6 (Execute)** is `execute_decision`, which dispatches the
//!   `local_actions` half (fail-fast, issue #123) and the
//!   `tracker_actions` half (best-effort) for one issue. `spawn` /
//!   `post_processing` / `git_actions` land with their respective
//!   slices, and dropping any one from the wired chain today must not
//!   silently re-route the wired paths; the explicit `execute_decision`
//!   call surfaces the contract.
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

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use tokio::sync::Mutex;
use tracing::{info, warn};

use crate::application::ci_errors_input;
use crate::application::collect;
use crate::application::config::Config;
use crate::application::conflict_info_input;
use crate::application::discover;
use crate::application::execute;
use crate::application::fix_input;
use crate::application::persist;
use crate::application::port::agent_runner::InputBundle;
use crate::application::port::git_worktree::{GitWorktree, MergeConflictError};
use crate::application::port::issue_repository::IssueRepository;
use crate::application::port::process_run_repository::ProcessRunRepository;
use crate::application::port::tracker::Tracker;
use crate::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository;
use crate::application::resolve;
use crate::application::spawn_pool::{AdmissionContext, RunnerPool};
use crate::domain::decide::{DecideConfig, decide};
use crate::domain::decision::SpawnAction;
use crate::domain::issue::Issue;
use crate::domain::process_run::{FixingCause, ProcessRunKind};
use crate::domain::review_snapshot::PrKind;
use crate::domain::snapshot::WorldSnapshot;
use crate::domain::state::State;

/// Dependency carrier for one polling-loop cycle.
///
/// Holds owned `Arc<dyn Trait>` references rather than borrowed `&dyn
/// Trait` so the per-cycle closure that polling-loop accepts can clone
/// the carrier into a `'static` future. See the module-level note on
/// "Why `CycleDeps` holds owned `Arc<dyn ...>`" for the polling-loop
/// trait shape that drives this choice.
///
/// `pool` is the [`RunnerPool`] introduced by issue #122 — the
/// composition object that owns every live `AgentHandle` between
/// admission and reap. The pool is shared through `Arc<Mutex<...>>`
/// because the same instance must be reachable from both the per-cycle
/// closure (Phase 1 Resolve) and the daemon's shutdown handler (final
/// Resolve pass after `polling_loop::run` returns). `tokio::sync::Mutex`
/// rather than `std::sync::Mutex` because the pool's `admit` and
/// `shutdown` methods are async — holding a `std::sync::Mutex` across
/// `.await` would block the runtime worker.
#[derive(Clone)]
pub struct CycleDeps {
    pub tracker: Arc<dyn Tracker>,
    pub issue_repo: Arc<dyn IssueRepository>,
    pub process_run_repo: Arc<dyn ProcessRunRepository>,
    pub snapshot_repo: Arc<dyn TrustedReviewSnapshotRepository>,
    pub worktree: Arc<dyn GitWorktree>,
    pub config: Arc<Config>,
    pub pool: Arc<Mutex<RunnerPool>>,
    /// Absolute path of the repository root the worktree adapter was
    /// constructed against. Issue #123 wires `LocalAction::InitializeWorkspace`
    /// into Execute, and `application::workspace::initialize_workspace`
    /// needs this path to derive
    /// `{repo_root}/.cupola/worktrees/{feature_name}` per
    /// `docs/architecture/polling-loop.md`'s "Local actions" section. The
    /// `GitWorktree` port is intentionally not asked to surface its
    /// configured root — keeping the application layer's filesystem
    /// context here means the port stays focused on plumbing primitives
    /// (`create_worktree`, `create_branch`, `push`) rather than growing a
    /// "report your config" surface.
    pub repo_root: Arc<PathBuf>,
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
    // Drain exited entries from the pool and persist their terminal
    // ProcessRun rows. Stall detection runs alongside Resolve so a
    // stuck process gets SIGTERM'd this cycle and is reaped (after the
    // OS delivers exit) on a subsequent cycle's `collect_exited`.
    //
    // Per-entry failures during `resolve_exited_run` are logged at
    // WARN and the loop moves on — the same per-issue isolation the
    // Decide/Persist/Execute loop below uses. A failed Resolve pass
    // for one entry must not stop other entries from being persisted
    // this cycle.
    let stall_timeout = Duration::from_secs(deps.config.stall_timeout_secs);
    let exited = {
        let mut pool = deps.pool.lock().await;
        let _ = pool.scan_stalls(stall_timeout).await;
        pool.collect_exited()
    };
    for (run_id, entry) in exited {
        let issue_id = entry.issue_id;
        let registered_state = entry.registered_state;
        // Read the live state from the DB so the stale guard's
        // `registered_state != current_state` check has the post-Persist
        // value. A missing row (issue deleted between admission and
        // reap) is treated as a stale-guard hit by passing a synthetic
        // Closed state — the comparison fails and the row is marked
        // Failed/`is_stale=true` per `polling-loop.md`'s stale guard.
        let current_state = match deps.issue_repo.find_state_by_issue_id(issue_id) {
            Ok(Some(state)) => state,
            Ok(None) => {
                warn!(
                    run_id,
                    issue_id, "resolve: issue row missing at reap; using Closed for stale guard",
                );
                State::Closed
            }
            Err(error) => {
                warn!(
                    run_id,
                    issue_id,
                    error = %error,
                    "resolve: failed to read current_state; skipping resolve for this entry",
                );
                continue;
            }
        };
        if let Err(error) = resolve::resolve_exited_run(
            deps.process_run_repo.as_ref(),
            entry.runner.as_ref(),
            run_id,
            registered_state,
            current_state,
            entry.handle,
        )
        .await
        {
            warn!(
                run_id,
                issue_id,
                error = %error,
                "resolve: per-entry resolve_exited_run failed; continuing",
            );
        }
    }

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
    let collect_output = collect::build_world_snapshots(
        deps.issue_repo.as_ref(),
        deps.tracker.as_ref(),
        deps.process_run_repo.as_ref(),
        &open_set,
        trust,
        deps.config.max_ci_fix_cycles,
    )
    .await?;

    // === Phase 5a: Persist trusted review snapshots ===
    // Per `docs/architecture/polling-loop.md` Phase 5, immutable
    // snapshot persistence is the security-critical fail-closed
    // boundary. Run once per cycle right after Collect so a downstream
    // Decide or Execute crash cannot leave a freshly-trusted comment
    // text un-frozen in the snapshot table. The call is idempotent:
    // `insert_if_absent`'s unique key
    // `(issue_id, pr_kind, comment_id)` short-circuits any candidate
    // we already wrote in a previous cycle.
    //
    // A failure here propagates as a phase-level `Err`: the cycle
    // aborts, the polling-loop driver above logs the failure, and the
    // next tick will retry from a clean slate. This is stronger than
    // the per-issue "skip Execute" rule for `apply_persist_writes` —
    // `polling-loop.md` calls snapshot persistence "security-critical
    // fail-closed" by name.
    persist::persist_trusted_snapshots(
        deps.snapshot_repo.as_ref(),
        &collect_output.trusted_review_snapshot_candidates,
    )
    .await?;

    // The domain-side projection of the loaded `Config`. Built once per
    // cycle so per-issue dispatch in the loop below does not reclone
    // `base_branch` for every issue.
    let decide_cfg = DecideConfig::from(deps.config.as_ref());

    // === Phases 4 + 5 + 6: per-issue Decide → Persist → Execute ===
    for (prev, snap) in collect_output.snapshots {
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

    // Phase 5b: Persist the per-issue Decide output through
    // `persist_decision`, which routes
    // `Decision.next_state` and `Decision.metadata_updates` through
    // `IssueRepository::apply_persist_writes` so both writes land
    // inside one atomic SQL UPDATE. Trusted review snapshots have
    // already been persisted once per cycle in `cycle()` above; that
    // ordering keeps the security-critical fail-closed boundary at
    // the cycle level (see Phase 5a) and leaves the per-issue
    // `?`-skip for the issue/state half of the write.
    //
    // Per the spec, Persist failure for one issue skips Execute for
    // that issue this cycle; the `?` here returns to the per-issue
    // isolation boundary in `cycle()`.
    persist::persist_decision(deps.issue_repo.as_ref(), issue_number, &decision).await?;

    // Per-cycle structured INFO log per the issue's spec. Emitted after
    // the persist so the line reflects the durable transition, not the
    // pure-function output that may have been rejected by Persist.
    info!(
        issue_number,
        current_state = %current_state,
        next_state = %decision.next_state,
        "cycle decided",
    );

    // Phase 6: Execute. Per `docs/architecture/decision.md`'s
    // "Execute responsibilities" the per-issue chain runs in field
    // order: local_actions → spawn → post_processing → tracker_actions
    // → git_actions. `execute_decision` only owns the bookend pieces
    // (local_actions before, tracker_actions and git_actions after);
    // the spawn and post_processing steps live here because they read
    // per-cycle state (`pool`, `process_run_repo`) that does not
    // belong on the dispatcher's signature.
    // Anchor the workspace-init `start_point` to the remote-tracking ref
    // (`origin/{default_branch}`) rather than the plain local branch name
    // (issue #253). The `initialize_workspace` use case fetches `origin`
    // as its first step so this ref resolves against the latest published
    // tip; a long-running daemon whose local `main` is days behind would
    // otherwise seed every new feature worktree at a stale base and
    // re-introduce the GitHub-side rebase loop the issue describes. The
    // remote name is hard-coded to `origin` for the same reason
    // `GitWorktree::fetch` and `push` are — cupola's init flow is the
    // only path that creates the remote.
    let start_point = format!("origin/{}", deps.config.tracker.default_branch);
    execute::execute_local_actions(
        deps.worktree.as_ref(),
        deps.issue_repo.as_ref(),
        deps.repo_root.as_ref(),
        &start_point,
        prev,
        &decision.local_actions,
    )
    .await?;
    if let Some(spawn) = &decision.spawn {
        let inputs = build_inputs_for_spawn(deps, prev, snap, spawn).await?;
        let ctx = build_admission_context(prev, deps.config.as_ref(), inputs)?;
        // Pass `decision.next_state` (the post-Persist DB state) as the
        // entry's `registered_state` so Resolve's stale guard compares
        // apples to apples at reap time. Per issue #245: passing
        // `prev.state` here meant any state-transitioning row (e.g.
        // `decide_design_review_waiting` Row 4) admitted with
        // `registered_state = DesignReviewWaiting` while Persist had
        // already advanced the DB to `DesignFixing`, so the agent's
        // output was unconditionally discarded by the stale guard and
        // a *second* `Failed → re-spawn` cycle had to run before the
        // row could actually succeed.
        let outcome = execute::execute_spawn(
            deps.pool.as_ref(),
            deps.process_run_repo.as_ref(),
            ctx,
            spawn.clone(),
            decision.next_state,
        )
        .await?;
        if let crate::application::spawn_pool::PoolAdmissionOutcome::Deferred(reason) = outcome {
            tracing::info!(
                issue_number,
                ?reason,
                "cycle: spawn deferred — every runner refused with a non-retry-consuming reason; \
                 will reconsider next cycle",
            );
        }
    }
    if !decision.post_processing.is_empty() {
        let worktree_path = prev.worktree_path.as_ref().ok_or_else(|| {
            anyhow::anyhow!(
                "cycle: tracker issue #{issue_number} has post_processing actions but \
                 worktree_path is NULL — Decide should not have emitted post-processing \
                 without an initialised workspace"
            )
        })?;
        execute::execute_post_processing(
            deps.worktree.as_ref(),
            deps.tracker.as_ref(),
            deps.process_run_repo.as_ref(),
            std::path::Path::new(worktree_path),
            &decision.post_processing,
        )
        .await?;
    }
    execute::execute_tracker_actions(
        deps.tracker.as_ref(),
        prev.tracker_issue_number,
        &decision.tracker_actions,
    )
    .await?;
    execute::execute_git_actions(
        deps.worktree.as_ref(),
        deps.issue_repo.as_ref(),
        prev.tracker_issue_number,
        &decision.git_actions,
    )
    .await?;

    Ok(())
}

/// Render the `design` skill's `issue.md` body from the frozen Issue
/// projection.
///
/// Format is fixed by `docs/architecture/agent-runner.md`'s `design`
/// input contract: `# {title}\n\nLabels:\n- foo\n- bar\n\n{body}\n`,
/// with the entire `Labels:` block (header + bullets + trailing blank
/// line) omitted when `labels` is empty. Labels are emitted one-per-line
/// rather than joined on `", "` because GitHub allows commas inside
/// label names — a `", "` join would make `foo,bar` (single label)
/// indistinguishable from `foo` + `bar` (two labels). An empty `body`
/// is allowed: the skill tolerates an empty body section.
pub fn build_design_issue_md(title: &str, body: &str, labels: &[String]) -> String {
    let mut out = format!("# {title}\n\n");
    if !labels.is_empty() {
        out.push_str("Labels:\n");
        for label in labels {
            out.push_str("- ");
            out.push_str(label);
            out.push('\n');
        }
        out.push('\n');
    }
    out.push_str(body);
    out.push('\n');
    out
}

/// Materialise the per-skill `InputBundle` Decide does not see.
///
/// Per `docs/architecture/agent-runner.md`'s per-skill input contract:
/// - `Design` requires `issue.md` (frozen issue title/body).
/// - `Impl` needs no copied input — design output already lives in
///   committed `.cupola/specs/`.
/// - `*Fix` requires `review_threads.json` and/or `ci_errors.txt`:
///   review threads come from persisted trusted review snapshots (not
///   live tracker text); CI errors are fetched live from the tracker
///   when the spawn carries `FixingCause::CiFailure` (A-AR.2).
async fn build_inputs_for_spawn(
    deps: &CycleDeps,
    prev: &Issue,
    snap: &WorldSnapshot,
    spawn: &SpawnAction,
) -> Result<InputBundle> {
    let SpawnAction::Process { kind, causes, .. } = spawn;
    let mut files: std::collections::BTreeMap<std::path::PathBuf, Vec<u8>> =
        std::collections::BTreeMap::new();
    match kind {
        ProcessRunKind::Design => {
            let issue_md = build_design_issue_md(
                &prev.frozen_issue_title,
                &prev.frozen_issue_body,
                &prev.frozen_issue_labels,
            );
            files.insert(std::path::PathBuf::from("issue.md"), issue_md.into_bytes());
        }
        ProcessRunKind::Impl => {
            // No inputs copied per the per-skill contract; the spec
            // files in the worktree are the agent's input.
            //
            // Issue #267: the initial Impl spawn refreshes the worktree
            // against `origin/{default}` first. The impl worktree is
            // branched off the design at design time, so `origin/main`
            // may have advanced before implementation starts — without
            // this the agent builds on a stale base and the
            // implementation PR conflicts on merge. The preceding
            // `LocalAction::CheckoutBranch` has already moved the
            // worktree onto `cupola/{feature_name}/main`, so a clean
            // merge fast-forwards (no-op) and a conflicting merge hands
            // the agent a worktree it can resolve, mirroring ImplFix.
            if let Some(worktree_path) = prev.worktree_path.as_ref() {
                prepare_impl_worktree_merge(
                    deps.worktree.as_ref(),
                    std::path::Path::new(worktree_path),
                    &deps.config.tracker.default_branch,
                    "Impl",
                    "implementation spawn",
                );
            }
        }
        ProcessRunKind::DesignFix | ProcessRunKind::ImplFix => {
            let pr_kind = match kind {
                ProcessRunKind::DesignFix => PrKind::Design,
                ProcessRunKind::ImplFix => PrKind::Impl,
                _ => unreachable!("guarded by outer match"),
            };

            // Issue #254: ImplFix spawns refresh `origin/{default}` and
            // try to merge it into the worktree before the agent runs.
            // The fix-skill (`src/application/init/assets/fix.md` Step 2)
            // resolves any markers the merge leaves behind, so a clean
            // fast-forward becomes a no-op and a conflicting merge
            // hands the agent a worktree it can actually act on.
            //
            // DesignFix is intentionally skipped per
            // `docs/architecture/state-machine.md`'s "Design PR
            // CI/conflict are intentionally ignored" rule — the
            // design-side `*Fixing` rows only ever trigger on review
            // comments, so a pre-merge would be wasted work and could
            // surface conflicts Decide is documented to ignore.
            if matches!(kind, ProcessRunKind::ImplFix)
                && let Some(worktree_path) = prev.worktree_path.as_ref()
            {
                prepare_impl_worktree_merge(
                    deps.worktree.as_ref(),
                    std::path::Path::new(worktree_path),
                    &deps.config.tracker.default_branch,
                    "ImplFix",
                    "fixing spawn",
                );
            }

            let snapshots = deps
                .snapshot_repo
                .list_by_issue_and_pr_kind(prev.id, pr_kind)?;
            // Issue #277: the frozen `trusted_review_snapshots` ledger is
            // append-only, so a re-triggered fix run would otherwise carry
            // every historically-frozen thread — including ones the
            // reviewer already resolved — and the agent would re-reply to
            // them (the PR #276 duplicate-reply loop). Intersect with the
            // live observation's unresolved-thread set so only threads
            // still open for discussion reach the agent. `unwrap_or(&[])`
            // (no PR observed) collapses to empty, which is the correct
            // shape for a CI-only fix run.
            let unresolved_thread_ids = match kind {
                ProcessRunKind::ImplFix => snap.impl_pr.as_ref(),
                ProcessRunKind::DesignFix => snap.design_pr.as_ref(),
                _ => unreachable!("guarded by outer match"),
            }
            .map(|pr| pr.unresolved_thread_ids.as_slice())
            .unwrap_or(&[]);
            let snapshots =
                fix_input::filter_to_unresolved_threads(snapshots, unresolved_thread_ids);
            // Per `docs/architecture/agent-runner.md` the `*Fix`
            // skill's input contract requires at least one of
            // `review_threads.json` / `ci_errors.txt`. Always emit
            // `review_threads.json` (it may be `[]` when there are
            // no unresolved threads; that's the stable shape the
            // writer commits to). Emit `ci_errors.txt` only when the
            // spawn was triggered for a CI failure — non-CI fix runs
            // skip the extra tracker REST call entirely. See
            // `crate::application::ci_errors_input` for the format
            // contract.
            let review_json = fix_input::materialize_review_threads_json(&snapshots)?;
            files.insert(std::path::PathBuf::from("review_threads.json"), review_json);

            if causes.iter().any(|c| matches!(c, FixingCause::CiFailure)) {
                // The spawn carries `CiFailure`, so Decide saw a
                // matching `PrSnapshot::ci_status == Failure` on the
                // per-kind PR. The PR number is therefore present on
                // the same snapshot — surface a clear Err if it is
                // not (Decide invariant violation) rather than
                // silently materialising an empty `ci_errors.txt`.
                let pr_snapshot = match kind {
                    ProcessRunKind::ImplFix => snap.impl_pr.as_ref(),
                    ProcessRunKind::DesignFix => snap.design_pr.as_ref(),
                    _ => unreachable!("guarded by outer match"),
                };
                let pr_number = pr_snapshot.and_then(|p| p.pr_number).ok_or_else(|| {
                    anyhow::anyhow!(
                        "cycle: tracker issue #{} has fix spawn with CiFailure cause but \
                             the matching PrSnapshot carries no pr_number — Decide should not \
                             emit CiFailure without an observed PR",
                        prev.tracker_issue_number,
                    )
                })?;
                let entries = deps.tracker.fetch_ci_failure_details(pr_number).await?;
                let bytes = ci_errors_input::materialize_ci_errors_txt(&entries);
                files.insert(std::path::PathBuf::from("ci_errors.txt"), bytes);
            }

            // Issue #254: when Decide attached `Conflict` to the
            // causes set, surface the head/base/default refs so the
            // fix-skill can describe the merge it is about to resolve.
            // Gated on `ImplFix` because DesignFix never carries the
            // `Conflict` cause per
            // `docs/architecture/state-machine.md`'s "Design PR
            // CI/conflict are intentionally ignored" rule (the guard
            // on the cause is the practical check; the kind check is
            // belt-and-suspenders so a future Decide row that
            // accidentally attached `Conflict` to a DesignFix spawn
            // would not silently slip through).
            if matches!(kind, ProcessRunKind::ImplFix)
                && causes.iter().any(|c| matches!(c, FixingCause::Conflict))
            {
                let default_branch = &deps.config.tracker.default_branch;
                let info = conflict_info_input::ConflictInfo {
                    head_branch: format!("cupola/{}/main", prev.feature_name),
                    base_branch: default_branch.clone(),
                    default_branch: default_branch.clone(),
                };
                let bytes = conflict_info_input::materialize_conflict_info_txt(&info);
                files.insert(std::path::PathBuf::from("conflict_info.txt"), bytes);
            }
        }
    }
    Ok(InputBundle { files })
}

/// Pre-spawn worktree refresh for a [`ProcessRunKind::Impl`] /
/// [`ProcessRunKind::ImplFix`] run.
///
/// Issue #254 wires `git fetch origin` + `git merge --no-edit
/// origin/{default}` into the cycle dispatcher so the worktree the
/// ImplFix agent sees carries either the latest merged tip or
/// conflict markers it can resolve via the `impl-fix` skill's Step 2
/// (`src/application/init/assets/fix.md`). Issue #267 extends the same
/// refresh to the *initial* `Impl` spawn: the impl worktree is branched
/// off the design at design time, so by the time implementation starts
/// `origin/{default}` may have advanced — without this the agent builds
/// on a stale base and the implementation PR conflicts on merge. The
/// preceding `LocalAction::CheckoutBranch` (`decide.rs`) has already
/// moved the worktree onto `cupola/{feature_name}/main`, so the merge
/// lands on the impl branch.
///
/// `phase` is the human-readable run label used in the warn lines below
/// (`"ImplFix"` / `"Impl"`); `spawn_noun` names the spawn the refresh
/// precedes (`"fixing spawn"` / `"implementation spawn"`). The ImplFix
/// wording is byte-identical to the legacy log lines so existing
/// dashboards / runbooks keep matching (see the verbatim note below).
///
/// Both calls are **best-effort** by design:
///
/// - A `fetch` failure (network outage, auth rejection) drops to a
///   warn log and the merge still runs against whatever
///   `origin/{default}` the local repo currently resolves. The agent
///   is still useful on a stale base, and a transient network blip
///   must not block the fix-spawn from progressing.
/// - A `merge` failure that downcasts to [`MergeConflictError`] is
///   the **expected** path when the PR conflicts with `origin/main`.
///   The function logs at warn and returns — the in-progress merge
///   state (conflict markers + index entries) stays in the worktree
///   so the agent can resolve it. The legacy `spawn_process_executor`'s
///   "delegating resolution to Claude" log line is preserved verbatim
///   so existing log dashboards / runbooks keep matching.
/// - Any other `merge` failure (fatal git error, bad ref) also drops
///   to a warn log and continues — the agent may still be able to
///   drive the fix on the un-merged HEAD, and surfacing the error as
///   a hard stop would force the operator to intervene on every
///   transient blip.
///
/// `default_branch` is the plain branch name from
/// `Config.tracker.default_branch`. The adapter prepends `origin/`
/// itself (see [`GitWorktree::merge`]); passing the prefixed form
/// would surface as a non-`MergeConflictError` adapter error
/// (legacy issue #248).
///
/// ## Deferred-admission edge case
///
/// This refresh runs during input-bundle assembly, **before**
/// `execute_spawn` reaches the runner pool. If admission later
/// returns [`PoolAdmissionOutcome::Deferred`] (every runner refused
/// with a capacity / rate-limit / health signal), the worktree has
/// already been fetched + merged but no agent will run this cycle.
/// We accept the trade-off rather than peek at pool capacity first,
/// for three reasons:
///
/// 1. The same behaviour shipped in the legacy implementation's
///    `spawn_process_executor.rs:152-176`, so production telemetry
///    already reflects it. Changing the ordering would silently
///    alter the observable runtime sequence operators rely on.
/// 2. The cost per deferred cycle is bounded: one `git fetch` (cheap)
///    plus one `git merge` that either becomes a no-op (worktree
///    already at the latest tip) or surfaces as the non-conflict
///    warn arm above (subsequent `git merge` against an existing
///    `MERGE_HEAD` exits with a non-`1` "you have not concluded your
///    merge" code, classified as fatal and logged-then-skipped).
/// 3. The system is **self-healing**: the next cycle re-enters
///    `decide_impl_review_waiting` row 5/6 and re-emits the same
///    `ImplFix` spawn. Once a runner slot opens up, admission
///    succeeds with the worktree in exactly the state Decide
///    originally observed, and the agent runs against the conflict
///    markers it would have seen on the first cycle.
///
/// A future slice could acquire-and-hold a runner slot *before*
/// preparing the worktree to eliminate the wasted git work during
/// extended capacity outages, but doing so would entangle the
/// dispatcher with [`RunnerPool`]'s lease lifetime semantics in a
/// way that is out of scope here.
fn prepare_impl_worktree_merge<W>(
    worktree: &W,
    worktree_path: &std::path::Path,
    default_branch: &str,
    phase: &str,
    spawn_noun: &str,
) where
    W: GitWorktree + ?Sized,
{
    if let Err(error) = worktree.fetch() {
        tracing::warn!(
            error = %error,
            "{phase}: fetch failed before merge, proceeding with stale origin",
        );
    }
    if let Err(error) = worktree.merge(worktree_path, default_branch) {
        if error.downcast_ref::<MergeConflictError>().is_some() {
            tracing::warn!(
                error = %error,
                "{phase}: merge conflict detected before {spawn_noun}, delegating resolution to Claude",
            );
        } else {
            tracing::warn!(
                error = %error,
                "{phase}: merge failed before {spawn_noun} (non-conflict), proceeding anyway",
            );
        }
    }
}

/// Build the [`AdmissionContext`] from the persisted Issue plus the
/// per-cycle config. The worktree path is required — Decide should not
/// have emitted a spawn without an initialised workspace, so a missing
/// `worktree_path` is a per-issue bug worth surfacing.
fn build_admission_context(
    prev: &Issue,
    config: &Config,
    inputs: InputBundle,
) -> Result<AdmissionContext> {
    let worktree = prev
        .worktree_path
        .as_ref()
        .ok_or_else(|| {
            anyhow::anyhow!(
                "cycle: tracker issue #{} has SpawnAction emitted but worktree_path is NULL — \
                 Decide should not emit spawn without an initialised workspace",
                prev.tracker_issue_number,
            )
        })?
        .clone();
    Ok(AdmissionContext {
        issue_id: prev.id,
        worktree: std::path::PathBuf::from(worktree),
        language: config.language.clone(),
        // MVP autospawns: per `agent-runner.md`'s `model` field
        // comment, the optional shape is kept on the request even
        // though we always pass the same model id today.
        model: Some("claude-sonnet-4-6".to_string()),
        inputs,
        // Issue #266: forward the persisted feature name so spec skills
        // receive it as `$1` and run against the right
        // `.cupola/specs/{feature}/` instead of guessing.
        feature_name: Some(prev.feature_name.clone()),
    })
}
