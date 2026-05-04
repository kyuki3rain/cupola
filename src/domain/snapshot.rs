//! Per-issue observation snapshots that feed `decide`.
//!
//! Authoritative for: R-IT.* (input shape) of the parts present in this
//! slice. T3.1 only needs the open-vs-closed distinction (`IssueSnapshot`)
//! plus the `WorldSnapshot` envelope `decide` will eventually consume; PR,
//! process, and `ci_fix_exhausted` fields are deferred to the slices that
//! introduce their corresponding `decide` rows. T3.4 is the first slice
//! that needs PR observation — the `Idle` smart-route rows branch on
//! `snap.design_pr.state` and `snap.impl_pr.state` — so `PrState`,
//! `PrSnapshot`, and the two `Option<PrSnapshot>` envelope fields land
//! here. T6.5 widens it again for the design-side rows: `decide_design_running`
//! reads the design `ProcessSnapshot`, and `decide_design_review_waiting`
//! branches on `snap.design_pr.has_review_comments` to decide whether to
//! enter `DesignFixing`. The other PR-side fields (`ci_status`, `has_conflict`)
//! and process kinds (`design_fix`, `impl`, `impl_fix`) are still deferred
//! to the slices that actually read them, mirroring the per-slice growth
//! pattern used by `IssueSnapshot` and `WorldSnapshot` itself.
//!
//! T6.6 widens the snapshot again for the implementation-side rows:
//! `ProcessesSnapshot.impl_` is added so `decide_impl_running` can read the
//! latest impl `ProcessSnapshot`, and `decide_impl_review_waiting` reuses
//! the `has_review_comments` field T6.5 already added on `PrSnapshot`. The
//! remaining PR-side fields (`ci_status`, `has_conflict`) and the
//! `WorldSnapshot.ci_fix_exhausted` envelope flag stay deferred to T7.6,
//! which owns the CI/conflict rows and the `ci_fix_count` increment
//! semantics together. The other process kinds (`design_fix` / `impl_fix`
//! slots) stay deferred to the T7.x slices that read them.
//!
//! See `docs/architecture/world-snapshot.md`. Field naming intentionally
//! drops the `Github` prefix used in the legacy code so the type stays
//! tracker-agnostic, matching how the spec already names it.

use crate::domain::process_run::{ParsedOutput, ProcessRunState};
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

/// Tracker-side PR observation.
///
/// T3.4 introduced `state` for the `Idle` smart-route rows. T6.5 widens
/// the struct with `has_review_comments` because `decide_design_review_waiting`
/// branches on it to decide whether to enter `DesignFixing`, and T6.6
/// reuses the same field for the matching `decide_impl_review_waiting`
/// row 4. The remaining PR-side fields named in
/// `docs/architecture/world-snapshot.md` (`ci_status`, `has_conflict`)
/// stay deferred to T7.6, which owns the CI/conflict rows of
/// `state-machine.md`'s `ImplementationReviewWaiting` table together with
/// the `ci_fix_count` increment semantics those rows drive. Design-phase
/// CI/conflict are intentionally ignored per the spec, so this slice does
/// not need them either.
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
}

impl PrSnapshot {
    /// Construct a `PrSnapshot` from the columns `decide` reads today.
    ///
    /// `PrSnapshot` is `#[non_exhaustive]` so external constructors (in
    /// particular the integration tests under `tests/`) cannot use a
    /// struct literal even for the fields that already exist. This `new`
    /// keeps that surface honest while the remaining `world-snapshot.md`
    /// fields (`ci_status`, `has_conflict`) wait for T7.6.
    pub fn new(state: PrState, has_review_comments: bool) -> Self {
        Self {
            state,
            has_review_comments,
        }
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
/// Marked `#[non_exhaustive]` for the same reason as the other snapshot
/// types: `index` and `session_id` (per `world-snapshot.md`) will land
/// when their owning slice introduces them.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct ProcessSnapshot {
    pub run_id: i64,
    pub state: ProcessRunState,
    pub is_stale: bool,
    pub acted_on_output: bool,
    pub parsed_output: Option<ParsedOutput>,
    pub consecutive_failures: u32,
}

impl ProcessSnapshot {
    /// Construct a `ProcessSnapshot` from the columns `decide` reads
    /// today. Mirrors `Issue::new` and `PrSnapshot::new` so external
    /// tests under `tests/` (which cannot use struct literal syntax on
    /// the `#[non_exhaustive]` type) have one shape to construct in.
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
        }
    }
}

/// Per-issue process snapshot envelope.
///
/// Holds the latest `ProcessSnapshot` per kind in the current generation,
/// per `docs/architecture/world-snapshot.md`. T6.5 wired the `design`
/// slot for `decide_design_running`; T6.6 wires the `impl_` slot for
/// `decide_impl_running` / `decide_impl_review_waiting`. The remaining
/// slots (`design_fix` / `impl_fix`) are added by the T7.x slices that
/// introduce them.
///
/// The `impl_` field name carries a trailing underscore because `impl`
/// is a Rust keyword. The trailing-underscore spelling matches
/// `docs/architecture/world-snapshot.md`'s `ProcessesSnapshot` shape.
///
/// Marked `#[non_exhaustive]` so adding those forthcoming slots does not
/// force a coordinated update of every external constructor / exhaustive
/// match.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct ProcessesSnapshot {
    pub design: Option<ProcessSnapshot>,
    pub impl_: Option<ProcessSnapshot>,
}

impl ProcessesSnapshot {
    /// Construct a `ProcessesSnapshot` populated only with the design
    /// slot; mirrors the per-kind growth pattern documented on the
    /// struct. Other slots default to `None` and are populated by the
    /// slices that introduce them.
    pub fn with_design(design: ProcessSnapshot) -> Self {
        Self {
            design: Some(design),
            impl_: None,
        }
    }

    /// Construct a `ProcessesSnapshot` populated only with the impl slot.
    /// Mirrors `with_design` for `decide_impl_running` /
    /// `decide_impl_review_waiting`'s test setup.
    pub fn with_impl(impl_: ProcessSnapshot) -> Self {
        Self {
            design: None,
            impl_: Some(impl_),
        }
    }
}

/// Per-issue input to `decide`.
///
/// T3.1 carried only the `issue` field; T3.4 added `design_pr` and
/// `impl_pr` for the `Idle` smart-route rows. T6.5 adds `processes` so
/// `decide_design_running` can read the design `ProcessSnapshot`; T6.6
/// only widens `processes` (with `impl_`) — the CI/conflict-driven
/// `ci_fix_exhausted` flag named in `docs/architecture/world-snapshot.md`
/// stays deferred to T7.6 along with the matching `ci_status` /
/// `has_conflict` fields on `PrSnapshot`.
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
}

impl WorldSnapshot {
    /// Construct a `WorldSnapshot` from the fields `decide` reads today.
    ///
    /// `WorldSnapshot` is `#[non_exhaustive]` so external constructors
    /// (in particular the integration tests under `tests/`) cannot use
    /// struct literal syntax even for the fields that already exist.
    /// This `new` keeps test setup honest while the remaining
    /// `world-snapshot.md` fields wait for their owning slice.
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
        }
    }
}
