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

use anyhow::Result;

use crate::application::port::issue_repository::IssueRepository;
use crate::application::port::tracker::Tracker;
use crate::domain::issue::Issue;
use crate::domain::snapshot::{IssueSnapshot, ProcessesSnapshot, WorldSnapshot};
use crate::domain::state::State;
use crate::domain::tracker::{LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome};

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
pub async fn build_world_snapshots<R, T>(
    repo: &R,
    tracker: &T,
    open_set: &[OpenIssueRecord],
) -> Result<Vec<(Issue, WorldSnapshot)>>
where
    R: IssueRepository + ?Sized,
    T: Tracker + ?Sized,
{
    let known = repo.list_issues_for_decide()?;
    let open_by_number: HashMap<u64, &OpenIssueRecord> = open_set
        .iter()
        .map(|record| (record.issue_number, record))
        .collect();

    let mut out = Vec::with_capacity(known.len());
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
        // T3.4 widens `WorldSnapshot` with `design_pr` / `impl_pr` so
        // `decide` can smart-route from `Idle`. The actual PR observation
        // (`observe_pr`) lands in a later slice; until then Collect emits
        // `None` for both, which `decide` treats the same as "no PR yet"
        // — exactly the pre-T3.4 behaviour for any caller that did not
        // depend on PR routing.
        //
        // T6.5 adds the `processes` envelope for the same reason and on
        // the same deferral schedule: `decide_design_running` /
        // `decide_design_review_waiting` read it, but the read-side
        // adapter that projects `process_runs` rows into a
        // [`ProcessSnapshot`] (and the matching `IssueRepository` widen
        // that lets daemon Collect rebuild `Issue.feature_name` etc.)
        // lands with the spawn-pool / process-observation slice. Until
        // then Collect emits the default empty envelope, which the new
        // rows treat as "no design process yet" — the same `Design`
        // spawn fall-through `decide_design_running` already takes for
        // `processes.design == None`. The new T6.5 `Push + CreatePr`
        // and review-comment transitions are exercised end-to-end via
        // `tests/decide_design_post_processing.rs`; reaching them from
        // the daemon is the next-slice's job, not this one's.
        //
        // T7.6 widens `WorldSnapshot` again with the envelope-level
        // `ci_fix_exhausted` flag (`Issue.ci_fix_count >=
        // max_ci_fix_cycles`). PR #138 widened the read path
        // (`list_issues_for_decide`) to project `ci_fix_count`, so the
        // value is now in `prev` here; the wiring that derives the
        // envelope-level flag from `prev.ci_fix_count` plus the
        // `Config` budget still lands with the slice that consumes it.
        // Until then Collect emits `false`, which
        // `decide_impl_review_waiting` correctly treats as "budget
        // remains" — the same default the row tests in
        // `src/domain/decide.rs` exercise for the not-yet-exhausted
        // halves of rows 5–6.
        //
        // Issue #116 widens `ProcessesSnapshot` with the two fix slots
        // (`design_fix` / `impl_fix`) the spec calls for, plus carries
        // `index` / `session_id` / `delivered_thread_ids` on every
        // `ProcessSnapshot` so future fix-state decide rows have the
        // pending-reply set
        // (`pending = parsed_output.ThreadReplies.thread_ids \
        // delivered_thread_ids`) reachable from this envelope. The
        // populate path stays inert here — `ProcessesSnapshot::default()`
        // already sets every slot to `None`, so the outer envelope keeps
        // emitting "no fix run yet" until `observe_pr` (and the
        // process-runs read-side adapter) wire real fix data in.
        // Materializing fix-slot data before that read side exists would
        // forge values for fields no `decide_*` function reads yet, so
        // Collect intentionally keeps `design_fix` / `impl_fix` as
        // `None` here even though the slots now exist on the envelope.
        out.push((
            prev,
            WorldSnapshot {
                issue,
                design_pr: None,
                impl_pr: None,
                processes: ProcessesSnapshot::default(),
                ci_fix_exhausted: false,
            },
        ));
    }
    Ok(out)
}
