use anyhow::{Result, anyhow};
use async_trait::async_trait;
use thiserror::Error;

use crate::application::ci_errors_input::CiErrorEntry;
use crate::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, TrustOutcome,
};

/// Closed set of doctor-only [`Tracker`] surfaces that ship with a
/// default `Err(TrackerCapabilityNotImplemented)` body. Carried on the
/// sentinel below so `cupola doctor` can pattern-match against a
/// type-safe variant instead of a free-form `&'static str` — the
/// compiler now enforces that any new doctor-only method either lands
/// here (and gets fix-hint coverage) or stays off the sentinel
/// surface entirely.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrackerCapability {
    /// Backing method: [`Tracker::probe`]. Drives the `tracker token`
    /// row of `cupola doctor`'s start-readiness section.
    Probe,
    /// Backing method: [`Tracker::list_labels`]. Drives the
    /// operational-readiness label rows (`agent:ready`,
    /// `weight:light`/`weight:heavy`).
    ListLabels,
    /// Backing method: [`Tracker::ensure_label`]. Drives the
    /// Phase 3 label ensure step of `cupola init`. A non-GitHub
    /// adapter that does not implement label creation surfaces this
    /// capability so the operator sees a clear "tracker adapter does
    /// not support this" row instead of a confusing auth-shaped
    /// error.
    EnsureLabel,
}

impl TrackerCapability {
    /// Canonical method name as it appears on the [`Tracker`] trait.
    /// Used by the sentinel's `Display` impl so the operator-visible
    /// wording stays stable across the enum refactor — `cupola doctor`
    /// rows that quote the sentinel error continue to read
    /// `Tracker::probe not implemented ...` etc.
    pub fn method_name(self) -> &'static str {
        match self {
            Self::Probe => "probe",
            Self::ListLabels => "list_labels",
            Self::EnsureLabel => "ensure_label",
        }
    }
}

/// Marker error attached to [`Tracker`] default implementations of the
/// doctor-only probe surface ([`Tracker::probe`],
/// [`Tracker::list_labels`]). `cupola doctor` downcasts on this type
/// so it can render a "tracker adapter does not support this check"
/// detail with a non-`gh auth login` fix hint — otherwise an
/// unimplemented method on a non-GitHub adapter would always read
/// like an authentication failure to the operator.
///
/// `capability` is a [`TrackerCapability`] (not a `&'static str`) so
/// the doctor's downcast-and-match arm is exhaustive against the
/// known set of doctor-only methods; a freeform string would let a
/// typo silently fall through the match.
///
/// Adapters that *do* implement the method must NOT wrap their real
/// errors in this type — keeping it sentinel-only is what lets the
/// doctor split the two cases cleanly.
#[derive(Debug, Error)]
#[error("Tracker::{} not implemented for this Tracker", capability.method_name())]
pub struct TrackerCapabilityNotImplemented {
    pub capability: TrackerCapability,
}

/// Outcome of [`Tracker::probe`], used by `cupola doctor` to populate the
/// `tracker token` row of the start-readiness section.
///
/// The probe answers a narrow question: does the configured tracker
/// adapter authenticate against its backend? Per
/// `docs/commands/doctor.md`, the row only verifies basic authentication
/// and intentionally does not enumerate every write scope — a token
/// missing `issues:write` will pass `doctor` but fail `CloseIssue` at
/// runtime, where the idempotent retry loop handles it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackerProbe {
    /// Authenticated principal as the backend reports it (for GitHub, the
    /// login from `gh api user`). `None` when the backend cannot or does
    /// not expose an identity for the authenticated session — in that
    /// case the probe still represents a successful authentication.
    pub identity: Option<String>,
}

/// Read-side contract any tracker adapter must satisfy.
///
/// Future tasks will extend this trait with PR observation and additional
/// write methods (`observe_pr`, `create_or_find_pr`, `close_pr`, ...). T2.1
/// nailed down the `list_open_issues` contract Discover needs; T3.2 added
/// `check_label_actor` so Collect can compute `ready_label_trusted` for open
/// `Idle` issues with `agent:ready` per
/// `docs/architecture/world-snapshot.md`. T3.6 adds `remove_label` so
/// Execute can carry out `TrackerAction::RejectUntrustedReadyIssue` by
/// stripping the untrusted `agent:ready` label.
///
/// `#[async_trait]` is used so the trait stays object-safe and adapters can be
/// injected as `Box<dyn Tracker>` / `Arc<dyn Tracker>`, per
/// `docs/architecture/README.md`.
#[async_trait]
pub trait Tracker: Send + Sync {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>>;

    /// Decide whether the actor that most recently applied `ctx.label` to
    /// `ctx.issue_number` is trusted.
    ///
    /// Per `docs/architecture/tracker.md`, an `Err` here is a cycle-skip
    /// signal — it must NOT be folded into [`TrustOutcome::Untrusted`] by
    /// either the adapter or the caller. The Collect phase drops affected
    /// issues from the world snapshots so `decide` never sees a forged
    /// untrusted verdict.
    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome>;

    /// Create a PR for `req.head` against `req.base`, or return the open PR
    /// already pointed at `req.head` if one exists.
    ///
    /// Per `docs/architecture/tracker.md`, the search-then-create idempotency
    /// is the load-bearing contract: callers in the post-processing chain
    /// rely on this method to safely re-fire after a partial failure (push
    /// succeeded, persistence to `process_runs.pr_number` did not) without
    /// producing a duplicate PR. T6.2 nails down that primary path; T6.3 is
    /// the follow-up that handles a backend racing the create with another
    /// caller and returning a duplicate-style error.
    ///
    /// Closed PRs are not reused — only open PRs on `req.head` count as
    /// existing. `req.strip_close_keywords` is honoured by the adapter when
    /// the backend recognises GitHub-style auto-close references and
    /// design-PR ownership rules require keeping the parent issue open.
    async fn create_or_find_pr(&self, req: CreatePrRequest) -> Result<u64>;

    /// Observe one PR's review-side state, paginating any cursor-based
    /// fields to completion before returning.
    ///
    /// Per `docs/architecture/tracker.md`, `observe_pr` is the batched
    /// unit for PR-side trust-sensitive data. T7.2 lands the
    /// review-thread pagination loop only — the surface intentionally
    /// returns the smallest [`PrObservation`] the issue requires
    /// (`review_threads` accumulated across every page). The remaining
    /// fields named in the spec (`state`, `mergeable`, `head_sha`,
    /// `ci_status`) are populated by the slices that read them, mirroring
    /// the per-slice growth pattern used by `WorldSnapshot`.
    ///
    /// Returns `Ok(None)` when the PR does not exist on the backend.
    /// Per `docs/architecture/tracker.md`'s failure semantics table, an
    /// `Err` here is a single-issue cycle-skip signal — Collect drops
    /// the issue from this cycle's world snapshots rather than
    /// continuing with stale data.
    ///
    /// A default implementation is provided so test mocks that do not
    /// exercise PR observation (Discover stubs, trust-check fakes, the
    /// design / impl post-processing recorders, ...) keep compiling
    /// without per-suite stub edits. The default surfaces an `Err` so
    /// any caller that *does* invoke it on a mock without overriding
    /// receives the cycle-skip signal documented above instead of a
    /// silent default observation; integration tests that need a real
    /// observation must override the method explicitly.
    async fn observe_pr(&self, pr_number: u64) -> Result<Option<PrObservation>> {
        Err(anyhow!(
            "Tracker::observe_pr not implemented for this Tracker (pr_number={pr_number})"
        ))
    }

    /// Remove `label` from the issue identified by `issue_number`.
    ///
    /// Used by Execute to carry out
    /// [`crate::domain::decision::TrackerAction::RejectUntrustedReadyIssue`].
    /// `tracker_actions` are best-effort per `docs/architecture/decision.md`,
    /// so failures here must not stop other actions for the same issue;
    /// callers log and continue. Adapters should treat "label not present"
    /// as success (idempotent removal) so a redundant cycle does not error.
    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()>;

    /// Post `body` as a reply to the review thread `thread_id` on PR
    /// `pr_number`, and — when `resolved` is true — also mark the
    /// thread resolved.
    ///
    /// Per `docs/architecture/tracker.md`, the reply / resolve pair is
    /// the write half of the review-fixing loop: a fixing run produces
    /// a per-thread reply (always) and an optional resolve signal.
    /// Bundling the two into one call keeps the per-thread failure mode
    /// atomic from the caller's perspective — if either leg fails, the
    /// whole call returns `Err` and the caller (Execute, in T7.5)
    /// leaves that `thread_id` pending for the next cycle.
    ///
    /// The `resolved=false` branch must NOT call the resolve mutation:
    /// silently resolving a thread on a reply-only fix run would
    /// suppress further reviewer attention without the agent having
    /// committed to "this is fully addressed", which is precisely the
    /// regression the per-call boolean exists to prevent.
    ///
    /// `pr_number` is taken on the trait surface even though the
    /// GitHub backend addresses threads by node id alone — other
    /// backends (e.g. GitLab discussions) may need the discussion's
    /// owning resource on the URL, so it stays in the contract for
    /// adapter portability rather than being dropped at the seam.
    ///
    /// A default implementation is provided so existing test mocks
    /// that do not exercise this path keep compiling. The default
    /// surfaces an `Err` so any caller that *does* invoke it on a
    /// mock without overriding receives the per-thread-failure signal
    /// documented above instead of a silent default success.
    async fn reply_and_resolve_thread(
        &self,
        pr_number: u64,
        thread_id: &str,
        body: &str,
        resolved: bool,
    ) -> Result<()> {
        let _ = body;
        Err(anyhow!(
            "Tracker::reply_and_resolve_thread not implemented for this Tracker \
             (pr_number={pr_number}, thread_id={thread_id:?}, resolved={resolved})"
        ))
    }

    /// Close the issue identified by `issue_number`.
    ///
    /// Per `docs/architecture/tracker.md`, `close_issue` is the persistent
    /// `TrackerAction::CloseIssue` Decide emits from `Completed` when
    /// `tracker.close_issue_on_completed = true` and the tracker still
    /// reports the issue as open (R-DE.12, R-IT.8). The contract is
    /// idempotent so the persistent re-fire pattern in
    /// `docs/architecture/decision.md` is safe — a `Completed` issue that
    /// re-enters Decide before the close has been observed must be able
    /// to re-emit `CloseIssue` without producing a duplicate-close error:
    ///
    /// - issue currently open    → close it.
    /// - issue already closed    → success (no-op).
    ///
    /// Per the failure-semantics table in `docs/architecture/tracker.md`,
    /// an `Err` here is a log-and-continue signal: the persistent action
    /// re-fires on the next cycle until the close lands. This is distinct
    /// from `close_pr`, where an `Err` aborts hard-reset cleanup —
    /// `close_issue` is a Completed-state hygiene step, not a precondition
    /// for clearing local state.
    ///
    /// A default implementation is provided so existing test mocks that
    /// do not exercise the Completed path keep compiling without per-suite
    /// stub edits. The default surfaces an `Err` so any caller that *does*
    /// invoke it on a mock without overriding receives the documented
    /// log-and-retry signal instead of a silent default success that would
    /// let Decide stop re-emitting the action under a false premise.
    async fn close_issue(&self, issue_number: u64) -> Result<()> {
        Err(anyhow!(
            "Tracker::close_issue not implemented for this Tracker (issue_number={issue_number})"
        ))
    }

    /// Close the PR identified by `pr_number`.
    ///
    /// Per `docs/architecture/tracker.md`, `close_pr` is the precondition
    /// `cupola reset --hard` (T7.8) builds on: a hard reset must restore a
    /// clean tracker slate before clearing local PR references and
    /// resetting state. The contract is intentionally idempotent so a
    /// re-run of `reset --hard` after a partial cleanup is safe:
    ///
    /// - PR currently open  → close it.
    /// - PR already closed  → success (no-op).
    /// - PR already merged  → success (no-op).
    ///
    /// Per the failure-semantics table in `docs/architecture/tracker.md`,
    /// an `Err` here is the signal that hard-reset cleanup for that issue
    /// has failed: callers must abort before clearing DB PR references or
    /// running the state-reset transaction so the next attempt sees the
    /// same world.
    ///
    /// A default implementation is provided so existing test mocks that
    /// do not exercise this path keep compiling. The default surfaces an
    /// `Err` so any caller that *does* invoke it on a mock without
    /// overriding receives the documented hard-reset-failure signal
    /// instead of a silent default success that would let the use case
    /// proceed to the DB-clear step under a false premise.
    async fn close_pr(&self, pr_number: u64) -> Result<()> {
        Err(anyhow!(
            "Tracker::close_pr not implemented for this Tracker (pr_number={pr_number})"
        ))
    }

    /// Fetch the failing check runs on the PR's current head commit
    /// with their full `output.summary` / `output.text` markdown so
    /// `application::cycle::build_inputs_for_spawn` can materialise
    /// `ci_errors.txt` for the agent.
    ///
    /// Per `docs/architecture/agent-runner.md` the `*Fix` skill's
    /// input contract requires at least one of `review_threads.json`
    /// and `ci_errors.txt`. The slice that lands #160 (A-AR.2)
    /// implements the `ci_errors.txt` half: `cycle` invokes this
    /// method only when the matching `SpawnAction` carries
    /// `FixingCause::CiFailure`, so non-CI fix runs do not pay the
    /// per-PR check-run REST call.
    ///
    /// ## Filtering contract
    ///
    /// Adapters MUST return entries only for check runs whose
    /// `conclusion` is one of the failing states the agent can act
    /// on — typically `failure`, `timed_out`, `cancelled`,
    /// `action_required`. Successful runs and runs still in progress
    /// MUST be filtered out before the result reaches the writer so
    /// `ci_errors.txt` reflects only what the agent needs to fix.
    /// Conclusion strings are propagated as-is into the rendered
    /// markdown so an operator reading the file by hand can localise
    /// which check failed and why.
    ///
    /// ## Failure semantics
    ///
    /// An `Err` here is the cycle-skip signal the
    /// `docs/architecture/tracker.md` failure table prescribes for
    /// any observation-side fetch: the cycle dispatcher logs the
    /// per-issue failure and moves on, and the next cycle re-fires
    /// the same path. This matches `observe_pr`'s semantics — both
    /// methods feed Execute's input assembly off a single per-cycle
    /// tracker call surface, so a transient backend failure cannot
    /// burn fix retries.
    ///
    /// A default implementation is provided so test mocks that do
    /// not exercise CI-failure fix runs keep compiling without
    /// per-suite stub edits. The default returns the empty vector
    /// (not `Err`), which represents the "no failing check runs to
    /// surface" steady state — consistent with the test fakes that
    /// only exercise the review-threads half of the fix-input
    /// contract.
    async fn fetch_ci_failure_details(&self, pr_number: u64) -> Result<Vec<CiErrorEntry>> {
        let _ = pr_number;
        Ok(Vec::new())
    }

    /// Authenticate against the backend and report what identity the
    /// session resolves to. Used by `cupola doctor` to drive the
    /// `tracker token` row of the start-readiness section
    /// (`docs/commands/doctor.md`).
    ///
    /// Per `docs/architecture/tracker.md`, an `Err` here is the signal
    /// that authentication is not currently usable — the doctor renders
    /// it as `❌ tracker token` and exits 1, mirroring the "any Fail in
    /// Start Readiness" rule.
    ///
    /// A default implementation is provided so existing test mocks that
    /// do not exercise the doctor path keep compiling without per-suite
    /// stub edits. The default surfaces an `Err` so any caller that
    /// *does* invoke it on a mock without overriding receives the
    /// documented start-readiness-failure signal instead of a silent
    /// default success that would hide a missing test seam.
    async fn probe(&self) -> Result<TrackerProbe> {
        Err(TrackerCapabilityNotImplemented {
            capability: TrackerCapability::Probe,
        }
        .into())
    }

    /// List repository label names. Used by `cupola doctor` to populate
    /// the operational-readiness rows for `agent:ready` and
    /// `weight:light` / `weight:heavy` per `docs/commands/doctor.md`.
    ///
    /// The return value is intentionally a flat `Vec<String>` rather
    /// than a richer label model: the only consumers in this slice are
    /// `contains` checks against literal label names. Future callers
    /// that need colours, descriptions, or counts will widen the
    /// surface in the slice that reads them.
    ///
    /// A default implementation is provided so existing test mocks keep
    /// compiling. The default surfaces an `Err`, which the doctor
    /// renders as a `⚠️` row with a fix hint — non-fatal for
    /// operational-readiness checks per the spec.
    async fn list_labels(&self) -> Result<Vec<String>> {
        Err(TrackerCapabilityNotImplemented {
            capability: TrackerCapability::ListLabels,
        }
        .into())
    }

    /// Idempotent label create-or-leave. Phase 3 of `cupola init`
    /// calls this for `agent:ready`, `weight:light`, `weight:heavy`
    /// so an operator never has to `gh label create` manually.
    ///
    /// Per `docs/commands/init.md`'s Phase 3 contract:
    ///
    /// - Returns [`EnsureLabelOutcome::Created`] when the label was
    ///   newly created.
    /// - Returns [`EnsureLabelOutcome::Existed`] when the label
    ///   already existed — the call is idempotent, and the adapter
    ///   does NOT update color or description (operators may have
    ///   intentionally customised them).
    /// - Errors propagate verbatim so the use case can log them at
    ///   warn level and render a `failed (see logs)` row without
    ///   aborting the rest of Phase 3.
    ///
    /// The `color` is a 6-character hex string without `#`
    /// (`"0e8a16"`); `description` is a short human-readable
    /// purpose. Both are GitHub-API shaped: backends that do not
    /// support per-label colors / descriptions may ignore them.
    ///
    /// Default implementation surfaces the same
    /// `TrackerCapabilityNotImplemented` sentinel as `probe` /
    /// `list_labels` so existing test mocks keep compiling.
    async fn ensure_label(
        &self,
        _name: &str,
        _color: &str,
        _description: &str,
    ) -> Result<EnsureLabelOutcome> {
        Err(TrackerCapabilityNotImplemented {
            capability: TrackerCapability::EnsureLabel,
        }
        .into())
    }
}

/// Outcome of one [`Tracker::ensure_label`] call. Distinguishes the
/// "we just created it" case from the "it was already there"
/// idempotent-success case so the `cupola init` CLI can render the
/// per-label row with the right verb.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnsureLabelOutcome {
    /// The remote did not have the label; we created it. Surfaces as
    /// the `created` row verb in `cupola init` output.
    Created,
    /// The remote already had the label; we left it alone. Surfaces
    /// as the `exists` row verb in `cupola init` output. Color /
    /// description on the existing label may or may not match what
    /// Cupola would have set; the adapter does not reconcile.
    Existed,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `TrackerCapability::method_name` is what the sentinel's
    /// `Display` impl substitutes into the user-visible error, and
    /// what `docs/architecture/tracker.md` documents as the trait
    /// method name. The mapping is therefore a load-bearing contract,
    /// not an internal detail — pinning it here keeps a future
    /// "Probe" → "PROBE" rename from silently breaking the doctor
    /// row wording.
    #[test]
    fn tracker_capability_method_name_matches_trait_method_names() {
        assert_eq!(TrackerCapability::Probe.method_name(), "probe");
        assert_eq!(TrackerCapability::ListLabels.method_name(), "list_labels");
        assert_eq!(TrackerCapability::EnsureLabel.method_name(), "ensure_label",);
    }

    /// The sentinel's `Display` impl is what `cupola doctor` quotes
    /// into the "tracker token" / "agent:ready label" rows when the
    /// adapter does not implement the doctor-only surface. The
    /// wording must include the canonical method name so an operator
    /// reading the row text alone can identify the missing capability
    /// without needing to grep the source.
    #[test]
    fn tracker_capability_not_implemented_display_quotes_method_name() {
        let err = TrackerCapabilityNotImplemented {
            capability: TrackerCapability::Probe,
        };
        assert_eq!(
            err.to_string(),
            "Tracker::probe not implemented for this Tracker",
        );
        let err = TrackerCapabilityNotImplemented {
            capability: TrackerCapability::ListLabels,
        };
        assert_eq!(
            err.to_string(),
            "Tracker::list_labels not implemented for this Tracker",
        );
    }
}
