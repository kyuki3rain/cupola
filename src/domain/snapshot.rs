//! Per-issue observation snapshots that feed `decide`.
//!
//! Authoritative for: R-IT.* (input shape) of the parts present in this
//! slice. T3.1 only needed the open-vs-closed distinction (`IssueSnapshot`)
//! plus the `WorldSnapshot` envelope `decide` would eventually consume; PR,
//! process, and `ci_fix_exhausted` fields were deferred to the slices that
//! introduce their corresponding `decide` rows. T3.4 was the first slice
//! that needed PR observation — the `Idle` smart-route rows branch on
//! `snap.design_pr.state` and `snap.impl_pr.state` — so `PrState`,
//! `PrSnapshot`, and the two `Option<PrSnapshot>` envelope fields landed
//! there. T6.5 widened it again for the design-side rows: `decide_design_running`
//! reads the design `ProcessSnapshot`, and `decide_design_review_waiting`
//! branches on `snap.design_pr.has_review_comments` to decide whether to
//! enter `DesignFixing`. At that point the remaining PR-side fields
//! (`ci_status`, `has_conflict`) and process kinds (`design_fix`,
//! `impl`, `impl_fix`) were still deferred to the slices that actually
//! read them, mirroring the per-slice growth pattern used by
//! `IssueSnapshot` and `WorldSnapshot` itself.
//!
//! T6.6 widens the snapshot again for the implementation-side rows:
//! `ProcessesSnapshot.impl_` is added so `decide_impl_running` can read the
//! latest impl `ProcessSnapshot`, and `decide_impl_review_waiting` reuses
//! the `has_review_comments` field T6.5 already added on `PrSnapshot`.
//!
//! T7.6 widens it again for the CI/conflict rows of
//! `decide_impl_review_waiting`: `PrSnapshot::ci_status` and
//! `PrSnapshot::has_conflict` plus the envelope flag
//! `WorldSnapshot::ci_fix_exhausted` are added so that table's rows 5–8
//! (CI failure / conflict, with /without exhaustion) can be evaluated.
//! Design-phase CI/conflict are intentionally ignored per the spec, so
//! the design-side rows continue to leave these fields inert.
//!
//! Issue #116 completes the snapshot shape against
//! `docs/architecture/world-snapshot.md`: `ProcessSnapshot` gains
//! `index`, `session_id`, and `delivered_thread_ids` so the spec's
//! pending-reply computation
//! (`pending = parsed_output.ThreadReplies.thread_ids \ delivered_thread_ids`) is
//! reachable from a snapshot, and `ProcessesSnapshot` gains the
//! `design_fix` / `impl_fix` slots that future fix-state decide
//! functions and the fix-spawn issuance pipeline need. The slots are
//! present on the type now even though no `decide_*` function reads
//! them yet — landing them ahead of the read side keeps the snapshot
//! shape stable across the slices that introduce those rows, so each
//! follow-up only has to add behaviour rather than reshape the input.
//!
//! See `docs/architecture/world-snapshot.md`. Field naming intentionally
//! drops the `Github` prefix used in the legacy code so the type stays
//! tracker-agnostic, matching how the spec already names it.

use crate::domain::process_run::{FixingCause, ParsedOutput, ProcessRunState};
use crate::domain::task_weight::TaskWeight;

/// Snapshot of the tracker-side issue observed during Collect.
///
/// `ready_label_trusted` is meaningful only for open `Idle` issues that
/// currently have `agent:ready`; in every other case the value is inert and
/// readers must not branch on it. T3.1 emits a placeholder `false` for
/// every `Open` variant and leaves T3.2 to wire in the real trust check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IssueSnapshot {
    Open {
        has_ready_label: bool,
        ready_label_trusted: bool,
        weight: Option<TaskWeight>,
    },
    Closed,
}

/// Tracker-side PR lifecycle state.
///
/// Decide compares against this enum directly: `Open`, `Merged`, and
/// `Closed` cover every value the `Idle` smart-route rows branch on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrState {
    Open,
    Merged,
    Closed,
}

/// Aggregated PR-side CI status read by
/// `decide_impl_review_waiting`'s rows 5–8 in
/// `docs/architecture/state-machine.md`.
///
/// `Failure` is the only value that drives a CI-fix transition; `Ok` and
/// `Unknown` both leave the row inert. `Unknown` exists so the adapter
/// can distinguish "no checks reported" from "all checks green" without
/// forcing Decide to guess — only `Failure` triggers fixing per the
/// spec.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CiStatus {
    Ok,
    Failure,
    #[default]
    Unknown,
}

/// Tracker-side PR observation.
///
/// T3.4 introduced `state` for the `Idle` smart-route rows. T6.5 widened
/// the struct with `has_review_comments` because `decide_design_review_waiting`
/// branches on it to decide whether to enter `DesignFixing`, and T6.6
/// reused the same field for the matching `decide_impl_review_waiting`
/// row 4. T7.6 widens it again with `ci_status` and `has_conflict` so
/// rows 5–8 of `state-machine.md`'s `ImplementationReviewWaiting` table
/// (CI failure / conflict, with /without `ci_fix_exhausted`) can be
/// evaluated. Design-phase CI/conflict are intentionally ignored per
/// the spec, so the design-side rows leave both fields inert.
///
/// Per `docs/architecture/world-snapshot.md`, `has_review_comments` is
/// trust-filtered: it counts only unresolved review threads with at least
/// one trusted comment. The trust filtering itself is the adapter's job;
/// `decide` reads the boolean as authoritative.
///
/// Marked `#[non_exhaustive]` for the same reason as `WorldSnapshot`: the
/// remaining fields on the `world-snapshot.md` spec will land in later
/// slices, and external constructors should not need a coordinated update
/// for fields they do not branch on yet.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct PrSnapshot {
    pub state: PrState,
    pub has_review_comments: bool,
    pub ci_status: CiStatus,
    pub has_conflict: bool,
    /// Tracker-side PR number Collect already knew when it called
    /// `observe_pr`. Carried on the snapshot so Decide can attach it
    /// to actions that need it (in particular
    /// `PostProcessingAction::ReplyAndResolveThread`) without a
    /// second `IssueRepository::find_latest_pr_numbers` lookup at
    /// Execute time. `None` is the safe default for callers (and row
    /// tests) that do not exercise PR-keyed actions.
    pub pr_number: Option<u64>,
    /// Thread ids that `observe_pr` reported as **unresolved** on this PR
    /// (issue #277). The fix-input builder
    /// (`application::cycle::build_inputs_for_spawn`) intersects this with
    /// the frozen `trusted_review_snapshots` so `review_threads.json`
    /// carries only threads still open for discussion — a new comment on
    /// one thread no longer drags every historically-frozen (and possibly
    /// already-resolved) thread back into the fix run, which caused the
    /// duplicate-reply loop observed on PR #276. Empty by default; Collect
    /// populates it from the live observation.
    pub unresolved_thread_ids: Vec<String>,
}

impl PrSnapshot {
    /// Construct a `PrSnapshot` from the columns `decide` read before T7.6.
    ///
    /// `PrSnapshot` is `#[non_exhaustive]` so external constructors (in
    /// particular the integration tests under `tests/`) cannot use a
    /// struct literal even for the fields that already exist. This `new`
    /// keeps backward compatibility with pre-T7.6 callers by defaulting
    /// `ci_status` to `Unknown` and `has_conflict` to `false`; callers
    /// that need to drive the CI/conflict rows should chain
    /// `with_ci_status` / `with_has_conflict`.
    pub fn new(state: PrState, has_review_comments: bool) -> Self {
        Self {
            state,
            has_review_comments,
            ci_status: CiStatus::Unknown,
            has_conflict: false,
            pr_number: None,
            unresolved_thread_ids: Vec::new(),
        }
    }

    /// Override `ci_status` on a `PrSnapshot` built via [`Self::new`].
    /// Builder-shaped because the field is `#[non_exhaustive]`-fronted
    /// and callers under `tests/` cannot use struct update syntax.
    pub fn with_ci_status(mut self, ci_status: CiStatus) -> Self {
        self.ci_status = ci_status;
        self
    }

    /// Override `has_conflict` on a `PrSnapshot` built via [`Self::new`].
    /// Builder-shaped for the same reason as [`Self::with_ci_status`].
    pub fn with_has_conflict(mut self, has_conflict: bool) -> Self {
        self.has_conflict = has_conflict;
        self
    }

    /// Override `pr_number` on a `PrSnapshot` built via [`Self::new`].
    /// Decide rows that emit `PostProcessingAction::ReplyAndResolveThread`
    /// require this to be `Some(_)`; row tests for the reply chain set
    /// it explicitly so the emitted action carries the tracker-side PR
    /// id Execute hands to `Tracker::reply_and_resolve_thread`.
    pub fn with_pr_number(mut self, pr_number: u64) -> Self {
        self.pr_number = Some(pr_number);
        self
    }

    /// Override `unresolved_thread_ids` on a `PrSnapshot` built via
    /// [`Self::new`] (issue #277). Collect sets this from the live
    /// observation's `!is_resolved` threads so the fix-input builder can
    /// drop already-resolved threads from `review_threads.json`.
    pub fn with_unresolved_thread_ids(mut self, unresolved_thread_ids: Vec<String>) -> Self {
        self.unresolved_thread_ids = unresolved_thread_ids;
        self
    }
}

/// Per-process-kind observation slice of one issue's `process_runs`.
///
/// `decide_design_running` reads the design slice to drive the row table
/// in `docs/architecture/state-machine.md`: `consecutive_failures` for the
/// retry-exhausted row, `state` to choose between spawn and post-processing
/// rows, and `parsed_output` / `acted_on_output` / `is_stale` together with
/// `snap.design_pr` for the `Push + CreatePr` row. `run_id` is carried
/// through to `PostProcessingAction::Push` / `CreatePr` so Execute's
/// deferred `mark_pr_created` write targets the right row.
///
/// `index`, `session_id`, and `delivered_thread_ids` complete the snapshot
/// shape per `docs/architecture/world-snapshot.md`. `index` exposes the
/// per-kind run index so resume / retry-numbering decisions have a stable
/// ordinal; `session_id` carries the agent runtime identifier through to
/// post-processing so executors can correlate downstream effects with the
/// originating run; and `delivered_thread_ids` feeds the fix-state
/// "pending reply" computation
/// (`pending = parsed_output.ThreadReplies.thread_ids \ delivered_thread_ids`)
/// described in the spec. All three are populated by future slices that
/// own fix-state decide / spawn — the read-side adapter that fills them
/// in lands with that work.
///
/// Marked `#[non_exhaustive]` for the same reason as the other snapshot
/// types: future fields stay additive without forcing coordinated updates
/// across the test crate.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct ProcessSnapshot {
    pub run_id: i64,
    pub state: ProcessRunState,
    pub is_stale: bool,
    pub acted_on_output: bool,
    pub parsed_output: Option<ParsedOutput>,
    pub consecutive_failures: u32,
    pub index: Option<u32>,
    pub session_id: Option<String>,
    pub delivered_thread_ids: Vec<String>,
    /// Persisted `process_runs.causes` for this run. Empty for non-fix
    /// kinds (`Design` / `Impl`) per the data-model doc; populated for
    /// `*Fix` runs so the fix-state decide rows that re-spawn after a
    /// failed run can preserve the original cause set on the new
    /// `SpawnAction::Process` rather than re-deriving it from the
    /// possibly-shifted PR snapshot.
    pub causes: Vec<FixingCause>,
}

impl ProcessSnapshot {
    /// Construct a `ProcessSnapshot` from the columns `decide` reads
    /// today. Mirrors `Issue::new` and `PrSnapshot::new` so external
    /// tests under `tests/` (which cannot use struct literal syntax on
    /// the `#[non_exhaustive]` type) have one shape to construct in.
    ///
    /// `index`, `session_id`, and `delivered_thread_ids` default to inert
    /// values (`None` / `None` / empty) so pre-existing callers (and the
    /// many `decide_*` row tests that build snapshots via this
    /// constructor) keep compiling unchanged. Callers that need to drive
    /// the new fields should chain [`Self::with_index`],
    /// [`Self::with_session_id`], and [`Self::with_delivered_thread_ids`].
    pub fn new(
        run_id: i64,
        state: ProcessRunState,
        is_stale: bool,
        acted_on_output: bool,
        parsed_output: Option<ParsedOutput>,
        consecutive_failures: u32,
    ) -> Self {
        Self {
            run_id,
            state,
            is_stale,
            acted_on_output,
            parsed_output,
            consecutive_failures,
            index: None,
            session_id: None,
            delivered_thread_ids: Vec::new(),
            causes: Vec::new(),
        }
    }

    /// Override `index` on a `ProcessSnapshot` built via [`Self::new`].
    /// Builder-shaped because the field is `#[non_exhaustive]`-fronted
    /// and callers under `tests/` cannot use struct update syntax.
    pub fn with_index(mut self, index: u32) -> Self {
        self.index = Some(index);
        self
    }

    /// Override `session_id` on a `ProcessSnapshot` built via [`Self::new`].
    /// Builder-shaped for the same reason as [`Self::with_index`].
    pub fn with_session_id(mut self, session_id: impl Into<String>) -> Self {
        self.session_id = Some(session_id.into());
        self
    }

    /// Override `delivered_thread_ids` on a `ProcessSnapshot` built via
    /// [`Self::new`]. Builder-shaped for the same reason as
    /// [`Self::with_index`]. Callers driving fix-state pending-reply
    /// rows pass the trust-filtered set of thread IDs already delivered
    /// in prior cycles.
    pub fn with_delivered_thread_ids(mut self, ids: Vec<String>) -> Self {
        self.delivered_thread_ids = ids;
        self
    }

    /// Override `causes` on a `ProcessSnapshot` built via [`Self::new`].
    /// Builder-shaped for the same reason as [`Self::with_index`]. The
    /// fix-state decide rows that re-spawn after a failed run read this
    /// to preserve the original cause set on the freshly emitted
    /// `SpawnAction::Process`.
    pub fn with_causes(mut self, causes: Vec<FixingCause>) -> Self {
        self.causes = causes;
        self
    }
}

/// Per-issue process snapshot envelope.
///
/// Holds the latest `ProcessSnapshot` per kind in the current generation,
/// per `docs/architecture/world-snapshot.md`. T6.5 wired the `design`
/// slot for `decide_design_running`; T6.6 wired the `impl_` slot for
/// `decide_impl_running` / `decide_impl_review_waiting`. Issue #116
/// completes the envelope shape by adding the two fix slots (`design_fix`
/// / `impl_fix`) the spec calls for: future fix-state decide functions
/// and the fix-spawn issuance pipeline read these slots, and the
/// `pending = parsed_output.ThreadReplies.thread_ids \ delivered_thread_ids`
/// computation per `world-snapshot.md` runs against the
/// `delivered_thread_ids` carried inside each fix slot's
/// [`ProcessSnapshot`]. The read-side adapter that populates them with
/// real data lands with the slice that owns fix-state decide; until
/// then Collect emits `None`, which the existing decide rows treat the
/// same as "no fix run yet".
///
/// The `impl_` field name carries a trailing underscore because `impl`
/// is a Rust keyword; `impl_fix` keeps `impl` only as a prefix and so
/// does not need the same escape. The trailing-underscore spelling
/// matches `docs/architecture/world-snapshot.md`'s `ProcessesSnapshot`
/// shape.
///
/// Marked `#[non_exhaustive]` so any further additive widening (none
/// expected against the spec but still possible if a future field lands
/// alongside an integration concern) does not force a coordinated update
/// of every external constructor / exhaustive match.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct ProcessesSnapshot {
    pub design: Option<ProcessSnapshot>,
    pub design_fix: Option<ProcessSnapshot>,
    pub impl_: Option<ProcessSnapshot>,
    pub impl_fix: Option<ProcessSnapshot>,
}

impl ProcessesSnapshot {
    /// Construct a `ProcessesSnapshot` populated only with the design
    /// slot; mirrors the per-kind growth pattern documented on the
    /// struct. Other slots default to `None` and are populated by the
    /// slices that introduce them.
    pub fn with_design(design: ProcessSnapshot) -> Self {
        Self {
            design: Some(design),
            ..Self::default()
        }
    }

    /// Construct a `ProcessesSnapshot` populated only with the impl slot.
    /// Mirrors `with_design` for `decide_impl_running` /
    /// `decide_impl_review_waiting`'s test setup.
    pub fn with_impl(impl_: ProcessSnapshot) -> Self {
        Self {
            impl_: Some(impl_),
            ..Self::default()
        }
    }

    /// Populate the design-fix slot on an existing `ProcessesSnapshot`.
    /// Builder-shaped so callers (in particular the integration tests
    /// under `tests/`) can stack it on top of `with_design` /
    /// `with_impl` to set up multi-kind fixtures without reaching past
    /// the `#[non_exhaustive]` boundary via a struct literal.
    pub fn with_design_fix(mut self, design_fix: ProcessSnapshot) -> Self {
        self.design_fix = Some(design_fix);
        self
    }

    /// Populate the impl-fix slot on an existing `ProcessesSnapshot`.
    /// Mirrors [`Self::with_design_fix`] for the impl side.
    pub fn with_impl_fix(mut self, impl_fix: ProcessSnapshot) -> Self {
        self.impl_fix = Some(impl_fix);
        self
    }
}

/// Per-issue input to `decide`.
///
/// T3.1 carried only the `issue` field; T3.4 added `design_pr` and
/// `impl_pr` for the `Idle` smart-route rows. T6.5 added `processes` so
/// `decide_design_running` can read the design `ProcessSnapshot`; T6.6
/// only widened `processes` (with `impl_`). T7.6 adds
/// `ci_fix_exhausted`, an envelope-level flag derived by Collect from
/// `Issue.ci_fix_count >= max_ci_fix_cycles`, so
/// `decide_impl_review_waiting`'s rows 5–8 (CI failure / conflict, with
/// /without exhaustion) can route the same PR-side input differently
/// based on whether the budget is spent.
///
/// Marked `#[non_exhaustive]` so adding those forthcoming fields does not
/// force a coordinated update of every external constructor / exhaustive
/// match: integration tests in this repo already consume `WorldSnapshot`
/// across the crate boundary, and Collect itself is the only intended
/// constructor.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct WorldSnapshot {
    pub issue: IssueSnapshot,
    pub design_pr: Option<PrSnapshot>,
    pub impl_pr: Option<PrSnapshot>,
    pub processes: ProcessesSnapshot,
    pub ci_fix_exhausted: bool,
}

impl WorldSnapshot {
    /// Construct a `WorldSnapshot` from the fields `decide` read before T7.6.
    ///
    /// `WorldSnapshot` is `#[non_exhaustive]` so external constructors
    /// (in particular the integration tests under `tests/`) cannot use
    /// struct literal syntax even for the fields that already exist.
    /// This `new` keeps backward compatibility with pre-T7.6 callers by
    /// defaulting `ci_fix_exhausted` to `false`; callers driving the
    /// `ImplementationReviewWaiting` exhaustion rows should chain
    /// [`Self::with_ci_fix_exhausted`].
    ///
    /// Issue #116 widens the `ProcessesSnapshot` carried by `processes`
    /// with the `design_fix` / `impl_fix` slots, so this signature itself
    /// stays unchanged: callers that need to drive fix-state rows
    /// populate the fix slots on the `processes` argument via
    /// [`ProcessesSnapshot::with_design_fix`] /
    /// [`ProcessesSnapshot::with_impl_fix`] before passing it in. The
    /// existing in-crate row tests build `processes` via
    /// [`ProcessesSnapshot::default()`], which sets every fix slot to
    /// `None`, so the widening is source-compatible for them.
    pub fn new(
        issue: IssueSnapshot,
        design_pr: Option<PrSnapshot>,
        impl_pr: Option<PrSnapshot>,
        processes: ProcessesSnapshot,
    ) -> Self {
        Self {
            issue,
            design_pr,
            impl_pr,
            processes,
            ci_fix_exhausted: false,
        }
    }

    /// Override `ci_fix_exhausted` on a `WorldSnapshot` built via
    /// [`Self::new`]. Builder-shaped because the struct is
    /// `#[non_exhaustive]`-fronted and callers under `tests/` cannot use
    /// struct update syntax.
    pub fn with_ci_fix_exhausted(mut self, ci_fix_exhausted: bool) -> Self {
        self.ci_fix_exhausted = ci_fix_exhausted;
        self
    }
}
