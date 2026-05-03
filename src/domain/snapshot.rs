//! Per-issue observation snapshots that feed `decide`.
//!
//! Authoritative for: R-IT.* (input shape) of the parts present in this
//! slice. T3.1 only needs the open-vs-closed distinction (`IssueSnapshot`)
//! plus the `WorldSnapshot` envelope `decide` will eventually consume; PR,
//! process, and `ci_fix_exhausted` fields are deferred to the slices that
//! introduce their corresponding `decide` rows.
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

/// Per-issue input to `decide`.
///
/// T3.1 carries only the `issue` field because the `Idle` rows that this
/// slice unblocks read nothing else from the snapshot. PR, process, and
/// retry-budget fields will be added by the slices that need them so the
/// struct grows in lockstep with `decide`'s input requirements rather than
/// up-front with optional fields nobody reads.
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
}
