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
//! here. Other PR-side fields (`has_review_comments`, `ci_status`,
//! `has_conflict`) are deferred to the `*ReviewWaiting` / `*Fixing`
//! slices that actually read them.
//!
//! See `docs/architecture/world-snapshot.md`. Field naming intentionally
//! drops the `Github` prefix used in the legacy code so the type stays
//! tracker-agnostic, matching how the spec already names it.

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
/// T3.4 only needs `state`; that's the single field every `Idle`
/// smart-route row touches. `has_review_comments`, `ci_status`, and
/// `has_conflict` are deferred to the `*ReviewWaiting` / `*Fixing` slices
/// that actually read them, mirroring the per-slice growth pattern used by
/// `IssueSnapshot` and `WorldSnapshot` itself.
///
/// Marked `#[non_exhaustive]` for the same reason as `WorldSnapshot`: the
/// remaining fields on the `world-snapshot.md` spec will land in later
/// slices, and external constructors should not need a coordinated update
/// for fields they do not branch on yet.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct PrSnapshot {
    pub state: PrState,
}

/// Per-issue input to `decide`.
///
/// T3.1 carried only the `issue` field; T3.4 adds `design_pr` and
/// `impl_pr` because the `Idle` smart-route rows branch on each PR's
/// observed state. Process and retry-budget fields will be added by the
/// slices that need them so the struct grows in lockstep with `decide`'s
/// input requirements rather than up-front with optional fields nobody
/// reads.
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
}
