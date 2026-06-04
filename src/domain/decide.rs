//! Pure decision functions per `From`-state.
//!
//! Authoritative for: R-DE.1 (purity) and R-T.1 (per-row test coverage),
//! of the rows that have landed so far. T3.4 covers the `Idle` rows of
//! `docs/architecture/state-machine.md`; T3.5 covers the two
//! command-only / terminal `From`-states (`Paused` and `Closed`) which
//! the spec defines as having no snapshot-driven transitions. Later
//! slices add the remaining states.
//!
//! Issue #118 added the top-level dispatcher (`decide(prev, snap, cfg)
//! -> Decision`) on top of the per-row functions. Issue #124 fills in
//! the three rows that #118 left as `Decision::stay(prev.state)` stubs
//! — `DesignFixing`, `ImplementationFixing`, and `Completed` — so the
//! `match` over [`State`] now reaches a real per-row body for every
//! variant. The fix-state rows still defer the spawn / reply emission
//! to the slice that owns the spawn-pool admission path; this slice
//! lands the `next_state` and `metadata_updates.ci_fix_count` half of
//! the spec table plus the persistent `Completed`-state actions
//! (`CleanupWorktree`, `CloseIssue`).
//!
//! ## Config view
//!
//! `Config` lives in the `application` layer per the project's clean
//! architecture rules; `domain` cannot depend on it. Issue #118 introduces
//! [`DecideConfig`] in this module as the domain-side projection of the
//! scalar fields the per-row `decide_*` functions read; the matching
//! `From<&Config>` conversion lives in `src/application/config.rs` so
//! the application layer owns the field-by-field mapping. Each
//! `decide_*` function still takes only the scalar config arguments it
//! actually reads — `DecideConfig` is for the dispatcher, not the rows.
//!
//! ## Action emission scope
//!
//! T3.4 covered `next_state` only. Per-row action wiring has landed in two
//! steps so far:
//!
//! - **Row 3** (untrusted ready label, T3.6) attaches
//!   `TrackerAction::RejectUntrustedReadyIssue` so Execute removes the
//!   untrusted label this cycle.
//! - **Row 5** (trusted-ready, uninitialized, retry budget remains, T4.1)
//!   attaches `LocalAction::InitializeWorkspace` so Execute runs the
//!   synchronous local setup this cycle.
//!
//! The Row 4 exhaustion partner of Row 5 intentionally does *not* emit
//! `InitializeWorkspace` — once the budget is spent the issue moves to
//! `Paused`, and re-driving the failing init from there would defeat the
//! retry cap. Rows 1, 2, and 6–10 still produce a plain
//! [`Decision::stay`] today: the smart-route rows pick up their concrete
//! effects in later slices.
//!
//! For T3.5's `Paused` and `Closed` rows, `Decision::stay(...)` is the
//! final shape rather than a placeholder: `decision.md`'s per-`next_state`
//! table lists "none" across `local_actions` / `spawn` / `post_processing`
//! / `tracker_actions` / `git_actions` for both states.
//!
//! ## Production wiring is deferred on purpose
//!
//! `decide_idle` has **no production caller** in this slice. The polling
//! loop's Persist/Execute phases are not yet built and Collect emits
//! `None` for `design_pr` / `impl_pr` until PR observation lands
//! (T6.x). Today `decide_idle` is exercised end-to-end only by the
//! unit tests below; the production read path
//! (`IssueRepository::list_issues_for_decide`) already projects every
//! column the smart-route rows need, so the remaining work is wiring
//! the missing PR observations rather than widening the read.

use std::collections::HashSet;

use crate::domain::decision::{
    Decision, GitAction, LocalAction, MetadataUpdates, PostProcessingAction, SpawnAction,
    TrackerAction,
};
use crate::domain::issue::Issue;
use crate::domain::process_run::{FixingCause, ParsedOutput, ProcessRunKind, ProcessRunState};
use crate::domain::session::SessionMode;
use crate::domain::snapshot::{
    CiStatus, IssueSnapshot, PrSnapshot, PrState, ProcessSnapshot, WorldSnapshot,
};
use crate::domain::state::State;

/// Config view consumed by the [`decide`] dispatcher.
///
/// Lives in the `domain` layer alongside the per-row functions so the
/// dispatcher does not have to depend on the `application::Config`. The
/// matching `From<&Config>` conversion is implemented in
/// `src/application/config.rs` — that direction is allowed because
/// application may depend on domain.
///
/// Field set is the union of the scalars every per-row `decide_*`
/// reaches for today: `max_retries` (Idle / DesignRunning /
/// ImplementationRunning retry-cap rows), `base_branch` and
/// `strip_close_keywords_from_design_pr` (the design / impl
/// `Push + CreatePr` chains), plus `max_ci_fix_cycles` and
/// `close_issue_on_completed` for the rows landing in follow-up
/// slices (`decide_design_fixing`, `decide_impl_fixing`,
/// `decide_completed`). The two un-read fields are carried through
/// from the start so the conversion surface and dispatcher signature
/// stay stable as those rows land — the alternative would be widening
/// `DecideConfig` and re-touching every call site each time a new row
/// row reaches for one.
#[derive(Debug, Clone)]
pub struct DecideConfig {
    pub max_retries: u32,
    pub max_ci_fix_cycles: u32,
    pub close_issue_on_completed: bool,
    pub base_branch: String,
    pub strip_close_keywords_from_design_pr: bool,
}

/// Top-level Decide dispatcher.
///
/// Routes one persisted [`Issue`] to the matching per-state `decide_*`
/// function based on `prev.state`, threading the relevant
/// [`DecideConfig`] fields through. The `match` is exhaustive over
/// [`State`] so adding a future variant fails the build until the
/// dispatcher is updated.
///
/// Every variant routes to a concrete per-row function. Issue #124
/// landed the previously-stubbed `DesignFixing` / `ImplementationFixing`
/// / `Completed` arms; the spawn / reply emission halves of the fix
/// rows are still deferred to the slice that owns the spawn-pool
/// admission path, so those rows return `next_state` /
/// `metadata_updates` only.
pub fn decide(prev: &Issue, snap: &WorldSnapshot, cfg: &DecideConfig) -> Decision {
    match prev.state {
        State::Idle => decide_idle(prev, snap, cfg.max_retries),
        State::Paused => decide_paused(prev),
        State::Closed => decide_closed(prev),
        State::DesignRunning => decide_design_running(
            prev,
            snap,
            cfg.max_retries,
            &cfg.base_branch,
            cfg.strip_close_keywords_from_design_pr,
        ),
        State::DesignReviewWaiting => decide_design_review_waiting(prev, snap),
        State::DesignFixing => decide_design_fixing(prev, snap, cfg.max_retries),
        State::ImplementationRunning => {
            decide_impl_running(prev, snap, cfg.max_retries, &cfg.base_branch)
        }
        State::ImplementationReviewWaiting => decide_impl_review_waiting(prev, snap),
        State::ImplementationFixing => decide_impl_fixing(prev, snap, cfg.max_retries),
        State::Completed => decide_completed(prev, snap, cfg),
    }
}

/// Decide for one `Idle` issue.
///
/// Rows are evaluated in the order they appear in
/// `docs/architecture/state-machine.md` — first match wins. Most rows
/// return a plain [`Decision::stay`]; the two rows wired in so far also
/// attach an action — Row 3 emits
/// [`TrackerAction::RejectUntrustedReadyIssue`] and Row 5 emits
/// [`LocalAction::InitializeWorkspace`]. See the module-level note on
/// action staging for the per-row breakdown.
pub fn decide_idle(prev: &Issue, snap: &WorldSnapshot, max_retries: u32) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::Idle,
        "decide_idle called with non-Idle prev.state",
    );

    // Row 1: closed-on-tracker beats every other row, including the
    // smart-route rows below — once the issue is gone, no init/PR state
    // can pull it back into the active workflow.
    let (has_ready_label, ready_label_trusted) = match &snap.issue {
        IssueSnapshot::Closed => return Decision::stay(State::Closed),
        IssueSnapshot::Open {
            has_ready_label,
            ready_label_trusted,
            ..
        } => (*has_ready_label, *ready_label_trusted),
    };

    // Row 2: open but unlabelled — hold in `Idle`. Trust state is inert
    // here (per `world-snapshot.md`) so we do not branch on it.
    if !has_ready_label {
        return Decision::stay(State::Idle);
    }

    // Row 3: ready label present but the actor is untrusted. T3.6 attaches
    // `RejectUntrustedReadyIssue` so Execute removes the untrusted label
    // this cycle. `next_state` is still `Idle`: per the spec the row is a
    // security short-circuit, so neither the initialization rows nor the
    // smart-route rows below it run.
    if !ready_label_trusted {
        let mut decision = Decision::stay(State::Idle);
        decision
            .tracker_actions
            .push(TrackerAction::RejectUntrustedReadyIssue);
        return decision;
    }

    let initialized = prev.worktree_path.is_some();

    // Rows 4–5: trusted-ready, still uninitialized. Compare against
    // `max_retries` per `state-machine.md`'s
    // `prev.init_failure_count >= max_retries` boundary.
    //
    // Row 4 stays action-free per `decision.md`'s per-`next_state` table
    // (`Paused` has no local actions). Row 5 emits
    // `LocalAction::InitializeWorkspace` so Execute runs the synchronous
    // local setup this cycle. The action is *not* emitted on Row 4: once
    // the budget is exhausted the issue moves to `Paused`, and re-driving
    // the failing init from there would defeat the retry cap.
    if !initialized {
        if prev.init_failure_count >= max_retries {
            return Decision::stay(State::Paused);
        }
        let mut decision = Decision::stay(State::Idle);
        decision
            .local_actions
            .push(LocalAction::InitializeWorkspace);
        return decision;
    }

    // Rows 6–10: trusted-ready and initialized → smart-route by observed
    // PR state. The order matches `state-machine.md`: impl PR outranks
    // design PR, merged outranks open, and the default fallback is
    // `DesignRunning`. Rows 6–9 only fire on exact `Merged` / `Open`
    // matches; a `Closed` PR falls through to the next layer (e.g. a
    // closed design PR with no impl PR yet still routes to
    // `DesignRunning`), which lines up with how cupola-old's
    // `initialize_running` smart-route handled the same shape.
    if let Some(pr) = &snap.impl_pr {
        match pr.state {
            PrState::Merged => return Decision::stay(State::Completed),
            PrState::Open => return Decision::stay(State::ImplementationReviewWaiting),
            PrState::Closed => {}
        }
    }
    if let Some(pr) = &snap.design_pr {
        match pr.state {
            PrState::Merged => return Decision::stay(State::ImplementationRunning),
            PrState::Open => return Decision::stay(State::DesignReviewWaiting),
            PrState::Closed => {}
        }
    }
    Decision::stay(State::DesignRunning)
}

/// Decide for one `Paused` issue.
///
/// `Paused` is command-only per `state-machine.md`: the polling loop never
/// advances it, and the only path back to `Idle` is an explicit
/// `cupola reset` command which bypasses `decide` entirely. Snapshot
/// observations — including a tracker-side close, a re-added `agent:ready`
/// label, or any PR state change — are inert here. The function therefore
/// takes no `WorldSnapshot` argument: a parameter we never read would
/// invite future readers to wire in a transition that the spec forbids.
pub fn decide_paused(prev: &Issue) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::Paused,
        "decide_paused called with non-Paused prev.state",
    );
    Decision::stay(State::Paused)
}

/// Decide for one `Closed` issue.
///
/// `Closed` has no snapshot-driven transitions per `state-machine.md`. The
/// canonical example is reopen-after-close: even when the tracker reports
/// the issue as `Open` again, `decide` must hold in `Closed` because the
/// spec requires `cupola reset` in addition to the reopen before the issue
/// re-enters the active workflow. As with `decide_paused`, `WorldSnapshot`
/// is not a parameter — the snapshot is intentionally not consulted.
pub fn decide_closed(prev: &Issue) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::Closed,
        "decide_closed called with non-Closed prev.state",
    );
    Decision::stay(State::Closed)
}

/// Build the `Push + CreatePr` chain Decide emits for a successful design
/// or impl run that has produced a `PrDraft` and not yet been acted on.
///
/// Centralised because both `decide_design_running` (Row 4 in
/// `state-machine.md`) and `decide_impl_running` (Row 5) emit the same
/// shape — only the head branch and `strip_close_keywords` differ between
/// the two. The helper takes the head branch precomputed so the per-state
/// kind→branch mapping
/// (`Design` → `cupola/{feature_name}/design`,
/// `Impl` → `cupola/{feature_name}/main`) lives in the caller, keeping
/// this helper purely a structural builder.
fn build_push_and_create_pr(
    process: &ProcessSnapshot,
    branch: String,
    base_branch: &str,
    strip_close_keywords: bool,
    pr_title: &str,
    pr_body: &str,
) -> Vec<PostProcessingAction> {
    vec![
        PostProcessingAction::Push {
            run_id: process.run_id,
            branch: branch.clone(),
        },
        PostProcessingAction::CreatePr {
            run_id: process.run_id,
            head: branch,
            base: base_branch.to_owned(),
            title: pr_title.to_owned(),
            body: pr_body.to_owned(),
            strip_close_keywords,
        },
    ]
}

/// Decide for one `DesignRunning` issue.
///
/// Rows are evaluated in the order `docs/architecture/state-machine.md`
/// lists them — first match wins. Most rows return [`Decision::stay`];
/// the post-processing row attaches `Push + CreatePr`. Issue #125 wires
/// the `SpawnAction::Process { Design, .. }` emission for the failed /
/// no-process / succeeded-but-PR-closed rows so the spawn-pool admits
/// a fresh `Design` run this cycle. The implicit Running fall-through
/// stays `SpawnAction`-free: a still-running design process cannot
/// produce a duplicate spawn admission, so the per-row table's
/// "process is already running" gate naturally falls out of the
/// `state == Running` arm not emitting one. The state-driving
/// transitions Decide owns here are the spec-driven ones:
/// retry-exhausted → `Paused`, succeeded-with-merged-PR →
/// `ImplementationRunning`, and succeeded-with-open-PR →
/// `DesignReviewWaiting`.
///
/// `feature_name` is the per-issue identifier the design branch is built
/// from (`cupola/{feature_name}/design`). `base_branch` is the tracker
/// configuration's default branch — the design PR's `base`.
/// `strip_close_keywords_from_design_pr` is the matching tracker
/// configuration toggle for whether the design PR should suppress
/// auto-close references.
///
/// `is_stale = true` runs are excluded from the post-processing row per
/// `docs/architecture/decision.md`'s "Stale runs are ignored" rule, even
/// though Resolve already clears `parsed_output` on stale: the explicit
/// guard here keeps Decide self-consistent rather than relying on a
/// side-effect at the storage layer.
pub fn decide_design_running(
    prev: &Issue,
    snap: &WorldSnapshot,
    max_retries: u32,
    base_branch: &str,
    strip_close_keywords_from_design_pr: bool,
) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::DesignRunning,
        "decide_design_running called with non-DesignRunning prev.state",
    );

    // Row 1: tracker reports the issue closed → `Closed` regardless of
    // any other field. Mirrors `decide_idle`'s row 1 short-circuit.
    if matches!(snap.issue, IssueSnapshot::Closed) {
        return Decision::stay(State::Closed);
    }

    let process = match &snap.processes.design {
        // Row 8: no design process recorded yet — emit the initial
        // `Design` spawn so the spawn-pool admits a run this cycle.
        None => {
            return Decision {
                spawn: Some(spawn_design()),
                ..Decision::stay(State::DesignRunning)
            };
        }
        Some(p) => p,
    };

    // Row 2: retry budget exhausted → `Paused`. Compared against
    // `max_retries` with `>=` so `count == limit` pauses, matching
    // `state-machine.md`'s `prev.processes.design.consecutive_failures
    // >= max_retries` boundary and the `decide_idle` row 4 boundary.
    if process.consecutive_failures >= max_retries {
        return Decision::stay(State::Paused);
    }

    // Rows 3–7 split on the design `ProcessRunState`.
    match process.state {
        // Row 3: the previous run failed; emit a fresh `Design` spawn
        // so the spawn-pool re-admits this cycle. Decide stays in
        // `DesignRunning` while the new run is in flight.
        ProcessRunState::Failed => Decision {
            spawn: Some(spawn_design()),
            ..Decision::stay(State::DesignRunning)
        },
        // Running rows are an implicit "wait for Resolve to flip the row
        // terminal" — no spawn, no post-processing, no transition. Not a
        // numbered spec row; the spec lists only the terminal-state rows
        // explicitly and treats `Running` as the implicit fall-through.
        ProcessRunState::Running => Decision::stay(State::DesignRunning),
        ProcessRunState::Succeeded => decide_design_running_succeeded(
            process,
            snap,
            &prev.feature_name,
            base_branch,
            strip_close_keywords_from_design_pr,
        ),
    }
}

/// `SpawnAction` shape every `decide_design_running` non-terminal
/// emission produces. Centralised so a future signature change (e.g.
/// adding a session-resume policy) lands in one place.
fn spawn_design() -> SpawnAction {
    SpawnAction::Process {
        kind: ProcessRunKind::Design,
        causes: Vec::new(),
        session: SessionMode::New,
    }
}

/// `SpawnAction` shape every `decide_impl_running` non-terminal
/// emission produces. Centralised for the same reason as
/// [`spawn_design`].
fn spawn_impl() -> SpawnAction {
    SpawnAction::Process {
        kind: ProcessRunKind::Impl,
        causes: Vec::new(),
        session: SessionMode::New,
    }
}

/// `LocalAction::CheckoutBranch` targeting the impl branch
/// (`cupola/{feature_name}/main`).
///
/// Centralised because every `decide_impl_running` row that emits an
/// `Impl` spawn must precede the spawn with this checkout: the worktree
/// is left on `cupola/{feature_name}/design` after a design PR merge, so
/// the Impl agent's commits would otherwise land on the wrong branch and
/// the upcoming `Push + CreatePr` chain would push an empty diff against
/// `cupola/{feature_name}/main`. See issue #219 for the E2E evidence
/// this fix addresses.
fn checkout_impl_branch(feature_name: &str) -> LocalAction {
    LocalAction::CheckoutBranch {
        branch: format!("cupola/{feature_name}/main"),
    }
}

/// Inner branch of `decide_design_running` for the four succeeded-state
/// rows. Split out so the dispatcher above stays linearly readable.
fn decide_design_running_succeeded(
    process: &ProcessSnapshot,
    snap: &WorldSnapshot,
    feature_name: &str,
    base_branch: &str,
    strip_close_keywords_from_design_pr: bool,
) -> Decision {
    // Smart-route by observed PR state when one exists (rows 5/6/7).
    // Rows 5 and 7 are pure transitions; row 6 stays in `DesignRunning`
    // and emits a fresh Design spawn so a closed PR triggers a new
    // attempt this cycle.
    if let Some(pr) = &snap.design_pr {
        return match pr.state {
            PrState::Merged => Decision::stay(State::ImplementationRunning),
            PrState::Open => Decision::stay(State::DesignReviewWaiting),
            // Closed PR: emit a fresh `Design` spawn so the spawn-pool
            // re-admits this cycle. Decide stays in `DesignRunning`.
            PrState::Closed => Decision {
                spawn: Some(spawn_design()),
                ..Decision::stay(State::DesignRunning)
            },
        };
    }

    // Row 4: succeeded with non-stale `PrDraft`, not yet acted on, and
    // no design PR observed → emit `Push + CreatePr`. Stale runs are
    // skipped per `decision.md`'s "Stale runs are ignored" rule even
    // though Resolve also clears `parsed_output` on stale; the explicit
    // guard keeps Decide self-consistent.
    if !process.is_stale
        && !process.acted_on_output
        && let Some(ParsedOutput::PrDraft { pr_title, pr_body }) = &process.parsed_output
    {
        let mut decision = Decision::stay(State::DesignRunning);
        decision.post_processing = build_push_and_create_pr(
            process,
            format!("cupola/{feature_name}/design"),
            base_branch,
            strip_close_keywords_from_design_pr,
            pr_title,
            pr_body,
        );
        return decision;
    }

    // Succeeded but the chain has already produced a PR (now hidden
    // from this snapshot, e.g. deleted), the run is stale, or the
    // parsed output is something other than `PrDraft`. Decide stays in
    // `DesignRunning` without emitting a spawn — the run already
    // succeeded, so re-spawning would duplicate work; the next cycle
    // will see whatever durable state Resolve / persist left.
    Decision::stay(State::DesignRunning)
}

/// Decide for one `DesignReviewWaiting` issue.
///
/// Rows are evaluated in `state-machine.md`'s declared priority — merge
/// outranks closed, closed outranks trusted-review-comments, the
/// PR-vanished row is the fallback. Per the spec, design-PR CI failure
/// and conflict are intentionally ignored at this state; the rows that
/// would handle them on the implementation side are explicitly absent
/// here.
///
/// Issue #125 wires the `causes ⊇ {ReviewComments}` half of the
/// review-comments row: it now also emits
/// `SpawnAction::Process { DesignFix, [ReviewComments], New }` so the
/// next cycle's spawn-pool admission can run a fresh `DesignFix`
/// against the trusted review threads.
pub fn decide_design_review_waiting(prev: &Issue, snap: &WorldSnapshot) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::DesignReviewWaiting,
        "decide_design_review_waiting called with non-DesignReviewWaiting prev.state",
    );

    // Row 1: tracker close beats every other row. `ci_fix_count` is
    // unchanged per the per-row table.
    if matches!(snap.issue, IssueSnapshot::Closed) {
        return Decision::stay(State::Closed);
    }

    let pr = match &snap.design_pr {
        // Row 5: design PR vanished from the tracker view (deleted /
        // 404). Drop back to `DesignRunning` so the next cycle re-spawns
        // Design. `ci_fix_count` is unchanged per the per-row table.
        None => return Decision::stay(State::DesignRunning),
        Some(pr) => pr,
    };

    let reset_ci_fix_count = MetadataUpdates {
        ci_fix_count: Some(0),
    };

    // Row 2 (merge), Row 3 (closed), Row 4 (review comments). All three
    // reset `ci_fix_count` to 0 per `state-machine.md`'s per-row table.
    match pr.state {
        // Row 2: design PR merged → `ImplementationRunning`. The
        // worktree is still on `cupola/{feature_name}/design` (the
        // design agent's working branch); emit `CheckoutBranch` so the
        // worktree advances to `cupola/{feature_name}/main` as part of
        // the transition. The next cycle's `decide_impl_running` also
        // emits `CheckoutBranch` defensively, so a transient failure
        // here is recovered without a stuck Impl spawn (issue #219).
        PrState::Merged => Decision {
            metadata_updates: reset_ci_fix_count,
            local_actions: vec![checkout_impl_branch(&prev.feature_name)],
            ..Decision::stay(State::ImplementationRunning)
        },
        PrState::Closed => Decision {
            metadata_updates: reset_ci_fix_count,
            ..Decision::stay(State::DesignRunning)
        },
        PrState::Open => {
            if pr.has_review_comments {
                // Row 4: trusted review present → `DesignFixing`,
                // reset `ci_fix_count`, and emit the `DesignFix`
                // spawn so the spawn-pool admits a fresh fix run
                // this cycle.
                Decision {
                    metadata_updates: reset_ci_fix_count,
                    spawn: Some(SpawnAction::Process {
                        kind: ProcessRunKind::DesignFix,
                        causes: vec![FixingCause::ReviewComments],
                        session: SessionMode::New,
                    }),
                    ..Decision::stay(State::DesignFixing)
                }
            } else {
                // No review comments and the PR is open → quiescent;
                // `ci_fix_count` unchanged. Design-phase CI/conflict
                // are intentionally ignored per the spec.
                Decision::stay(State::DesignReviewWaiting)
            }
        }
    }
}

/// Decide for one `ImplementationRunning` issue.
///
/// Mirrors `decide_design_running` for the implementation side; rows are
/// evaluated in the order `docs/architecture/state-machine.md` lists them
/// — first match wins. Two impl-side specifics distinguish this from the
/// design row table:
///
/// 1. **Merge outranks issue close.** Per `state-machine.md` ("Merge
///    outranks issue close here and in every implementation-phase
///    state"), Row 1 is `impl_pr.state == Merged → Completed`, not the
///    `issue is Closed → Closed` short-circuit `decide_design_running`
///    leads with. Without this priority a merged impl PR could be
///    swallowed by a tracker-side close that races the merge, leaving
///    the issue in `Closed` when the spec requires `Completed`.
/// 2. **Branch convention is `cupola/{feature_name}/main`** per
///    `docs/architecture/decision.md`, not `/design`. Carried through to
///    the `Push + CreatePr` chain below.
///
/// Per `docs/architecture/decision.md`, the
/// `SpawnAction::Process { Impl, .. }` emission for the failed / running
/// / succeeded-but-PR-vanished / no-process rows is owned by the
/// spawn-pool admission slice (T5.4). `decide_impl_running` therefore
/// stays in `ImplementationRunning` for those rows without attaching a
/// `SpawnAction`. The transitions Decide *does* own here are the
/// spec-driven ones: merged-PR → `Completed`, retry-exhausted →
/// `Paused`, and succeeded-with-open-PR → `ImplementationReviewWaiting`,
/// plus the `Push + CreatePr` post-processing emission for the
/// not-yet-acted-on `PrDraft` row.
///
/// `base_branch` is the tracker configuration's default branch — the
/// impl PR's `base`. Unlike the design helper, no
/// `strip_close_keywords` flag is taken: impl PRs intentionally keep
/// "closes #N" so merging the impl PR closes the tracker issue. The
/// helper hardcodes `false` for that flag rather than threading a
/// constant the way the design row threads `true`.
///
/// `is_stale = true` runs are excluded from the post-processing row per
/// `docs/architecture/decision.md`'s "Stale runs are ignored" rule, even
/// though Resolve already clears `parsed_output` on stale: the explicit
/// guard here keeps Decide self-consistent rather than relying on a
/// side-effect at the storage layer.
pub fn decide_impl_running(
    prev: &Issue,
    snap: &WorldSnapshot,
    max_retries: u32,
    base_branch: &str,
) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::ImplementationRunning,
        "decide_impl_running called with non-ImplementationRunning prev.state",
    );

    // Row 1: merged impl PR outranks every other row, including the
    // issue-closed short-circuit. The spec is explicit: "Merge outranks
    // issue close here and in every implementation-phase state."
    if let Some(pr) = &snap.impl_pr
        && pr.state == PrState::Merged
    {
        return Decision::stay(State::Completed);
    }

    // Row 2: tracker reports the issue closed → `Closed`, only after the
    // merged-PR row has had its chance.
    if matches!(snap.issue, IssueSnapshot::Closed) {
        return Decision::stay(State::Closed);
    }

    let process = match &snap.processes.impl_ {
        // Row 8 (last in the spec): no impl process recorded yet —
        // emit the initial `Impl` spawn so the spawn-pool admits a run
        // this cycle. The worktree is left on the design branch after
        // the design PR merge, so emit `CheckoutBranch` ahead of the
        // spawn to advance HEAD to `cupola/{feature_name}/main` (issue
        // #219).
        None => {
            return Decision {
                local_actions: vec![checkout_impl_branch(&prev.feature_name)],
                spawn: Some(spawn_impl()),
                ..Decision::stay(State::ImplementationRunning)
            };
        }
        Some(p) => p,
    };

    // Row 3: retry budget exhausted → `Paused`. Compared with `>=` so
    // `count == limit` pauses, matching every other retry-cap row.
    if process.consecutive_failures >= max_retries {
        return Decision::stay(State::Paused);
    }

    match process.state {
        // Row 4: the previous run failed; emit a fresh `Impl` spawn so
        // the spawn-pool re-admits this cycle. Decide stays in
        // `ImplementationRunning` while the new run is in flight.
        // `CheckoutBranch` is emitted defensively — the prior failed
        // run may have left the worktree on a different branch, and
        // the checkout adapter is idempotent on a branch that is
        // already current.
        ProcessRunState::Failed => Decision {
            local_actions: vec![checkout_impl_branch(&prev.feature_name)],
            spawn: Some(spawn_impl()),
            ..Decision::stay(State::ImplementationRunning)
        },
        // Running rows are the implicit "wait for Resolve" fall-through,
        // matching the same shape `decide_design_running` uses.
        ProcessRunState::Running => Decision::stay(State::ImplementationRunning),
        ProcessRunState::Succeeded => {
            decide_impl_running_succeeded(process, snap, &prev.feature_name, base_branch)
        }
    }
}

/// Inner branch of `decide_impl_running` for the four succeeded-state
/// rows. Split out so the dispatcher above stays linearly readable —
/// same shape as `decide_design_running_succeeded`.
fn decide_impl_running_succeeded(
    process: &ProcessSnapshot,
    snap: &WorldSnapshot,
    feature_name: &str,
    base_branch: &str,
) -> Decision {
    // Smart-route by observed PR state when one exists. The merged-PR
    // case is handled by Row 1 in the dispatcher above; only `Open` and
    // `Closed` need branches here.
    if let Some(pr) = &snap.impl_pr {
        return match pr.state {
            // Already covered by Row 1. Defensive duplicate so a future
            // refactor that pulls the merged-PR check out of the
            // dispatcher does not silently drop the transition.
            PrState::Merged => Decision::stay(State::Completed),
            PrState::Open => Decision::stay(State::ImplementationReviewWaiting),
            // Row 6: closed PR — emit a fresh `Impl` spawn so the
            // spawn-pool re-admits this cycle. Decide stays in
            // `ImplementationRunning`. `CheckoutBranch` precedes the
            // spawn so the new run lands on `cupola/{feature_name}/main`
            // regardless of what the previous (now-closed) PR left the
            // worktree on.
            PrState::Closed => Decision {
                local_actions: vec![checkout_impl_branch(feature_name)],
                spawn: Some(spawn_impl()),
                ..Decision::stay(State::ImplementationRunning)
            },
        };
    }

    // Row 5: succeeded with non-stale `PrDraft`, not yet acted on, and
    // no impl PR observed → emit `Push + CreatePr`. Stale runs are
    // skipped per `decision.md`'s "Stale runs are ignored" rule.
    if !process.is_stale
        && !process.acted_on_output
        && let Some(ParsedOutput::PrDraft { pr_title, pr_body }) = &process.parsed_output
    {
        let mut decision = Decision::stay(State::ImplementationRunning);
        decision.post_processing = build_push_and_create_pr(
            process,
            format!("cupola/{feature_name}/main"),
            base_branch,
            // Impl PRs intentionally retain "closes #N" so a merge
            // closes the tracker issue. The flag is hardcoded here per
            // `docs/architecture/decision.md`'s
            // `strip_close_keywords_from_impl_pr`-equivalent semantics:
            // there is no toggle to surface to the caller.
            false,
            pr_title,
            pr_body,
        );
        return decision;
    }

    // Succeeded but the chain has already produced a PR (now hidden
    // from this snapshot, e.g. deleted), the run is stale, or the
    // parsed output is something other than `PrDraft`. Decide stays in
    // `ImplementationRunning`; the spawn-pool admission slice will
    // re-emit Impl as needed on the next cycle.
    Decision::stay(State::ImplementationRunning)
}

/// Decide for one `ImplementationReviewWaiting` issue.
///
/// Mirrors `decide_design_review_waiting` for the implementation side
/// and covers the full `state-machine.md` row table for this state:
///
/// - Row 1: `impl_pr.state == Merged → Completed`, reset `ci_fix_count`.
///   Merge outranks every other row, including the issue-closed
///   short-circuit (`state-machine.md`: "Merge outranks issue close
///   here and in every implementation-phase state").
/// - Row 2: `issue is Closed → Closed`, `ci_fix_count` unchanged.
/// - Row 3: `impl_pr.state == Closed → ImplementationRunning`, reset
///   `ci_fix_count`.
/// - Row 4: open + `has_review_comments → ImplementationFixing`, reset
///   `ci_fix_count`.
/// - Row 5 (T7.6): open + `ci_status == Failure` + `!ci_fix_exhausted`
///   → `ImplementationFixing`, `ci_fix_count = prev + 1`.
/// - Row 6 (T7.6): open + `has_conflict` + `!ci_fix_exhausted` →
///   `ImplementationFixing`, `ci_fix_count = prev + 1`.
/// - Row 7 (T7.6): open + `ci_status == Failure` + `ci_fix_exhausted`
///   → stay `ImplementationReviewWaiting`, `ci_fix_count` unchanged.
/// - Row 8 (T7.6): open + `has_conflict` + `ci_fix_exhausted` → stay
///   `ImplementationReviewWaiting`, `ci_fix_count` unchanged.
/// - Row 9 (last): `impl_pr == None → ImplementationRunning`,
///   `ci_fix_count` unchanged.
/// - Open + nothing observable → quiescent
///   `ImplementationReviewWaiting`.
///
/// Per `state-machine.md`'s "merge > closed > trusted review > CI >
/// conflict" priority note, the row checks are ordered exactly as
/// listed: review comments outrank CI failure, which outranks
/// conflict-only. Without that ordering a future refactor could start
/// charging review iterations against the CI budget — the priority
/// guard test pins this for review > CI.
///
/// The `causes ⊇ {ReviewComments / CiFailure / Conflict}` half of the
/// spec table is owned by the slice that wires
/// `SpawnAction::Process { ImplFix, .. }` emission, just as
/// `decide_design_review_waiting` defers the `DesignFix` half. T7.6
/// pins `next_state` and `metadata_updates.ci_fix_count` for rows 5–8;
/// the spawn emission lands in a follow-up.
pub fn decide_impl_review_waiting(prev: &Issue, snap: &WorldSnapshot) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::ImplementationReviewWaiting,
        "decide_impl_review_waiting called with non-ImplementationReviewWaiting prev.state",
    );

    let reset_ci_fix_count = MetadataUpdates {
        ci_fix_count: Some(0),
    };

    // Row 1: merged impl PR → `Completed` and reset `ci_fix_count`.
    // Merge outranks issue-close per the spec; check before the
    // issue-closed short-circuit and the PR-vanished row.
    if let Some(pr) = &snap.impl_pr
        && pr.state == PrState::Merged
    {
        return Decision {
            metadata_updates: reset_ci_fix_count,
            ..Decision::stay(State::Completed)
        };
    }

    // Row 2: tracker close, `ci_fix_count` unchanged.
    if matches!(snap.issue, IssueSnapshot::Closed) {
        return Decision::stay(State::Closed);
    }

    let pr = match &snap.impl_pr {
        // Row 9: impl PR vanished from the tracker view (deleted /
        // 404). Drop back to `ImplementationRunning`; `ci_fix_count`
        // unchanged per the per-row table.
        None => return Decision::stay(State::ImplementationRunning),
        Some(pr) => pr,
    };

    match pr.state {
        // Already covered by Row 1 above. Defensive duplicate so a
        // refactor that pulls the merged-PR check out of the early
        // return does not silently drop the transition.
        PrState::Merged => Decision {
            metadata_updates: reset_ci_fix_count,
            ..Decision::stay(State::Completed)
        },
        // Row 3: PR closed → re-spawn impl on next cycle, reset
        // `ci_fix_count`.
        PrState::Closed => Decision {
            metadata_updates: reset_ci_fix_count,
            ..Decision::stay(State::ImplementationRunning)
        },
        PrState::Open => {
            if pr.has_review_comments {
                // Row 4: trusted review present → `ImplementationFixing`
                // and reset `ci_fix_count`. Review outranks CI/conflict
                // per the spec's priority note, so this branch is
                // checked before rows 5–6. Issue #125 attaches the
                // matching `ImplFix` spawn so the spawn-pool admits a
                // fresh fix run this cycle.
                Decision {
                    metadata_updates: reset_ci_fix_count,
                    spawn: Some(SpawnAction::Process {
                        kind: ProcessRunKind::ImplFix,
                        causes: vec![FixingCause::ReviewComments],
                        session: SessionMode::New,
                    }),
                    ..Decision::stay(State::ImplementationFixing)
                }
            } else if (pr.ci_status == CiStatus::Failure || pr.has_conflict)
                && !snap.ci_fix_exhausted
            {
                // Rows 5 & 6: CI failure or conflict, budget remains →
                // `ImplementationFixing` and `ci_fix_count = prev + 1`.
                // Both rows produce the same `next_state` /
                // metadata-update shape; they differ in the `causes`
                // set the spawn carries — CI failure adds `CiFailure`;
                // conflict adds `Conflict`; both-true adds both.
                let mut causes: Vec<FixingCause> = Vec::new();
                if pr.ci_status == CiStatus::Failure {
                    causes.push(FixingCause::CiFailure);
                }
                if pr.has_conflict {
                    causes.push(FixingCause::Conflict);
                }
                Decision {
                    metadata_updates: MetadataUpdates {
                        ci_fix_count: Some(prev.ci_fix_count.saturating_add(1)),
                    },
                    spawn: Some(SpawnAction::Process {
                        kind: ProcessRunKind::ImplFix,
                        causes,
                        session: SessionMode::New,
                    }),
                    ..Decision::stay(State::ImplementationFixing)
                }
            } else {
                // Rows 7 & 8 (when `ci_status == Failure` /
                // `has_conflict` is set but the budget is spent) and
                // the quiescent open-PR fall-through (no
                // CI/conflict signal at all) collapse to the same
                // shape: stay in `ImplementationReviewWaiting` with no
                // metadata write. Per
                // `docs/architecture/decision.md`: "When the current
                // state is `ImplementationReviewWaiting` and only
                // CI/conflict remains but `ci_fix_exhausted=true`,
                // `next_state` stays `ImplementationReviewWaiting` and
                // no actions are emitted."
                Decision::stay(State::ImplementationReviewWaiting)
            }
        }
    }
}

/// Decide for one `DesignFixing` issue.
///
/// Rows are evaluated in `state-machine.md`'s declared priority —
/// tracker-closed outranks merge outranks PR-closed outranks PR-vanished
/// outranks the per-fix process rows. This is the design-side ordering;
/// `decide_impl_fixing` flips the top two rows (merge outranks
/// tracker-closed) per the spec's "Merge outranks issue close" note for
/// implementation-phase states. The per-fix rows below are split
/// between this slice (which owns `next_state`) and the spawn / reply
/// emission slice that wires
/// `SpawnAction::Process { DesignFix, .. }` and the
/// `Push + ReplyAndResolveThread*` chain. Rows that the spec describes
/// as "— (emit `DesignFix` spawn)" or "— (emit `Push` +
/// `ReplyAndResolveThread*` ...)" therefore stay in `DesignFixing`
/// without attaching the matching action; the next cycle picks them up
/// once the spawn / reply emission slice fires its arm.
///
/// `ci_fix_count` semantics mirror `decide_design_review_waiting`: the
/// merge / closed transitions reset the counter to 0; every other row
/// leaves it unchanged. The PR-vanished row drops back to
/// `DesignRunning` with the counter unchanged so a fresh design spawn
/// can use whatever per-issue retry budget remained.
pub fn decide_design_fixing(prev: &Issue, snap: &WorldSnapshot, max_retries: u32) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::DesignFixing,
        "decide_design_fixing called with non-DesignFixing prev.state",
    );

    // Row 1: tracker close beats every other row. `ci_fix_count` is
    // unchanged per the per-row table.
    if matches!(snap.issue, IssueSnapshot::Closed) {
        return Decision::stay(State::Closed);
    }

    let reset_ci_fix_count = MetadataUpdates {
        ci_fix_count: Some(0),
    };

    // Rows 2–4: smart-route by observed PR state. Merge outranks
    // closed outranks vanished, matching `decide_design_review_waiting`'s
    // priority. Open with review comments is the implicit "stay and
    // run a fix"; that case falls through to the per-fix process rows
    // below.
    let pr = match &snap.design_pr {
        None => {
            // Row 4 (PR vanished): drop back to `DesignRunning`. The
            // per-row table marks this row's `ci_fix_count` as
            // unchanged.
            return Decision::stay(State::DesignRunning);
        }
        Some(pr) => match pr.state {
            PrState::Merged => {
                return Decision {
                    metadata_updates: reset_ci_fix_count,
                    ..Decision::stay(State::ImplementationRunning)
                };
            }
            PrState::Closed => {
                return Decision {
                    metadata_updates: reset_ci_fix_count,
                    ..Decision::stay(State::DesignRunning)
                };
            }
            PrState::Open => pr,
        },
    };

    // Rows 5–9 split on the `design_fix` `ProcessSnapshot`. The
    // spec orders retry-cap above failed/succeeded so a budget-spent
    // fix never re-spawns; the implicit Running fall-through stays in
    // `DesignFixing` with no actions.
    let process = match &snap.processes.design_fix {
        // Row 9 (no process recorded yet): emit `DesignFix` so the
        // spawn-pool admits a run this cycle. Causes are derived from
        // the still-open PR — design-side only ever triggers on
        // review comments per the spec's "Design phase CI/conflict are
        // intentionally ignored" rule, so the set is `[ReviewComments]`
        // when the PR still has unresolved trusted threads, otherwise
        // empty.
        None => {
            return Decision {
                spawn: Some(SpawnAction::Process {
                    kind: ProcessRunKind::DesignFix,
                    causes: design_fix_causes_from_pr(pr),
                    session: SessionMode::New,
                }),
                ..Decision::stay(State::DesignFixing)
            };
        }
        Some(p) => p,
    };

    // Row 5: retry budget exhausted → `Paused`. Boundary is `>=` so
    // `count == limit` pauses, matching every other retry-cap row.
    if process.consecutive_failures >= max_retries {
        return Decision::stay(State::Paused);
    }

    match process.state {
        // Row 6: failed run under the cap → emit `DesignFix` again,
        // preserving the prior run's `causes` so the new row records
        // the same trigger that produced the failed predecessor.
        ProcessRunState::Failed => Decision {
            spawn: Some(SpawnAction::Process {
                kind: ProcessRunKind::DesignFix,
                causes: process.causes.clone(),
                session: SessionMode::New,
            }),
            ..Decision::stay(State::DesignFixing)
        },
        // Implicit Running fall-through: wait for Resolve to flip the
        // row terminal. No spawn, no transition, no metadata write.
        ProcessRunState::Running => Decision::stay(State::DesignFixing),
        ProcessRunState::Succeeded => {
            decide_design_fixing_succeeded(process, pr, &prev.feature_name)
        }
    }
}

/// Causes Decide attaches to a `DesignFix` spawn when re-deriving from
/// the snapshot — used when the prior `design_fix` row carries no
/// `causes` to preserve (e.g. the No-process row 9 where the snapshot
/// has nothing yet to read).
fn design_fix_causes_from_pr(pr: &PrSnapshot) -> Vec<FixingCause> {
    if pr.has_review_comments {
        vec![FixingCause::ReviewComments]
    } else {
        // Conservative fallback: if the snapshot says the PR has no
        // trusted review comments any more (the prior cycle's `Fixing`
        // transition resolved them) we still need to admit *some*
        // spawn — Decide is in `DesignFixing` after all — so emit
        // empty causes rather than swallowing the spawn.
        Vec::new()
    }
}

/// Causes Decide attaches to an `ImplFix` spawn when re-deriving from
/// the snapshot. Mirrors [`design_fix_causes_from_pr`] but covers the
/// CI / conflict triggers that only impl-side rows respond to. The
/// resulting set is the union of every condition that is currently
/// true on the snapshot.
fn impl_fix_causes_from_pr(pr: &PrSnapshot, ci_fix_exhausted: bool) -> Vec<FixingCause> {
    let mut causes: Vec<FixingCause> = Vec::new();
    if pr.has_review_comments {
        causes.push(FixingCause::ReviewComments);
    }
    if !ci_fix_exhausted {
        if pr.ci_status == CiStatus::Failure {
            causes.push(FixingCause::CiFailure);
        }
        if pr.has_conflict {
            causes.push(FixingCause::Conflict);
        }
    }
    causes
}

/// Build the `Push + ReplyAndResolveThread*` chain Decide emits for
/// the design / impl fixing rows whose succeeded fix run still has
/// pending review-thread replies. Only the threads NOT already
/// recorded in `delivered_thread_ids` are included so a crash mid-batch
/// does not re-deliver acknowledged replies.
///
/// Returns `(actions, true)` when at least one pending reply remains;
/// `(_, false)` when every parsed thread id has already been delivered
/// (the caller advances to `*ReviewWaiting` in that case).
fn build_push_and_reply_chain(
    process: &ProcessSnapshot,
    branch: String,
    pr_number: u64,
) -> (Vec<PostProcessingAction>, bool) {
    let replies = match &process.parsed_output {
        Some(ParsedOutput::ThreadReplies(replies)) => replies,
        _ => return (Vec::new(), false),
    };
    // O(replies × delivered) lookups would dominate when a fix run
    // accumulates many threads; prebuild a `HashSet` once so the
    // pending filter stays O(replies + delivered).
    let delivered: HashSet<&str> = process
        .delivered_thread_ids
        .iter()
        .map(String::as_str)
        .collect();
    let pending: Vec<&crate::domain::process_run::ThreadReply> = replies
        .iter()
        .filter(|reply| !delivered.contains(reply.thread_id.as_str()))
        .collect();
    if pending.is_empty() {
        return (Vec::new(), false);
    }

    let mut actions: Vec<PostProcessingAction> = Vec::with_capacity(1 + pending.len());
    actions.push(PostProcessingAction::Push {
        run_id: process.run_id,
        branch,
    });
    for reply in pending {
        actions.push(PostProcessingAction::ReplyAndResolveThread {
            run_id: process.run_id,
            pr_number,
            thread_id: reply.thread_id.clone(),
            body: reply.body.clone(),
            resolved: reply.resolved,
        });
    }
    (actions, true)
}

/// Inner branch of `decide_design_fixing` for the succeeded-state rows
/// (rows 7 and 8 of the spec). Pulled out so the dispatcher above stays
/// linearly readable.
fn decide_design_fixing_succeeded(
    process: &ProcessSnapshot,
    pr: &PrSnapshot,
    feature_name: &str,
) -> Decision {
    // Stale runs are excluded from the pending-reply computation per
    // `decision.md`'s "Stale runs are ignored" rule, even though
    // Resolve already clears `parsed_output` on stale: an explicit
    // guard keeps Decide self-consistent rather than relying on a
    // side-effect at the storage layer.
    if process.is_stale {
        return Decision::stay(State::DesignFixing);
    }

    // Row 7: succeeded with `ThreadReplies` and pending replies remain
    // → stay in `DesignFixing` and emit `Push + ReplyAndResolveThread*`
    // for the still-undelivered thread ids. `pr_number` is required on
    // the action; falling back to the no-op chain when the snapshot
    // adapter has not yet populated it keeps Decide a pure function
    // even before that wiring lands.
    if let Some(pr_number) = pr.pr_number {
        let (actions, has_pending) =
            build_push_and_reply_chain(process, format!("cupola/{feature_name}/design"), pr_number);
        if has_pending {
            return Decision {
                post_processing: actions,
                ..Decision::stay(State::DesignFixing)
            };
        }
    } else if has_pending_thread_replies(process) {
        // No `pr_number` on the snapshot but the run still carries
        // pending replies — without the PR id we cannot emit
        // `ReplyAndResolveThread`, so hold in `DesignFixing` for
        // another cycle rather than silently advancing past the
        // pending tail.
        return Decision::stay(State::DesignFixing);
    }
    // Row 8: succeeded with all replies delivered (or no
    // `ThreadReplies` parsed output at all) → advance to
    // `DesignReviewWaiting`. `ci_fix_count` is unchanged per the
    // per-row table.
    Decision::stay(State::DesignReviewWaiting)
}

/// Whether `process` carries a `ThreadReplies` parsed output with at
/// least one thread id that has not yet been delivered. Per the spec's
/// "Pending reply definition", `pending = thread_ids \ delivered`; this
/// helper computes the same set membership without materialising the
/// difference.
fn has_pending_thread_replies(process: &ProcessSnapshot) -> bool {
    let Some(ParsedOutput::ThreadReplies(replies)) = &process.parsed_output else {
        return false;
    };
    // Mirror `build_push_and_reply_chain`: a single `HashSet` build keeps
    // the membership scan linear when both reply and delivered lists grow.
    let delivered: HashSet<&str> = process
        .delivered_thread_ids
        .iter()
        .map(String::as_str)
        .collect();
    replies
        .iter()
        .any(|reply| !delivered.contains(reply.thread_id.as_str()))
}

/// Decide for one `ImplementationFixing` issue.
///
/// Mirrors `decide_design_fixing` for the impl side and covers the full
/// `state-machine.md` row table for this state. Two impl-specific
/// notes:
///
/// 1. **Merge outranks issue close.** Per `state-machine.md` ("Merge
///    outranks issue close here and in every implementation-phase
///    state"), Row 1 is `impl_pr.state == Merged → Completed`, not the
///    `issue is Closed → Closed` short-circuit `decide_design_fixing`
///    leads with. Without the priority a merged impl PR could be
///    swallowed by a tracker-side close that races the merge, leaving
///    the issue in `Closed` when the spec requires `Completed`.
/// 2. **Branch convention is `cupola/{feature_name}/main`** for the
///    spawn slice that wires `SpawnAction::Process { ImplFix, .. }`;
///    this slice itself emits no spawn so the convention is documented
///    here for the slice that does.
pub fn decide_impl_fixing(prev: &Issue, snap: &WorldSnapshot, max_retries: u32) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::ImplementationFixing,
        "decide_impl_fixing called with non-ImplementationFixing prev.state",
    );

    let reset_ci_fix_count = MetadataUpdates {
        ci_fix_count: Some(0),
    };

    // Row 1: merged impl PR → `Completed` and reset `ci_fix_count`.
    // Merge outranks issue-close per the spec; check before the
    // issue-closed short-circuit and the PR-vanished row.
    if let Some(pr) = &snap.impl_pr
        && pr.state == PrState::Merged
    {
        return Decision {
            metadata_updates: reset_ci_fix_count,
            ..Decision::stay(State::Completed)
        };
    }

    // Row 2: tracker close (no merged PR) → `Closed`, `ci_fix_count`
    // unchanged.
    if matches!(snap.issue, IssueSnapshot::Closed) {
        return Decision::stay(State::Closed);
    }

    // Rows 3–4: smart-route by observed impl PR state. Closed →
    // `ImplementationRunning` (reset). Vanished → `ImplementationRunning`
    // (unchanged).
    let pr = match &snap.impl_pr {
        None => {
            return Decision::stay(State::ImplementationRunning);
        }
        Some(pr) => match pr.state {
            // Already covered by Row 1 above. Defensive duplicate so a
            // refactor that pulls the merged-PR check out of the early
            // return does not silently drop the transition.
            PrState::Merged => {
                return Decision {
                    metadata_updates: reset_ci_fix_count,
                    ..Decision::stay(State::Completed)
                };
            }
            PrState::Closed => {
                return Decision {
                    metadata_updates: reset_ci_fix_count,
                    ..Decision::stay(State::ImplementationRunning)
                };
            }
            PrState::Open => pr,
        },
    };

    // Rows 5–9 split on the `impl_fix` `ProcessSnapshot`, mirroring
    // `decide_design_fixing`. Issue #125 lands the spawn / reply
    // emission halves so this slice no longer needs the deferred
    // owner.
    let process = match &snap.processes.impl_fix {
        None => {
            return Decision {
                spawn: Some(SpawnAction::Process {
                    kind: ProcessRunKind::ImplFix,
                    causes: impl_fix_causes_from_pr(pr, snap.ci_fix_exhausted),
                    session: SessionMode::New,
                }),
                ..Decision::stay(State::ImplementationFixing)
            };
        }
        Some(p) => p,
    };

    if process.consecutive_failures >= max_retries {
        return Decision::stay(State::Paused);
    }

    match process.state {
        ProcessRunState::Failed => Decision {
            spawn: Some(SpawnAction::Process {
                kind: ProcessRunKind::ImplFix,
                causes: process.causes.clone(),
                session: SessionMode::New,
            }),
            ..Decision::stay(State::ImplementationFixing)
        },
        ProcessRunState::Running => Decision::stay(State::ImplementationFixing),
        ProcessRunState::Succeeded => decide_impl_fixing_succeeded(process, pr, &prev.feature_name),
    }
}

/// Inner branch of `decide_impl_fixing` for the succeeded-state rows.
/// Same shape as `decide_design_fixing_succeeded`.
fn decide_impl_fixing_succeeded(
    process: &ProcessSnapshot,
    pr: &PrSnapshot,
    feature_name: &str,
) -> Decision {
    if process.is_stale {
        return Decision::stay(State::ImplementationFixing);
    }
    if let Some(pr_number) = pr.pr_number {
        let (actions, has_pending) =
            build_push_and_reply_chain(process, format!("cupola/{feature_name}/main"), pr_number);
        if has_pending {
            return Decision {
                post_processing: actions,
                ..Decision::stay(State::ImplementationFixing)
            };
        }
    } else if has_pending_thread_replies(process) {
        return Decision::stay(State::ImplementationFixing);
    }
    Decision::stay(State::ImplementationReviewWaiting)
}

/// Decide for one `Completed` issue.
///
/// `Completed` is terminal — `next_state` is always `Completed`, and
/// the transition table in `state-machine.md` defines no state-changing
/// rows here. Per `state-machine.md` and `decision.md`'s per-`next_state`
/// table, the per-cycle work is two persistent actions that re-fire
/// each cycle until the row's worktree is gone and the tracker
/// confirms the issue is closed:
///
/// - `git_actions += [CleanupWorktree { worktree_path }]` when
///   `prev.worktree_path.is_some()`.
/// - `tracker_actions += [CloseIssue]` when
///   `cfg.close_issue_on_completed && snap.issue is Open`.
///
/// Both actions are best-effort per `decision.md`'s "Fail-fast vs
/// best-effort" table: a failure logs and the row stays in `Completed`
/// so the next cycle re-emits whichever action did not stick.
pub fn decide_completed(prev: &Issue, snap: &WorldSnapshot, cfg: &DecideConfig) -> Decision {
    debug_assert_eq!(
        prev.state,
        State::Completed,
        "decide_completed called with non-Completed prev.state",
    );

    let mut decision = Decision::stay(State::Completed);

    if cfg.close_issue_on_completed && matches!(snap.issue, IssueSnapshot::Open { .. }) {
        decision.tracker_actions.push(TrackerAction::CloseIssue);
    }

    if let Some(worktree_path) = &prev.worktree_path {
        decision.git_actions.push(GitAction::CleanupWorktree {
            worktree_path: worktree_path.clone(),
        });
    }

    decision
}

#[cfg(test)]
mod tests {
    //! Row-by-row coverage of the `Idle` transition table in
    //! `docs/architecture/state-machine.md`. One test per row, in the same
    //! order the spec lists them. Helpers are deliberately tiny so each
    //! test reads as a literal restatement of its row.

    use super::*;
    use crate::domain::snapshot::{PrSnapshot, ProcessesSnapshot};

    fn idle_issue(worktree_path: Option<&str>, init_failure_count: u32) -> Issue {
        Issue::new(
            State::Idle,
            worktree_path.map(str::to_owned),
            init_failure_count,
            "issue-1",
        )
        .with_tracker_issue_number(1)
    }

    fn open_issue(has_ready_label: bool, ready_label_trusted: bool) -> IssueSnapshot {
        IssueSnapshot::Open {
            has_ready_label,
            ready_label_trusted,
            weight: None,
        }
    }

    fn snap(issue: IssueSnapshot) -> WorldSnapshot {
        WorldSnapshot {
            issue,
            design_pr: None,
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        }
    }

    fn pr(state: PrState) -> PrSnapshot {
        PrSnapshot {
            state,
            has_review_comments: false,
            ci_status: CiStatus::Unknown,
            has_conflict: false,
            pr_number: None,
            unresolved_thread_ids: Vec::new(),
        }
    }

    /// Row 1: tracker reports the issue closed → `Closed` regardless of
    /// any other field.
    #[test]
    fn idle_row_1_closed_issue_goes_to_closed() {
        let prev = idle_issue(None, 0);
        let snap = snap(IssueSnapshot::Closed);

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Closed);
    }

    /// Row 1 supersedes smart routing: even a fully initialized issue
    /// with a merged impl PR moves to `Closed` once the tracker drops it.
    #[test]
    fn idle_row_1_closed_issue_beats_smart_routing() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(IssueSnapshot::Closed);
        snap.impl_pr = Some(pr(PrState::Merged));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Closed);
    }

    /// Row 2: open issue with no ready label → stay `Idle`.
    #[test]
    fn idle_row_2_no_ready_label_stays_idle() {
        let prev = idle_issue(None, 0);
        let snap = snap(open_issue(false, false));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Idle);
    }

    /// Row 3: ready label present but untrusted → stay `Idle` and emit
    /// `RejectUntrustedReadyIssue` so Execute removes the untrusted label
    /// this cycle (T3.6). The `tracker_actions` half is asserted here in
    /// addition to `next_state` so a future regression that drops the
    /// emission shows up as a row-test failure rather than only as the
    /// integration test going red.
    #[test]
    fn idle_row_3_untrusted_ready_label_stays_idle_and_rejects() {
        let prev = idle_issue(None, 0);
        let snap = snap(open_issue(true, false));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Idle);
        assert_eq!(
            decision.tracker_actions,
            vec![TrackerAction::RejectUntrustedReadyIssue],
        );
    }

    /// Row 3 short-circuit: untrusted ready label must win even when the
    /// init retry budget is already exhausted. Without the short-circuit
    /// this issue would otherwise match row 4 (`Paused`). The
    /// `RejectUntrustedReadyIssue` action must still be emitted in this
    /// boundary case.
    #[test]
    fn idle_row_3_untrusted_ready_label_short_circuits_paused() {
        let prev = idle_issue(None, 5);
        let snap = snap(open_issue(true, false));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Idle);
        assert_eq!(
            decision.tracker_actions,
            vec![TrackerAction::RejectUntrustedReadyIssue],
        );
    }

    /// Row 4: trusted-ready, uninitialized, retry budget exhausted →
    /// `Paused`. Boundary: `>=` matches the spec, so `count == limit`
    /// pauses. The `local_actions` half is also pinned empty so a future
    /// regression that lets `InitializeWorkspace` leak into the Paused row
    /// (which `decision.md`'s per-`next_state` table forbids) shows up
    /// here, not just downstream when Execute starts spending the retry
    /// budget that was supposed to be exhausted.
    #[test]
    fn idle_row_4_trusted_uninitialized_retry_exhausted_goes_paused() {
        let prev = idle_issue(None, 3);
        let snap = snap(open_issue(true, true));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Paused);
        assert!(decision.local_actions.is_empty());
    }

    /// Row 5: trusted-ready, uninitialized, retry budget remains → stay
    /// `Idle` and emit `LocalAction::InitializeWorkspace` so Execute runs the
    /// synchronous local setup this cycle. The `local_actions` half is
    /// asserted alongside `next_state` so a future regression that drops
    /// the emission shows up as a row-test failure rather than only as the
    /// initialization integration tests (T4.2+) going red.
    #[test]
    fn idle_row_5_trusted_uninitialized_retry_under_cap_emits_initialize_workspace() {
        let prev = idle_issue(None, 2);
        let snap = snap(open_issue(true, true));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Idle);
        assert_eq!(
            decision.local_actions,
            vec![LocalAction::InitializeWorkspace],
        );
    }

    /// Row 6: smart route — initialized + merged impl PR → `Completed`.
    /// Impl PR outranks design PR, so this also covers the
    /// merged-impl-with-merged-design case.
    #[test]
    fn idle_row_6_initialized_impl_merged_goes_completed() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.impl_pr = Some(pr(PrState::Merged));
        snap.design_pr = Some(pr(PrState::Merged));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::Completed);
    }

    /// Row 7: smart route — initialized + open impl PR →
    /// `ImplementationReviewWaiting`.
    #[test]
    fn idle_row_7_initialized_impl_open_goes_impl_review_waiting() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.impl_pr = Some(pr(PrState::Open));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::ImplementationReviewWaiting);
    }

    /// Row 8: smart route — initialized + merged design PR (no impl PR
    /// yet) → `ImplementationRunning`.
    #[test]
    fn idle_row_8_initialized_design_merged_goes_impl_running() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.design_pr = Some(pr(PrState::Merged));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::ImplementationRunning);
    }

    /// Row 9: smart route — initialized + open design PR (no impl PR
    /// yet) → `DesignReviewWaiting`.
    #[test]
    fn idle_row_9_initialized_design_open_goes_design_review_waiting() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.design_pr = Some(pr(PrState::Open));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::DesignReviewWaiting);
    }

    /// Row 10: smart route — initialized with no observable PR yet →
    /// `DesignRunning` is the default fallback.
    #[test]
    fn idle_row_10_initialized_no_pr_goes_design_running() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let snap = snap(open_issue(true, true));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::DesignRunning);
    }

    /// A closed impl/design PR is *not* one of the values rows 6–9 match
    /// against (those rows fire only on `Merged` / `Open`). Per
    /// `state-machine.md` the row falls through to the default
    /// `DesignRunning` route, mirroring the same fall-through that
    /// cupola-old's initialize-running smart-route used for closed PRs.
    #[test]
    fn idle_row_10_initialized_closed_prs_fall_through_to_design_running() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.impl_pr = Some(pr(PrState::Closed));
        snap.design_pr = Some(pr(PrState::Closed));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(decision.next_state, State::DesignRunning);
    }

    /// `Decision::stay` carries no `metadata_updates` and no actions; T3.4
    /// only owns `next_state`. Pinning the no-action half of the contract
    /// guards against a future row sneaking in metadata or effects
    /// without an explicit slice covering them.
    #[test]
    fn idle_decisions_emit_no_metadata_updates_or_actions() {
        let prev = idle_issue(Some("/tmp/wt"), 0);
        let mut snap = snap(open_issue(true, true));
        snap.impl_pr = Some(pr(PrState::Open));

        let decision = decide_idle(&prev, &snap, 3);

        assert_eq!(
            decision.metadata_updates,
            crate::domain::decision::MetadataUpdates::default()
        );
        assert!(decision.local_actions.is_empty());
        assert!(decision.spawn.is_none());
        assert!(decision.post_processing.is_empty());
        assert!(decision.tracker_actions.is_empty());
        assert!(decision.git_actions.is_empty());
    }

    fn paused_issue() -> Issue {
        Issue::new(State::Paused, None, 0, "issue-1").with_tracker_issue_number(1)
    }

    fn closed_issue() -> Issue {
        Issue::new(State::Closed, None, 0, "issue-1").with_tracker_issue_number(1)
    }

    /// `Paused` row: the spec defines a single behaviour — "no
    /// snapshot-driven transitions". Only an explicit `cupola reset`
    /// command moves `Paused` back to `Idle`, and that command bypasses
    /// `decide`. The function therefore takes no snapshot at all; this
    /// test pins the only outcome `decide_paused` can produce.
    #[test]
    fn paused_row_stays_paused() {
        let prev = paused_issue();

        let decision = decide_paused(&prev);

        assert_eq!(decision.next_state, State::Paused);
    }

    /// `Paused` decisions emit no metadata updates and no actions per
    /// `decision.md`'s per-`next_state` table. Pinning the empty-action
    /// shape mirrors the `idle_decisions_emit_no_metadata_updates_or_actions`
    /// guard for the `Idle` rows.
    #[test]
    fn paused_decisions_emit_no_metadata_updates_or_actions() {
        let prev = paused_issue();

        let decision = decide_paused(&prev);

        assert_eq!(
            decision.metadata_updates,
            crate::domain::decision::MetadataUpdates::default()
        );
        assert!(decision.local_actions.is_empty());
        assert!(decision.spawn.is_none());
        assert!(decision.post_processing.is_empty());
        assert!(decision.tracker_actions.is_empty());
        assert!(decision.git_actions.is_empty());
    }

    /// `Closed` row: the spec defines a single behaviour — "no
    /// snapshot-driven transitions", and explicitly notes that reopening
    /// the tracker issue alone has no Cupola effect (`Closed -> Idle`
    /// needs both a reopen *and* `cupola reset`). Because `decide_closed`
    /// does not consume the snapshot, this single test pins the only
    /// outcome the function can produce; the reopen-doesn't-help guarantee
    /// is enforced by the type system rather than the assertion.
    #[test]
    fn closed_row_stays_closed() {
        let prev = closed_issue();

        let decision = decide_closed(&prev);

        assert_eq!(decision.next_state, State::Closed);
    }

    /// `Closed` decisions emit no metadata updates and no actions per
    /// `decision.md`'s per-`next_state` table.
    #[test]
    fn closed_decisions_emit_no_metadata_updates_or_actions() {
        let prev = closed_issue();

        let decision = decide_closed(&prev);

        assert_eq!(
            decision.metadata_updates,
            crate::domain::decision::MetadataUpdates::default()
        );
        assert!(decision.local_actions.is_empty());
        assert!(decision.spawn.is_none());
        assert!(decision.post_processing.is_empty());
        assert!(decision.tracker_actions.is_empty());
        assert!(decision.git_actions.is_empty());
    }

    // -- DesignRunning rows ------------------------------------------------
    //
    // Row-by-row coverage of the `DesignRunning` transition table in
    // `state-machine.md`. Helpers are kept tiny so each test reads as a
    // literal restatement of its row.

    const FEATURE_NAME: &str = "issue-37";
    const BASE_BRANCH: &str = "main";
    const STRIP_CLOSE_KEYWORDS: bool = true;

    fn design_running_issue() -> Issue {
        Issue::new(
            State::DesignRunning,
            Some("/tmp/wt".to_owned()),
            0,
            FEATURE_NAME,
        )
        .with_tracker_issue_number(37)
    }

    fn design_review_waiting_issue() -> Issue {
        Issue::new(
            State::DesignReviewWaiting,
            Some("/tmp/wt".to_owned()),
            0,
            FEATURE_NAME,
        )
        .with_tracker_issue_number(37)
    }

    fn design_process(state: ProcessRunState, consecutive_failures: u32) -> ProcessSnapshot {
        ProcessSnapshot {
            run_id: 100,
            state,
            is_stale: false,
            acted_on_output: false,
            parsed_output: None,
            consecutive_failures,
            index: None,
            session_id: None,
            delivered_thread_ids: Vec::new(),
            causes: Vec::new(),
        }
    }

    fn pr_draft() -> ParsedOutput {
        ParsedOutput::PrDraft {
            pr_title: "Design draft".into(),
            pr_body: "design body".into(),
        }
    }

    fn snap_with_design(process: ProcessSnapshot) -> WorldSnapshot {
        WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: None,
            processes: ProcessesSnapshot {
                design: Some(process),
                design_fix: None,
                impl_: None,
                impl_fix: None,
            },
            ci_fix_exhausted: false,
        }
    }

    fn pr_with_review_comments(state: PrState, has_review_comments: bool) -> PrSnapshot {
        PrSnapshot {
            state,
            has_review_comments,
            ci_status: CiStatus::Unknown,
            has_conflict: false,
            pr_number: None,
            unresolved_thread_ids: Vec::new(),
        }
    }

    fn call_design_running(prev: &Issue, snap: &WorldSnapshot) -> Decision {
        decide_design_running(prev, snap, 3, BASE_BRANCH, STRIP_CLOSE_KEYWORDS)
    }

    /// Row 1: tracker reports the issue closed → `Closed` regardless of
    /// any other field.
    #[test]
    fn design_running_row_1_closed_issue_goes_to_closed() {
        let prev = design_running_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Closed,
            design_pr: None,
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::Closed);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 1 supersedes everything: even a successful run with a `PrDraft`
    /// must move to `Closed` once the tracker drops the issue. Without the
    /// short-circuit this would otherwise match the `Push + CreatePr` row.
    #[test]
    fn design_running_row_1_closed_issue_beats_push_create_pr_row() {
        let prev = design_running_issue();
        let mut snap = snap_with_design(ProcessSnapshot {
            parsed_output: Some(pr_draft()),
            ..design_process(ProcessRunState::Succeeded, 0)
        });
        snap.issue = IssueSnapshot::Closed;

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::Closed);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 2: consecutive failures hit the cap → `Paused`. Boundary: `>=`
    /// matches the spec, so `count == limit` pauses.
    #[test]
    fn design_running_row_2_consecutive_failures_at_cap_goes_paused() {
        let prev = design_running_issue();
        let snap = snap_with_design(design_process(ProcessRunState::Failed, 3));

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::Paused);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 3: failed run under the retry cap → stay `DesignRunning` so
    /// the spawn-pool admission slice can re-spawn Design next cycle.
    #[test]
    fn design_running_row_3_failed_under_cap_stays_design_running() {
        let prev = design_running_issue();
        let snap = snap_with_design(design_process(ProcessRunState::Failed, 1));

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignRunning);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 4: succeeded with `PrDraft`, not yet acted on, and no design
    /// PR → emit `Push + CreatePr` in field order with title / body
    /// taken from the `PrDraft` payload.
    #[test]
    fn design_running_row_4_succeeded_pr_draft_emits_push_and_create_pr() {
        let prev = design_running_issue();
        let process = ProcessSnapshot {
            run_id: 4242,
            parsed_output: Some(ParsedOutput::PrDraft {
                pr_title: "Design: T6.5".into(),
                pr_body: "closes #37".into(),
            }),
            ..design_process(ProcessRunState::Succeeded, 0)
        };
        let snap = snap_with_design(process);

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignRunning);
        let expected_branch = format!("cupola/{FEATURE_NAME}/design");
        assert_eq!(decision.post_processing.len(), 2);
        assert_eq!(
            decision.post_processing[0],
            PostProcessingAction::Push {
                run_id: 4242,
                branch: expected_branch.clone(),
            },
        );
        assert_eq!(
            decision.post_processing[1],
            PostProcessingAction::CreatePr {
                run_id: 4242,
                head: expected_branch,
                base: BASE_BRANCH.into(),
                title: "Design: T6.5".into(),
                body: "closes #37".into(),
                strip_close_keywords: STRIP_CLOSE_KEYWORDS,
            },
        );
    }

    /// Stale runs are ignored when evaluating Row 4 per `decision.md`'s
    /// "Stale runs are ignored" rule. Even with `parsed_output = PrDraft`
    /// and `acted_on_output = false`, a stale run must NOT emit
    /// `Push + CreatePr`. Pinning this row guards against a regression
    /// that drops the explicit `is_stale` guard and starts relying solely
    /// on Resolve clearing `parsed_output` for stale rows.
    #[test]
    fn design_running_row_4_stale_succeeded_run_does_not_emit() {
        let prev = design_running_issue();
        let process = ProcessSnapshot {
            is_stale: true,
            parsed_output: Some(pr_draft()),
            ..design_process(ProcessRunState::Succeeded, 0)
        };
        let snap = snap_with_design(process);

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignRunning);
        assert!(decision.post_processing.is_empty());
    }

    /// `acted_on_output = true` blocks Row 4 even when `parsed_output`
    /// still carries a `PrDraft`: Decide's gate is `acted_on_output`,
    /// matching `mark_pr_created`'s post-condition (`acted_on_output = 1`
    /// after the deferred persist write).
    #[test]
    fn design_running_row_4_acted_on_output_blocks_emit() {
        let prev = design_running_issue();
        let process = ProcessSnapshot {
            acted_on_output: true,
            parsed_output: Some(pr_draft()),
            ..design_process(ProcessRunState::Succeeded, 0)
        };
        let snap = snap_with_design(process);

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignRunning);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 5: succeeded + design PR merged → `ImplementationRunning`.
    /// Merge outranks the post-processing emission; even a row that
    /// would otherwise match Row 4 (no `acted_on_output`, fresh
    /// `PrDraft`) must move on once the PR is in.
    #[test]
    fn design_running_row_5_succeeded_pr_merged_goes_impl_running() {
        let prev = design_running_issue();
        let mut snap = snap_with_design(ProcessSnapshot {
            parsed_output: Some(pr_draft()),
            ..design_process(ProcessRunState::Succeeded, 0)
        });
        snap.design_pr = Some(pr_with_review_comments(PrState::Merged, false));

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 6: succeeded + design PR closed → stay `DesignRunning`. The
    /// spawn-pool admission slice will re-emit Design on the next cycle.
    #[test]
    fn design_running_row_6_succeeded_pr_closed_stays_design_running() {
        let prev = design_running_issue();
        let mut snap = snap_with_design(ProcessSnapshot {
            parsed_output: Some(pr_draft()),
            ..design_process(ProcessRunState::Succeeded, 0)
        });
        snap.design_pr = Some(pr_with_review_comments(PrState::Closed, false));

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignRunning);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 7: succeeded + design PR open → `DesignReviewWaiting`.
    #[test]
    fn design_running_row_7_succeeded_pr_open_goes_review_waiting() {
        let prev = design_running_issue();
        let mut snap = snap_with_design(ProcessSnapshot {
            parsed_output: Some(pr_draft()),
            ..design_process(ProcessRunState::Succeeded, 0)
        });
        snap.design_pr = Some(pr_with_review_comments(PrState::Open, false));

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignReviewWaiting);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 8: no design process recorded yet → stay `DesignRunning` so
    /// the spawn-pool admission slice can spawn Design next cycle.
    #[test]
    fn design_running_row_8_no_process_stays_design_running() {
        let prev = design_running_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignRunning);
        assert!(decision.post_processing.is_empty());
    }

    /// Implicit Running row (not numbered in the spec but listed as the
    /// fall-through "no spawn, no transition"): a still-running design
    /// process holds in `DesignRunning` without emitting actions.
    #[test]
    fn design_running_running_process_stays_design_running() {
        let prev = design_running_issue();
        let snap = snap_with_design(design_process(ProcessRunState::Running, 0));

        let decision = call_design_running(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignRunning);
        assert!(decision.post_processing.is_empty());
        assert!(decision.spawn.is_none());
    }

    // -- DesignReviewWaiting rows ------------------------------------------

    /// Row 1: tracker close beats every other row. `ci_fix_count` is
    /// unchanged per the per-row table.
    #[test]
    fn design_review_waiting_row_1_closed_issue_goes_to_closed() {
        let prev = design_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Closed,
            design_pr: Some(pr_with_review_comments(PrState::Open, true)),
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_design_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::Closed);
        assert_eq!(decision.metadata_updates.ci_fix_count, None);
    }

    /// Row 2: design PR merged → `ImplementationRunning` and reset
    /// `ci_fix_count`. Per issue #219, the merge transition must also
    /// emit `CheckoutBranch` so the worktree advances off the design
    /// branch as part of the transition rather than waiting for the
    /// next cycle's `decide_impl_running` to fire.
    #[test]
    fn design_review_waiting_row_2_pr_merged_goes_impl_running_with_reset() {
        let prev = design_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: Some(pr_with_review_comments(PrState::Merged, false)),
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_design_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
        assert_eq!(
            decision.local_actions,
            vec![LocalAction::CheckoutBranch {
                branch: format!("cupola/{FEATURE_NAME}/main"),
            }],
        );
    }

    /// Row 3: design PR closed → `DesignRunning` and reset
    /// `ci_fix_count`.
    #[test]
    fn design_review_waiting_row_3_pr_closed_goes_design_running_with_reset() {
        let prev = design_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: Some(pr_with_review_comments(PrState::Closed, false)),
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_design_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignRunning);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    }

    /// Row 4: open + `has_review_comments` → `DesignFixing` and reset
    /// `ci_fix_count`.
    #[test]
    fn design_review_waiting_row_4_review_comments_goes_design_fixing_with_reset() {
        let prev = design_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: Some(pr_with_review_comments(PrState::Open, true)),
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_design_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignFixing);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    }

    /// Row 5: design PR observation vanished → `DesignRunning`.
    /// `ci_fix_count` is unchanged per the per-row table.
    #[test]
    fn design_review_waiting_row_5_no_pr_goes_design_running() {
        let prev = design_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_design_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignRunning);
        assert_eq!(decision.metadata_updates.ci_fix_count, None);
    }

    /// Open PR with no review comments → quiescent `DesignReviewWaiting`.
    /// `ci_fix_count` unchanged. Pinning this also asserts that
    /// design-phase CI/conflict are intentionally ignored: the row makes
    /// no decision regardless of PR-side CI/conflict fields once those
    /// land.
    #[test]
    fn design_review_waiting_open_pr_without_review_comments_stays_waiting() {
        let prev = design_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: Some(pr_with_review_comments(PrState::Open, false)),
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_design_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::DesignReviewWaiting);
        assert_eq!(decision.metadata_updates.ci_fix_count, None);
        assert!(decision.post_processing.is_empty());
        assert!(decision.tracker_actions.is_empty());
    }

    /// Priority guard: merge outranks closed outranks review even when
    /// the PR carries `has_review_comments = true`. Without this guard a
    /// regression that reorders the rows would move a merged-with-review
    /// PR to `DesignFixing` instead of `ImplementationRunning`.
    #[test]
    fn design_review_waiting_priority_merge_beats_closed_beats_review() {
        let prev = design_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: Some(pr_with_review_comments(PrState::Merged, true)),
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_design_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    }

    // -- ImplementationRunning rows ----------------------------------------
    //
    // Row-by-row coverage of the `ImplementationRunning` transition table in
    // `state-machine.md`. Mirrors the `DesignRunning` block above, with the
    // two impl-side specifics asserted explicitly: (1) merge outranks issue
    // close (the spec note "Merge outranks issue close here and in every
    // implementation-phase state"), and (2) the post-processing branch
    // emits `cupola/{feature_name}/main` with `strip_close_keywords = false`.

    fn impl_running_issue() -> Issue {
        Issue::new(
            State::ImplementationRunning,
            Some("/tmp/wt".to_owned()),
            0,
            FEATURE_NAME,
        )
        .with_tracker_issue_number(37)
    }

    fn impl_review_waiting_issue() -> Issue {
        Issue::new(
            State::ImplementationReviewWaiting,
            Some("/tmp/wt".to_owned()),
            0,
            FEATURE_NAME,
        )
        .with_tracker_issue_number(37)
    }

    fn impl_process(state: ProcessRunState, consecutive_failures: u32) -> ProcessSnapshot {
        ProcessSnapshot {
            run_id: 200,
            state,
            is_stale: false,
            acted_on_output: false,
            parsed_output: None,
            consecutive_failures,
            index: None,
            session_id: None,
            delivered_thread_ids: Vec::new(),
            causes: Vec::new(),
        }
    }

    fn impl_pr_draft() -> ParsedOutput {
        ParsedOutput::PrDraft {
            pr_title: "Impl draft".into(),
            pr_body: "impl body".into(),
        }
    }

    fn snap_with_impl(process: ProcessSnapshot) -> WorldSnapshot {
        WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: None,
            processes: ProcessesSnapshot {
                design: None,
                design_fix: None,
                impl_: Some(process),
                impl_fix: None,
            },
            ci_fix_exhausted: false,
        }
    }

    fn call_impl_running(prev: &Issue, snap: &WorldSnapshot) -> Decision {
        decide_impl_running(prev, snap, 3, BASE_BRANCH)
    }

    /// Row 1: merged impl PR → `Completed`. Per `state-machine.md`'s "Merge
    /// outranks issue close here and in every implementation-phase state",
    /// this row outranks every other, including the issue-closed
    /// short-circuit. Without the priority a merged PR could be swallowed
    /// by a tracker-side close that races the merge.
    #[test]
    fn impl_running_row_1_merged_pr_goes_completed() {
        let prev = impl_running_issue();
        let mut snap = snap_with_impl(impl_process(ProcessRunState::Succeeded, 0));
        snap.impl_pr = Some(pr_with_review_comments(PrState::Merged, false));

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::Completed);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 1 supersedes Row 2: a merged impl PR must drive `Completed` even
    /// when the tracker now reports the issue closed. Pinning this guards
    /// against a regression that swaps the two short-circuits and silently
    /// loses the merge transition.
    #[test]
    fn impl_running_row_1_merged_pr_beats_closed_issue() {
        let prev = impl_running_issue();
        let mut snap = snap_with_impl(impl_process(ProcessRunState::Succeeded, 0));
        snap.issue = IssueSnapshot::Closed;
        snap.impl_pr = Some(pr_with_review_comments(PrState::Merged, false));

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::Completed);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 2: tracker reports the issue closed (and no merged PR) →
    /// `Closed`. Mirrors `decide_design_running`'s row 1.
    #[test]
    fn impl_running_row_2_closed_issue_goes_to_closed() {
        let prev = impl_running_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Closed,
            design_pr: None,
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::Closed);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 2 also beats the post-processing row: even a successful run
    /// with `PrDraft` must move to `Closed` when the tracker drops the
    /// issue and no merge has happened.
    #[test]
    fn impl_running_row_2_closed_issue_beats_push_create_pr_row() {
        let prev = impl_running_issue();
        let mut snap = snap_with_impl(ProcessSnapshot {
            parsed_output: Some(impl_pr_draft()),
            ..impl_process(ProcessRunState::Succeeded, 0)
        });
        snap.issue = IssueSnapshot::Closed;

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::Closed);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 3: consecutive failures hit the cap → `Paused`. Boundary: `>=`
    /// matches the spec, so `count == limit` pauses.
    #[test]
    fn impl_running_row_3_consecutive_failures_at_cap_goes_paused() {
        let prev = impl_running_issue();
        let snap = snap_with_impl(impl_process(ProcessRunState::Failed, 3));

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::Paused);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 4: failed run under the retry cap → stay `ImplementationRunning`
    /// so the spawn-pool admission slice can re-spawn Impl next cycle.
    #[test]
    fn impl_running_row_4_failed_under_cap_stays_impl_running() {
        let prev = impl_running_issue();
        let snap = snap_with_impl(impl_process(ProcessRunState::Failed, 1));

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 5: succeeded with `PrDraft`, not yet acted on, and no impl PR →
    /// emit `Push + CreatePr` in field order. The branch is
    /// `cupola/{feature_name}/main` and `strip_close_keywords = false`,
    /// matching `docs/architecture/decision.md`'s impl-side conventions.
    #[test]
    fn impl_running_row_5_succeeded_pr_draft_emits_push_and_create_pr() {
        let prev = impl_running_issue();
        let process = ProcessSnapshot {
            run_id: 5151,
            parsed_output: Some(ParsedOutput::PrDraft {
                pr_title: "Impl: T6.6".into(),
                pr_body: "closes #38".into(),
            }),
            ..impl_process(ProcessRunState::Succeeded, 0)
        };
        let snap = snap_with_impl(process);

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        let expected_branch = format!("cupola/{FEATURE_NAME}/main");
        assert_eq!(decision.post_processing.len(), 2);
        assert_eq!(
            decision.post_processing[0],
            PostProcessingAction::Push {
                run_id: 5151,
                branch: expected_branch.clone(),
            },
        );
        assert_eq!(
            decision.post_processing[1],
            PostProcessingAction::CreatePr {
                run_id: 5151,
                head: expected_branch,
                base: BASE_BRANCH.into(),
                title: "Impl: T6.6".into(),
                body: "closes #38".into(),
                strip_close_keywords: false,
            },
        );
    }

    /// Stale runs are ignored on Row 5 per `decision.md`'s "Stale runs are
    /// ignored" rule. Even with `parsed_output = PrDraft` and
    /// `acted_on_output = false`, a stale run must NOT emit
    /// `Push + CreatePr`. Mirrors the design-side stale guard.
    #[test]
    fn impl_running_row_5_stale_succeeded_run_does_not_emit() {
        let prev = impl_running_issue();
        let process = ProcessSnapshot {
            is_stale: true,
            parsed_output: Some(impl_pr_draft()),
            ..impl_process(ProcessRunState::Succeeded, 0)
        };
        let snap = snap_with_impl(process);

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        assert!(decision.post_processing.is_empty());
    }

    /// `acted_on_output = true` blocks Row 5 even when `parsed_output`
    /// still carries a `PrDraft`: Decide's gate is `acted_on_output`,
    /// matching `mark_pr_created`'s post-condition.
    #[test]
    fn impl_running_row_5_acted_on_output_blocks_emit() {
        let prev = impl_running_issue();
        let process = ProcessSnapshot {
            acted_on_output: true,
            parsed_output: Some(impl_pr_draft()),
            ..impl_process(ProcessRunState::Succeeded, 0)
        };
        let snap = snap_with_impl(process);

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 6: succeeded + impl PR open → `ImplementationReviewWaiting`.
    /// The post-processing chain stays empty because the PR already exists.
    #[test]
    fn impl_running_row_6_succeeded_pr_open_goes_review_waiting() {
        let prev = impl_running_issue();
        let mut snap = snap_with_impl(ProcessSnapshot {
            parsed_output: Some(impl_pr_draft()),
            ..impl_process(ProcessRunState::Succeeded, 0)
        });
        snap.impl_pr = Some(pr_with_review_comments(PrState::Open, false));

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationReviewWaiting);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 7: succeeded + impl PR closed → stay `ImplementationRunning`.
    /// The spawn-pool admission slice will re-emit Impl on the next cycle.
    #[test]
    fn impl_running_row_7_succeeded_pr_closed_stays_impl_running() {
        let prev = impl_running_issue();
        let mut snap = snap_with_impl(ProcessSnapshot {
            parsed_output: Some(impl_pr_draft()),
            ..impl_process(ProcessRunState::Succeeded, 0)
        });
        snap.impl_pr = Some(pr_with_review_comments(PrState::Closed, false));

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        assert!(decision.post_processing.is_empty());
    }

    /// Row 8: no impl process recorded yet → stay `ImplementationRunning`
    /// so the spawn-pool admission slice can spawn Impl next cycle.
    #[test]
    fn impl_running_row_8_no_process_stays_impl_running() {
        let prev = impl_running_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        assert!(decision.post_processing.is_empty());
    }

    /// Implicit Running row (not numbered in the spec): a still-running
    /// impl process holds in `ImplementationRunning` without emitting
    /// actions. Mirrors `design_running_running_process_stays_design_running`.
    #[test]
    fn impl_running_running_process_stays_impl_running() {
        let prev = impl_running_issue();
        let snap = snap_with_impl(impl_process(ProcessRunState::Running, 0));

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        assert!(decision.post_processing.is_empty());
        assert!(decision.spawn.is_none());
    }

    /// Issue #219: Row 8 (no impl process) must emit `CheckoutBranch`
    /// ahead of the Impl spawn so the agent's commits land on
    /// `cupola/{feature_name}/main` instead of the design branch the
    /// worktree was left on after the design PR merged. Pinning this in
    /// the row test guards the local_actions order — `CheckoutBranch`
    /// must arrive in the same Decision as the spawn so Execute runs
    /// it before `execute_spawn` (the cycle dispatches local_actions
    /// strictly before spawn).
    #[test]
    fn impl_running_row_8_no_process_emits_checkout_before_impl_spawn() {
        let prev = impl_running_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(
            decision.local_actions,
            vec![LocalAction::CheckoutBranch {
                branch: format!("cupola/{FEATURE_NAME}/main"),
            }],
        );
        assert!(matches!(
            decision.spawn,
            Some(SpawnAction::Process {
                kind: ProcessRunKind::Impl,
                ..
            })
        ));
    }

    /// Issue #219: Row 4 (failed run under cap) must also emit
    /// `CheckoutBranch` so a re-spawn after a previous failed Impl run
    /// lands on `cupola/{feature_name}/main`. The checkout adapter is
    /// idempotent on a branch that is already current, so emitting
    /// defensively across every Impl spawn row is correct.
    #[test]
    fn impl_running_row_4_failed_under_cap_emits_checkout_before_impl_spawn() {
        let prev = impl_running_issue();
        let snap = snap_with_impl(impl_process(ProcessRunState::Failed, 1));

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(
            decision.local_actions,
            vec![LocalAction::CheckoutBranch {
                branch: format!("cupola/{FEATURE_NAME}/main"),
            }],
        );
        assert!(matches!(
            decision.spawn,
            Some(SpawnAction::Process {
                kind: ProcessRunKind::Impl,
                ..
            })
        ));
    }

    /// Issue #219: Row 7 (succeeded + impl PR closed) re-spawns Impl
    /// and therefore must also emit the checkout. Without it, the
    /// re-spawn lands on whatever branch the closed PR was based on
    /// rather than `cupola/{feature_name}/main`.
    #[test]
    fn impl_running_row_7_succeeded_pr_closed_emits_checkout_before_impl_spawn() {
        let prev = impl_running_issue();
        let mut snap = snap_with_impl(ProcessSnapshot {
            parsed_output: Some(impl_pr_draft()),
            ..impl_process(ProcessRunState::Succeeded, 0)
        });
        snap.impl_pr = Some(pr_with_review_comments(PrState::Closed, false));

        let decision = call_impl_running(&prev, &snap);

        assert_eq!(
            decision.local_actions,
            vec![LocalAction::CheckoutBranch {
                branch: format!("cupola/{FEATURE_NAME}/main"),
            }],
        );
        assert!(matches!(
            decision.spawn,
            Some(SpawnAction::Process {
                kind: ProcessRunKind::Impl,
                ..
            })
        ));
    }

    // -- ImplementationReviewWaiting rows ---------------------------------
    //
    // Coverage of the rows that land in this slice. Per the doc comment on
    // `decide_impl_review_waiting`, the CI failure / conflict rows
    // (`ci_status == failure`, `has_conflict`, with /without
    // `ci_fix_exhausted`) are deferred to T7.6 because that slice owns the
    // `ci_fix_count` increment / reset semantics end-to-end. The rows
    // exercised here are merge / closed-issue / closed-PR / review-comments
    // / no-PR / open-quiescent.

    /// Row 1: merged impl PR → `Completed` and reset `ci_fix_count`. Merge
    /// outranks every other row, including the tracker-close short-circuit.
    #[test]
    fn impl_review_waiting_row_1_merged_pr_goes_completed_with_reset() {
        let prev = impl_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: Some(pr_with_review_comments(PrState::Merged, false)),
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::Completed);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    }

    /// Row 1 supersedes Row 2: even if the tracker reports the issue
    /// closed, a merged impl PR must still drive `Completed`. Mirrors the
    /// `impl_running_row_1_merged_pr_beats_closed_issue` priority guard.
    #[test]
    fn impl_review_waiting_row_1_merged_pr_beats_closed_issue() {
        let prev = impl_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Closed,
            design_pr: None,
            impl_pr: Some(pr_with_review_comments(PrState::Merged, false)),
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::Completed);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    }

    /// Row 2: tracker close (no merged PR) → `Closed`, `ci_fix_count`
    /// unchanged per the per-row table.
    #[test]
    fn impl_review_waiting_row_2_closed_issue_goes_to_closed() {
        let prev = impl_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Closed,
            design_pr: None,
            impl_pr: Some(pr_with_review_comments(PrState::Open, true)),
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::Closed);
        assert_eq!(decision.metadata_updates.ci_fix_count, None);
    }

    /// Row 3: impl PR closed → `ImplementationRunning` and reset
    /// `ci_fix_count`.
    #[test]
    fn impl_review_waiting_row_3_pr_closed_goes_impl_running_with_reset() {
        let prev = impl_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: Some(pr_with_review_comments(PrState::Closed, false)),
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    }

    /// Row 4: open + `has_review_comments` → `ImplementationFixing` and
    /// reset `ci_fix_count`.
    #[test]
    fn impl_review_waiting_row_4_review_comments_goes_impl_fixing_with_reset() {
        let prev = impl_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: Some(pr_with_review_comments(PrState::Open, true)),
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationFixing);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    }

    /// Row 9: impl PR observation vanished → `ImplementationRunning`,
    /// `ci_fix_count` unchanged. Mirrors
    /// `decide_design_review_waiting`'s row 5.
    #[test]
    fn impl_review_waiting_row_9_no_pr_goes_impl_running() {
        let prev = impl_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: None,
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationRunning);
        assert_eq!(decision.metadata_updates.ci_fix_count, None);
    }

    /// Open PR with no review comments → quiescent
    /// `ImplementationReviewWaiting`, `ci_fix_count` unchanged. The
    /// CI/conflict rows that would otherwise fire on this row are deferred
    /// to T7.6.
    #[test]
    fn impl_review_waiting_open_pr_without_review_comments_stays_waiting() {
        let prev = impl_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: Some(pr_with_review_comments(PrState::Open, false)),
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationReviewWaiting);
        assert_eq!(decision.metadata_updates.ci_fix_count, None);
        assert!(decision.post_processing.is_empty());
        assert!(decision.tracker_actions.is_empty());
    }

    /// Priority guard: merge outranks closed outranks review even when the
    /// PR carries `has_review_comments = true`. Without this guard a
    /// regression that reorders the rows would move a merged-with-review
    /// PR to `ImplementationFixing` instead of `Completed`. Mirrors the
    /// design-side priority guard.
    #[test]
    fn impl_review_waiting_priority_merge_beats_closed_beats_review() {
        let prev = impl_review_waiting_issue();
        let snap = WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: Some(pr_with_review_comments(PrState::Merged, true)),
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted: false,
        };

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::Completed);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    }

    // -- T7.6 ImplementationReviewWaiting CI/conflict rows ---------------
    //
    // Coverage of rows 5–8 of `state-machine.md`'s
    // `ImplementationReviewWaiting` table. The increment / reset
    // semantics for `ci_fix_count` are owned by this slice: rows 5–6
    // bump the persisted count by exactly one and route to
    // `ImplementationFixing`; rows 7–8 (the same PR-side input but with
    // the budget exhausted) keep the count and stay in
    // `ImplementationReviewWaiting`. The `causes ⊇ {CiFailure / Conflict}`
    // half of the spec table is owned by the slice that wires
    // `SpawnAction::Process { ImplFix, .. }` emission, just as the
    // existing review-comment row defers its `causes ⊇ {ReviewComments}`
    // emission. The row tests here pin `next_state` and
    // `metadata_updates.ci_fix_count` only.

    fn impl_pr_with_ci_status_conflict(
        state: PrState,
        has_review_comments: bool,
        ci_status: CiStatus,
        has_conflict: bool,
    ) -> PrSnapshot {
        PrSnapshot {
            state,
            has_review_comments,
            ci_status,
            has_conflict,
            pr_number: None,
            unresolved_thread_ids: Vec::new(),
        }
    }

    fn snap_impl_pr(impl_pr: PrSnapshot, ci_fix_exhausted: bool) -> WorldSnapshot {
        WorldSnapshot {
            issue: IssueSnapshot::Open {
                has_ready_label: true,
                ready_label_trusted: true,
                weight: None,
            },
            design_pr: None,
            impl_pr: Some(impl_pr),
            processes: ProcessesSnapshot::default(),
            ci_fix_exhausted,
        }
    }

    /// Row 5: open impl PR + `ci_status == Failure` + `!ci_fix_exhausted`
    /// → `ImplementationFixing`, `ci_fix_count = prev + 1`. Asserts the
    /// increment is computed against `prev.ci_fix_count` rather than
    /// hard-coded to 1, which is the contract `decide`'s callers (Persist)
    /// rely on.
    #[test]
    fn impl_review_waiting_row_5_ci_failure_unbudgeted_increments_and_fixes() {
        let prev = impl_review_waiting_issue().with_ci_fix_count(1);
        let snap = snap_impl_pr(
            impl_pr_with_ci_status_conflict(PrState::Open, false, CiStatus::Failure, false),
            false,
        );

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationFixing);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(2));
    }

    /// Row 5 boundary: a fresh `prev.ci_fix_count = 0` increments to 1.
    /// Pinning the boundary value separately so a regression that
    /// hard-codes the new value to a specific constant cannot accidentally
    /// pass against a single test.
    #[test]
    fn impl_review_waiting_row_5_ci_failure_from_zero_increments_to_one() {
        let prev = impl_review_waiting_issue();
        let snap = snap_impl_pr(
            impl_pr_with_ci_status_conflict(PrState::Open, false, CiStatus::Failure, false),
            false,
        );

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationFixing);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(1));
    }

    /// Row 6: open impl PR + `has_conflict` + `!ci_fix_exhausted` →
    /// `ImplementationFixing`, `ci_fix_count = prev + 1`. Mirrors row 5
    /// for the conflict half of the spec.
    #[test]
    fn impl_review_waiting_row_6_conflict_unbudgeted_increments_and_fixes() {
        let prev = impl_review_waiting_issue().with_ci_fix_count(2);
        let snap = snap_impl_pr(
            impl_pr_with_ci_status_conflict(PrState::Open, false, CiStatus::Unknown, true),
            false,
        );

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationFixing);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(3));
    }

    /// Row 7: open impl PR + `ci_status == Failure` + `ci_fix_exhausted`
    /// → stay `ImplementationReviewWaiting`, `ci_fix_count` unchanged.
    /// Asserting `None` (unchanged) rather than `Some(prev)` matches the
    /// `MetadataUpdates` contract: the spec's "unchanged" is encoded as
    /// "do not write".
    #[test]
    fn impl_review_waiting_row_7_ci_failure_exhausted_stays_waiting_unchanged() {
        let prev = impl_review_waiting_issue().with_ci_fix_count(3);
        let snap = snap_impl_pr(
            impl_pr_with_ci_status_conflict(PrState::Open, false, CiStatus::Failure, false),
            true,
        );

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationReviewWaiting);
        assert_eq!(decision.metadata_updates.ci_fix_count, None);
    }

    /// Row 8: open impl PR + `has_conflict` + `ci_fix_exhausted` → stay
    /// `ImplementationReviewWaiting`, `ci_fix_count` unchanged. Mirrors
    /// row 7 for the conflict half.
    #[test]
    fn impl_review_waiting_row_8_conflict_exhausted_stays_waiting_unchanged() {
        let prev = impl_review_waiting_issue().with_ci_fix_count(3);
        let snap = snap_impl_pr(
            impl_pr_with_ci_status_conflict(PrState::Open, false, CiStatus::Unknown, true),
            true,
        );

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationReviewWaiting);
        assert_eq!(decision.metadata_updates.ci_fix_count, None);
    }

    /// Priority guard: review comments outrank CI/conflict per the
    /// spec's "merge > closed > trusted review > CI > conflict" ordering
    /// (`state-machine.md`). A PR carrying both `has_review_comments` and
    /// `ci_status == Failure` must take Row 4's review-comment path:
    /// `ImplementationFixing` with `ci_fix_count` reset to 0, *not*
    /// incremented. Without this guard a future refactor that reorders
    /// the CI branch above the review branch would silently start
    /// charging review-comment iterations against the CI budget.
    #[test]
    fn impl_review_waiting_review_comments_outrank_ci_failure() {
        let prev = impl_review_waiting_issue().with_ci_fix_count(2);
        let snap = snap_impl_pr(
            impl_pr_with_ci_status_conflict(PrState::Open, true, CiStatus::Failure, true),
            false,
        );

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationFixing);
        assert_eq!(decision.metadata_updates.ci_fix_count, Some(0));
    }

    /// `CiStatus::Ok` and `has_conflict == false` together describe the
    /// quiescent open-PR fall-through. Pinning this row guards against a
    /// regression that treats `Unknown` (the pre-T7.6 default) and `Ok`
    /// asymmetrically. Both must hold in `ImplementationReviewWaiting`
    /// with no metadata write.
    #[test]
    fn impl_review_waiting_ci_ok_no_conflict_stays_waiting_unchanged() {
        let prev = impl_review_waiting_issue().with_ci_fix_count(1);
        let snap = snap_impl_pr(
            impl_pr_with_ci_status_conflict(PrState::Open, false, CiStatus::Ok, false),
            false,
        );

        let decision = decide_impl_review_waiting(&prev, &snap);

        assert_eq!(decision.next_state, State::ImplementationReviewWaiting);
        assert_eq!(decision.metadata_updates.ci_fix_count, None);
    }
}
