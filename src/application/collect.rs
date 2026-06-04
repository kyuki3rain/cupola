//! Collect phase of the polling loop.
//!
//! Authoritative for: R-PL.* (Collect) and R-IT.* observation rules covered
//! by the slices that have landed so far. T3.1 owns the open-vs-closed
//! `IssueSnapshot` distinction; T3.2 layers the ready-label trust check on
//! top so the per-`Idle` row also carries a real `ready_label_trusted`
//! verdict.
//!
//! See `docs/architecture/polling-loop.md` (Phase 3),
//! `docs/architecture/world-snapshot.md`, and `docs/architecture/tracker.md`
//! (trust judgement + failure semantics).
//!
//! Trust check rules implemented here:
//!
//! - `check_label_actor` is invoked **only** when the issue is open in the
//!   tracker view, the persisted state is `Idle`, and the open-set record
//!   reports `has_ready_label = true`. All three conditions must hold; per
//!   `world-snapshot.md` the value is inert in every other situation, and
//!   per `tracker.md` calling the API for a non-`Idle` state would burn the
//!   per-issue trust-check budget on a verdict `decide` would discard.
//! - Trust-check **failure** is a cycle-skip signal, not an `Untrusted`
//!   verdict: the affected issue is dropped from the returned snapshots
//!   entirely so `decide` never sees a forged untrusted result for it. The
//!   security rule from `tracker.md` is encoded at this layer because the
//!   `Tracker::check_label_actor` return type intentionally cannot represent
//!   "skip"; the only place `Result::Err` can be turned into a Cupola
//!   decision is here.

use std::collections::HashMap;

use anyhow::{Context, Result};

use crate::application::port::issue_repository::IssueRepository;
use crate::application::port::process_run_repository::{ProcessRunRepository, RawProcessRow};
use crate::application::port::tracker::Tracker;
use crate::domain::issue::Issue;
use crate::domain::process_run::ProcessRunKind;
use crate::domain::review_snapshot::{NewTrustedReviewSnapshot, PrKind};
use crate::domain::snapshot::{
    IssueSnapshot, PrSnapshot, PrState, ProcessSnapshot, ProcessesSnapshot, WorldSnapshot,
};
use crate::domain::state::State;
use crate::domain::tracker::{
    LabelActorCtx, OpenIssueRecord, PrObservation, READY_LABEL, ReviewThread, TrustOutcome,
};

/// Trust-filter inputs Collect threads through to the PR observation
/// half of `build_world_snapshots`. Mirrors the architecture's two
/// trust-filter dimensions:
///
/// - `trusted_associations` is the role / author-association allow-list
///   (`OWNER`, `MEMBER`, `COLLABORATOR`, ...). Comparison is
///   case-insensitive so the operator can configure `["owner",
///   "member"]` without worrying about the `OWNER` / `MEMBER` GraphQL
///   vocabulary.
/// - `trusted_reviewers` is the per-author allow-list (e.g. the
///   `copilot-pull-request-reviewer` bot login). Comparison is
///   case-sensitive — GitHub logins are case-sensitive in the API
///   surface, and lower-casing them here would make a stray
///   capitalisation in config silently match the wrong account.
///
/// Bundling both into one borrow keeps `build_world_snapshots`'s
/// signature flat: cycle wiring already projects the loaded
/// application `Config` once, and a single carrier with two slices is
/// the minimum surface that lets the trust filter read either source.
#[derive(Debug, Clone, Copy)]
pub struct TrustFilter<'a> {
    pub trusted_associations: &'a [String],
    pub trusted_reviewers: &'a [String],
}

impl TrustFilter<'_> {
    /// Decide whether `comment` carries a trusted authorial signal per
    /// the rule in `docs/architecture/world-snapshot.md`: the comment
    /// is trusted if either its author-association is in
    /// `trusted_associations` (case-insensitive) **or** its author
    /// login is in `trusted_reviewers` (case-sensitive). The two halves
    /// are an `OR`, not an `AND`, so either check is sufficient on its
    /// own; the `||` short-circuits in the common case where most
    /// trusted comments come from the role allow-list.
    fn is_comment_trusted(&self, association: &str, author: &str) -> bool {
        self.trusted_associations
            .iter()
            .any(|a| a.eq_ignore_ascii_case(association))
            || self.trusted_reviewers.iter().any(|r| r == author)
    }

    /// Apply the trust filter across every comment of every unresolved
    /// thread on `observation` and return whether any thread carries
    /// at least one trusted comment. Resolved threads are dropped per
    /// the spec — a resolved thread cannot drive a fix run, so its
    /// comments do not count even when they are otherwise trusted.
    fn has_trusted_review_comments(&self, threads: &[ReviewThread]) -> bool {
        threads.iter().filter(|t| !t.is_resolved).any(|t| {
            t.comments
                .iter()
                .any(|c| self.is_comment_trusted(&c.association, &c.author))
        })
    }
}

/// Output of one Collect-phase run.
///
/// Two collections so the cycle can pipe each into its matching
/// Persist write surface without further bookkeeping:
///
/// - `snapshots` is the per-issue Decide input — `(prev, snap)` for
///   every persisted issue still under consideration this cycle. Rows
///   dropped earlier (Tracker trust-check or `observe_pr` failure)
///   are absent here.
/// - `trusted_review_snapshot_candidates` is the flat list of every
///   trusted comment Collect saw across the cycle's PRs, shaped for
///   [`crate::application::persist::persist_trusted_snapshots`]. The
///   list is order-stable per issue (issues iterate in
///   ascending-tracker-issue-number order, design before impl, and
///   each thread's comments stay in the order `observe_pr` returned
///   them) so a regression that re-orders Collect's iteration shows
///   up directly in the integration tests rather than as flaky log
///   diffs.
///
/// Marked `#[non_exhaustive]` so further additive outputs (e.g. a
/// future per-issue ProcessesSnapshot read consumer) can be added
/// without a coordinated update of every test destructuring site.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct CollectOutput {
    pub snapshots: Vec<(Issue, WorldSnapshot)>,
    pub trusted_review_snapshot_candidates: Vec<NewTrustedReviewSnapshot>,
}

/// Build the per-issue [`WorldSnapshot`] envelope for every persisted issue
/// returned by `repo.list_issues_for_decide()`, threading the projected
/// [`Issue`] through alongside each snapshot so the cycle's Decide phase
/// can consume both without re-reading the row.
///
/// `open_set` is the `list_open_issues` payload Discover already used this
/// cycle. Membership in that slice — keyed by `issue_number` — is the
/// authoritative `Open` vs `Closed` signal for Collect; doing the lookup
/// here keeps the bulk tracker call count flat at one fetch per cycle, as
/// required by the observation budget in `world-snapshot.md`.
///
/// `tracker` is used only for the per-`Idle` `check_label_actor` calls
/// described in the module-level docs. Issues whose trust check returns
/// `Err` are dropped from the returned vector to honour the cycle-skip
/// semantics in `tracker.md`; the omission is logged so daemon operators can
/// still see which issues silently sat out a cycle.
///
/// `open_set` is indexed once into a [`HashMap`] up front so the per-row
/// classification is O(1) rather than O(open_set). The persisted-issue list
/// grows unboundedly with workload, so a linear scan per row would make
/// Collect quadratic in the long run.
///
/// The returned vector follows the ascending order
/// `list_issues_for_decide` emits, so log lines and test assertions stay
/// stable across cycles.
///
/// Returning `(Issue, WorldSnapshot)` is the threaded-projection seam
/// PR #138 introduced: the cycle's per-issue Decide step consumes the
/// `Issue` directly rather than calling `read_issue_for_decide` again,
/// collapsing what was previously `1 + N` SQL reads against the `issues`
/// table into one bulk read per cycle.
pub async fn build_world_snapshots<R, T, P>(
    repo: &R,
    tracker: &T,
    process_run_repo: &P,
    open_set: &[OpenIssueRecord],
    trust: TrustFilter<'_>,
    max_ci_fix_cycles: u32,
) -> Result<CollectOutput>
where
    R: IssueRepository + ?Sized,
    T: Tracker + ?Sized,
    P: ProcessRunRepository + ?Sized,
{
    let known = repo.list_issues_for_decide()?;
    let open_by_number: HashMap<u64, &OpenIssueRecord> = open_set
        .iter()
        .map(|record| (record.issue_number, record))
        .collect();

    let mut out = Vec::with_capacity(known.len());
    let mut trusted_review_snapshot_candidates: Vec<NewTrustedReviewSnapshot> = Vec::new();
    for prev in known {
        let issue_number = prev.tracker_issue_number;
        let issue = match open_by_number.get(&issue_number) {
            Some(record) => {
                // Gate the trust check on all three conditions so we never
                // call `check_label_actor` for a row whose verdict `decide`
                // would discard. The order matches `world-snapshot.md`:
                // open + Idle + ready label.
                let needs_trust_check = record.has_ready_label && prev.state == State::Idle;
                let ready_label_trusted = if needs_trust_check {
                    let ctx = LabelActorCtx {
                        issue_number,
                        label: READY_LABEL.to_string(),
                    };
                    match tracker.check_label_actor(ctx).await {
                        Ok(TrustOutcome::Trusted) => true,
                        Ok(TrustOutcome::Untrusted) => false,
                        Err(error) => {
                            // Cycle-skip per `docs/architecture/tracker.md`:
                            // an Err here MUST NOT be folded into Untrusted.
                            // Dropping the row from the snapshot list keeps
                            // `decide` from ever observing a forged verdict.
                            tracing::warn!(
                                issue_number,
                                error = %error,
                                "check_label_actor failed; \
                                 skipping issue from world snapshots this cycle",
                            );
                            continue;
                        }
                    }
                } else {
                    false
                };
                IssueSnapshot::Open {
                    has_ready_label: record.has_ready_label,
                    ready_label_trusted,
                    weight: record.weight,
                }
            }
            None => IssueSnapshot::Closed,
        };
        // Issue #119 wires the design / impl PR observation through
        // `Tracker::observe_pr`, replacing the prior pre-T3.4 hardcoded
        // `None`. The PR-number lookup is per-kind (`Design` /
        // `DesignFix` produce one PR; `Impl` / `ImplFix` another) and
        // spans every generation per `world-snapshot.md`'s "Build
        // sequence" — soft reset must be able to resume from existing
        // PRs. `observe_pr` failures are absorbed at this seam: per
        // the failure-semantics table in `tracker.md`, an `Err` for
        // one PR is a single-issue cycle-skip that drops just this row
        // from the cycle's snapshots, leaving sibling issues
        // unaffected. `Ok(None)` (PR no longer exists upstream) is
        // mapped to `None` so Decide treats the slot as "no PR yet"
        // — the same fall-through it took before #119.
        //
        // Issue #173 wires `ci_fix_exhausted` to the same per-issue
        // projection as `Issue.ci_fix_count`: Decide's
        // `decide_impl_review_waiting` rows 7-8 (R-SM.12) stay in
        // `ImplementationReviewWaiting` once the operator-configured
        // fix-cycle budget is spent, so the threshold must be evaluated
        // here rather than left hard-coded `false`. The comparison is
        // `>=` so the budget is "spent" at the configured count exactly:
        // a cycle that has already incremented `ci_fix_count` to
        // `max_ci_fix_cycles` must not get one more `ImplementationFixing`
        // turn out of `decide_impl_review_waiting`.
        let ci_fix_exhausted = prev.ci_fix_count >= max_ci_fix_cycles;

        let pr_numbers = repo.find_latest_pr_numbers(issue_number)?;
        let design_pr = match pr_numbers.design {
            Some(n) => match observe_pr_for_collect(tracker, n, trust, "design").await {
                Ok(Some((observation, snap))) => {
                    gather_trusted_review_snapshot_candidates(
                        &observation,
                        prev.id,
                        PrKind::Design,
                        trust,
                        &mut trusted_review_snapshot_candidates,
                    );
                    Some(snap)
                }
                Ok(None) => None,
                Err(()) => continue,
            },
            None => None,
        };
        let impl_pr = match pr_numbers.impl_ {
            Some(n) => match observe_pr_for_collect(tracker, n, trust, "impl").await {
                Ok(Some((observation, snap))) => {
                    gather_trusted_review_snapshot_candidates(
                        &observation,
                        prev.id,
                        PrKind::Impl,
                        trust,
                        &mut trusted_review_snapshot_candidates,
                    );
                    Some(snap)
                }
                Ok(None) => None,
                Err(()) => continue,
            },
            None => None,
        };

        // Issue #172 wires the per-issue `ProcessesSnapshot` read
        // through `ProcessRunRepository::latest_per_kind_in_generation`,
        // replacing the prior C-01 `ProcessesSnapshot::default()` that
        // hard-coded every slot to `None`. `consecutive_failures` is
        // not carried on the latest-per-kind projection (its scan
        // requires every row in `idx DESC` order); the read is folded
        // back in here via the existing `consecutive_failures` query,
        // once per kind actually present in the snapshot. That keeps
        // the cost flat at at most one + four SQL calls per issue per
        // cycle.
        let processes = build_processes_snapshot(process_run_repo, prev.id, prev.run_generation)?;

        out.push((
            prev,
            WorldSnapshot {
                issue,
                design_pr,
                impl_pr,
                processes,
                ci_fix_exhausted,
            },
        ));
    }
    Ok(CollectOutput {
        snapshots: out,
        trusted_review_snapshot_candidates,
    })
}

/// Assemble one issue's [`ProcessesSnapshot`] from the latest-per-kind
/// projection plus the per-kind `consecutive_failures` scan.
///
/// `ProcessRunRepository::latest_per_kind_in_generation` returns the
/// latest [`RawProcessRow`] per [`ProcessRunKind`] for the
/// `(issue_id, run_generation)` pair. The trailing-failure count is
/// not carried on the row (its scan walks every row in `idx DESC`
/// order — see `RawProcessRow`'s docs), so this helper calls
/// [`ProcessRunRepository::consecutive_failures`] once per kind it
/// actually surfaces. A kind absent from the latest-per-kind result
/// is also absent from the failures call; the spec's
/// "no failures observed yet" answer (`0`) is the same default the
/// adapter returns for a never-admitted triple, so dropping the call
/// for absent kinds does not change the snapshot shape.
///
/// The mapping from [`ProcessRunKind`] to slot mirrors
/// `docs/architecture/world-snapshot.md`'s `ProcessesSnapshot` shape:
///
/// - `Design` → `processes.design`
/// - `DesignFix` → `processes.design_fix`
/// - `Impl` → `processes.impl_`
/// - `ImplFix` → `processes.impl_fix`
///
/// `causes` rides through verbatim because the fix-state decide rows
/// that re-spawn after a failed run read it to preserve the original
/// cause set on the freshly emitted `SpawnAction::Process`.
fn build_processes_snapshot<P>(
    process_run_repo: &P,
    issue_id: i64,
    run_generation: u32,
) -> Result<ProcessesSnapshot>
where
    P: ProcessRunRepository + ?Sized,
{
    let rows = process_run_repo
        .latest_per_kind_in_generation(issue_id, run_generation)
        .with_context(|| {
            format!(
                "reading latest_per_kind_in_generation for issue_id={issue_id} \
                 run_generation={run_generation}"
            )
        })?;

    let mut processes = ProcessesSnapshot::default();
    for row in rows {
        let consecutive_failures = process_run_repo
            .consecutive_failures(issue_id, row.kind, run_generation)
            .with_context(|| {
                format!(
                    "reading consecutive_failures for issue_id={issue_id} \
                     kind={} run_generation={run_generation}",
                    row.kind,
                )
            })?;
        let snap = into_process_snapshot(row, consecutive_failures);
        match snap_kind(&snap) {
            ProcessRunKind::Design => processes.design = Some(snap.snapshot),
            ProcessRunKind::DesignFix => processes.design_fix = Some(snap.snapshot),
            ProcessRunKind::Impl => processes.impl_ = Some(snap.snapshot),
            ProcessRunKind::ImplFix => processes.impl_fix = Some(snap.snapshot),
        }
    }
    Ok(processes)
}

/// Bundles a [`ProcessSnapshot`] with the [`ProcessRunKind`] it came
/// from so the dispatch in [`build_processes_snapshot`] does not have
/// to thread the kind separately through the snapshot type (which
/// deliberately does not carry it — Decide reads kind-keyed slots on
/// [`ProcessesSnapshot`], not a per-row kind field).
struct KindedProcessSnapshot {
    kind: ProcessRunKind,
    snapshot: ProcessSnapshot,
}

fn snap_kind(s: &KindedProcessSnapshot) -> ProcessRunKind {
    s.kind
}

/// Project a [`RawProcessRow`] (+ trailing-failure count) into a
/// [`ProcessSnapshot`]. The kind is carried alongside so the caller
/// can dispatch into the matching [`ProcessesSnapshot`] slot.
fn into_process_snapshot(row: RawProcessRow, consecutive_failures: u32) -> KindedProcessSnapshot {
    let mut snapshot = ProcessSnapshot::new(
        row.run_id,
        row.state,
        row.is_stale,
        row.acted_on_output,
        row.parsed_output,
        consecutive_failures,
    )
    .with_index(row.index)
    .with_delivered_thread_ids(row.delivered_thread_ids)
    .with_causes(row.causes);
    if let Some(session_id) = row.session_id {
        snapshot = snapshot.with_session_id(session_id);
    }
    KindedProcessSnapshot {
        kind: row.kind,
        snapshot,
    }
}

/// Fetch the per-kind PR observation through `Tracker::observe_pr`
/// and project it into the `decide`-side `PrSnapshot`, returning the
/// raw [`PrObservation`] alongside so the caller can also gather
/// trusted-review snapshot candidates from the same payload.
///
/// Returns:
/// - `Ok(Some((observation, snapshot)))` for a successful observation,
///   carrying both the full payload (for snapshot gather) and the
///   `decide`-side projection.
/// - `Ok(None)` for a backend "PR does not exist".
/// - `Err(())` for a tracker-side failure the caller interprets as a
///   per-issue cycle-skip per `docs/architecture/tracker.md`'s
///   failure-semantics table; [`build_world_snapshots`] turns that
///   signal into a `continue` so sibling issues stay in the cycle.
///
/// The trust filter is applied here (rather than in the adapter) so
/// the filter rule lives next to the configuration that drives it.
/// `has_review_comments` is true iff at least one unresolved thread
/// has at least one trusted comment, exactly matching
/// `world-snapshot.md`'s definition.
async fn observe_pr_for_collect<T>(
    tracker: &T,
    pr_number: u64,
    trust: TrustFilter<'_>,
    pr_kind: &'static str,
) -> Result<Option<(PrObservation, PrSnapshot)>, ()>
where
    T: Tracker + ?Sized,
{
    match tracker.observe_pr(pr_number).await {
        Ok(Some(observation)) => {
            // Issue #274: a Closed PR is not resumable. `find_latest_pr_numbers`
            // is deliberately cross-generation (so a soft reset can resume from
            // an existing *open* PR), but that means a prior-generation impl PR
            // the operator closed keeps surfacing here. If Decide saw it as
            // `Some(Closed)` it would take the `*Running`-succeeded "closed PR →
            // re-spawn" row (Row 6) forever instead of creating a fresh PR from
            // the new run's `PrDraft` (Row 5) — the infinite re-spawn loop
            // observed on issue #262 (runs 15–49). Drop a Closed PR to `None` so
            // Decide takes the "no PR" path and the succeeded run's draft becomes
            // a new PR. `Merged` is kept (Decide needs it for the `Completed`
            // transition); `Open` is kept as the normal review/fix surface.
            //
            // Returning early here means a Closed PR never reaches
            // `into_pr_snapshot`, so its `has_review_comments` verdict and any
            // trusted-review snapshots are dropped too. That is intentional: a
            // closed PR cannot drive a fix run, so there is no reviewer signal
            // worth freezing. (This is why `into_pr_snapshot`'s "state is not a
            // guard" note now applies only to the `Open` / `Merged` PRs that
            // reach it — a Closed PR is filtered out one level up.)
            if observation.state == PrState::Closed {
                tracing::debug!(
                    pr_number,
                    pr_kind,
                    "observed PR is Closed; treating as absent so Decide creates a fresh PR (issue #274)",
                );
                return Ok(None);
            }
            // `pr_number` is set on the snapshot here (rather than in
            // `into_pr_snapshot`) because it travels through Collect
            // alongside the observation and Decide needs it on the
            // snapshot to attach to `PostProcessingAction::ReplyAndResolveThread`.
            let snap = into_pr_snapshot(&observation, trust).with_pr_number(pr_number);
            Ok(Some((observation, snap)))
        }
        Ok(None) => Ok(None),
        Err(error) => {
            tracing::warn!(
                pr_number,
                pr_kind,
                error = %error,
                "observe_pr failed; skipping issue from world snapshots this cycle",
            );
            Err(())
        }
    }
}

/// Walk one PR's review threads and append a [`NewTrustedReviewSnapshot`]
/// for every comment the trust filter accepts. Resolved threads are
/// skipped (matching the `has_review_comments` rule in
/// `docs/architecture/world-snapshot.md`) — a resolved thread cannot
/// drive a fix run, so persisting its comments would freeze text the
/// fix-input materialisation never consumes.
///
/// The `INSERT OR IGNORE` semantics on the unique key
/// `(issue_id, pr_kind, comment_id)` make re-observing the same
/// comment a no-op, so this gather emits a candidate per trusted
/// comment regardless of whether one was previously persisted; the
/// idempotency lives at the storage layer per
/// `docs/architecture/metadata.md`'s "Trusted review snapshots"
/// table.
fn gather_trusted_review_snapshot_candidates(
    observation: &PrObservation,
    issue_id: i64,
    pr_kind: PrKind,
    trust: TrustFilter<'_>,
    out: &mut Vec<NewTrustedReviewSnapshot>,
) {
    for thread in &observation.review_threads {
        if thread.is_resolved {
            continue;
        }
        for comment in &thread.comments {
            if !trust.is_comment_trusted(&comment.association, &comment.author) {
                continue;
            }
            out.push(NewTrustedReviewSnapshot {
                issue_id,
                pr_kind,
                thread_id: thread.id.clone(),
                comment_id: comment.id.clone(),
                author_login: comment.author.clone(),
                author_association: comment.association.clone(),
                body: comment.body.clone(),
                comment_created_at: comment.created_at,
            });
        }
    }
}

/// Project a tracker-neutral `PrObservation` into the `decide`-side
/// `PrSnapshot`. `mergeable` is inverted into `has_conflict`; the
/// trust filter computes `has_review_comments`; everything else
/// flows through verbatim.
///
/// `has_review_comments` is computed purely from the unresolved /
/// trusted-comment rule per `docs/architecture/world-snapshot.md` —
/// the PR's `state` is intentionally NOT a guard here. A `Merged` PR
/// with an unresolved trusted thread still reports the thread; whether
/// `decide` should act on that is the routing layer's concern, not
/// Collect's. Folding the state check in here would silently zero the
/// field for `Merged` rows and hide diagnostic signal that future
/// Decide rows (e.g. post-merge follow-up review surfacing) may still
/// want to consume.
///
/// Note: `Closed` PRs never reach this function — `observe_pr_for_collect`
/// drops them to `None` upstream (issue #274), so the only states that
/// arrive here are `Open` and `Merged`.
fn into_pr_snapshot(observation: &PrObservation, trust: TrustFilter<'_>) -> PrSnapshot {
    let has_review_comments = trust.has_trusted_review_comments(&observation.review_threads);
    // Issue #277: carry the live unresolved-thread set so the fix-input
    // builder can intersect it with the frozen `trusted_review_snapshots`
    // and skip threads the reviewer already resolved. The frozen snapshots
    // are append-only (never pruned on resolve), so without this filter a
    // fresh comment on one thread re-drags every historical thread into the
    // fix run and the agent re-replies to already-resolved threads.
    let unresolved_thread_ids = observation
        .review_threads
        .iter()
        .filter(|thread| !thread.is_resolved)
        .map(|thread| thread.id.clone())
        .collect();
    PrSnapshot::new(observation.state, has_review_comments)
        .with_ci_status(observation.ci_status)
        .with_has_conflict(!observation.mergeable)
        .with_unresolved_thread_ids(unresolved_thread_ids)
}
