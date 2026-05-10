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
use crate::domain::snapshot::{IssueSnapshot, PrSnapshot, ProcessesSnapshot, WorldSnapshot};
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
    trust: TrustFilter<'_>,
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
        // `processes` and `ci_fix_exhausted` stay at their inert
        // defaults here on the same per-slice growth schedule
        // documented before #119: the read-side adapters that
        // populate them land with the slices that consume them.
        let pr_numbers = repo.find_latest_pr_numbers(issue_number)?;
        let design_pr = match pr_numbers.design {
            Some(n) => match observe_pr_snapshot(tracker, n, trust, "design").await {
                Ok(snap) => snap,
                Err(()) => continue,
            },
            None => None,
        };
        let impl_pr = match pr_numbers.impl_ {
            Some(n) => match observe_pr_snapshot(tracker, n, trust, "impl").await {
                Ok(snap) => snap,
                Err(()) => continue,
            },
            None => None,
        };

        out.push((
            prev,
            WorldSnapshot {
                issue,
                design_pr,
                impl_pr,
                processes: ProcessesSnapshot::default(),
                ci_fix_exhausted: false,
            },
        ));
    }
    Ok(out)
}

/// Fetch the per-kind PR observation through `Tracker::observe_pr`
/// and project it into the `decide`-side `PrSnapshot`. Returns
/// `Ok(None)` for a backend "PR does not exist", `Ok(Some(..))` for a
/// successful observation, and `Err(())` for a tracker-side failure
/// the caller must interpret as a per-issue cycle-skip per
/// `docs/architecture/tracker.md`'s failure-semantics table — the
/// callsite in [`build_world_snapshots`] turns that signal into a
/// `continue` so sibling issues stay in the cycle.
///
/// The trust filter is applied here (rather than in the adapter) so
/// the filter rule lives next to the configuration that drives it.
/// `has_review_comments` is true iff at least one unresolved thread
/// has at least one trusted comment, exactly matching
/// `world-snapshot.md`'s definition.
async fn observe_pr_snapshot<T>(
    tracker: &T,
    pr_number: u64,
    trust: TrustFilter<'_>,
    pr_kind: &'static str,
) -> Result<Option<PrSnapshot>, ()>
where
    T: Tracker + ?Sized,
{
    match tracker.observe_pr(pr_number).await {
        Ok(Some(observation)) => Ok(Some(into_pr_snapshot(observation, trust))),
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

/// Project a tracker-neutral `PrObservation` into the `decide`-side
/// `PrSnapshot`. `mergeable` is inverted into `has_conflict`; the
/// trust filter computes `has_review_comments`; everything else
/// flows through verbatim.
///
/// `has_review_comments` is computed purely from the unresolved /
/// trusted-comment rule per `docs/architecture/world-snapshot.md` —
/// the PR's `state` is intentionally NOT a guard here. A merged or
/// closed PR with an unresolved trusted thread still reports the
/// thread; whether `decide` should act on that is the routing
/// layer's concern, not Collect's. Folding the state check in here
/// would silently zero the field for `Merged` / `Closed` rows and
/// hide diagnostic signal that future Decide rows (e.g. post-merge
/// follow-up review surfacing) may still want to consume.
fn into_pr_snapshot(observation: PrObservation, trust: TrustFilter<'_>) -> PrSnapshot {
    let has_review_comments = trust.has_trusted_review_comments(&observation.review_threads);
    PrSnapshot::new(observation.state, has_review_comments)
        .with_ci_status(observation.ci_status)
        .with_has_conflict(!observation.mergeable)
}
