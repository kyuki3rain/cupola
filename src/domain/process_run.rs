//! Domain types for `ProcessRun`, the per-spawn-attempt row defined in
//! `docs/architecture/data-model.md`.
//!
//! T5.1 introduces the type and the storage layer behind it. Other slices
//! own the operational write surface (`Resolve` flips state to terminal,
//! `Execute` persists `pid` / `pr_number`, etc.); this module is therefore
//! deliberately limited to what the storage primitive needs to round-trip
//! a row into and out of SQLite.
//!
//! `ProcessRun` is `#[non_exhaustive]` so future slices can grow the
//! struct (e.g. when richer telemetry fields land) without forcing a
//! coordinated update of every existing constructor in tests and adapters.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Which spawn this run represents. Mirrors the `ProcessRunKind` enum in
/// `docs/architecture/data-model.md`. There is intentionally no `Init`
/// variant — `InitializeWorkspace` is local-only and never inserts a
/// `ProcessRun` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ProcessRunKind {
    Design,
    DesignFix,
    Impl,
    ImplFix,
}

impl ProcessRunKind {
    /// Canonical persisted form. Matches the JSON variant tags so SQLite
    /// text columns and serialized snapshots agree on the same vocabulary.
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Design => "Design",
            Self::DesignFix => "DesignFix",
            Self::Impl => "Impl",
            Self::ImplFix => "ImplFix",
        }
    }
}

impl std::fmt::Display for ProcessRunKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Lifecycle state for a `ProcessRun`. Mirrors the data-model doc: stale
/// is *not* a state; it is a separate boolean flag (`is_stale`) layered
/// on top of these three.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ProcessRunState {
    Running,
    Succeeded,
    Failed,
}

impl ProcessRunState {
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Running => "Running",
            Self::Succeeded => "Succeeded",
            Self::Failed => "Failed",
        }
    }
}

impl std::fmt::Display for ProcessRunState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Reason that triggered a `*Fix` run. Empty for non-fix kinds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum FixingCause {
    ReviewComments,
    CiFailure,
    Conflict,
}

/// One review-thread reply parsed from a `*Fix` agent's output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadReply {
    pub thread_id: String,
    pub body: String,
    pub resolved: bool,
}

/// Strongly-typed agent output. Persisted as JSON.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ParsedOutput {
    PrDraft { pr_title: String, pr_body: String },
    ThreadReplies(Vec<ThreadReply>),
    Empty,
}

/// One persisted `process_runs` row.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct ProcessRun {
    pub id: i64,
    pub issue_id: i64,
    pub kind: ProcessRunKind,
    pub index: u32,
    pub run_generation: u32,
    pub state: ProcessRunState,
    pub is_stale: bool,
    pub pid: Option<u32>,
    pub session_id: Option<String>,
    pub pr_number: Option<u64>,
    pub causes: Vec<FixingCause>,
    pub parsed_output: Option<ParsedOutput>,
    pub acted_on_output: bool,
    pub delivered_thread_ids: Vec<String>,
    pub error_message: Option<String>,
    pub started_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

/// Inputs to insert a freshly-admitted `Running` row.
///
/// Execute owns the INSERT per `docs/architecture/metadata.md` and only
/// supplies the columns it actually knows at admission time. The
/// remaining columns either default at SQL level (`is_stale = 0`,
/// `acted_on_output = 0`, `delivered_thread_ids = '[]'`,
/// `state = 'Running'`) or are written by later phases (`pid` /
/// `session_id` after spawn, `pr_number` deferred, terminal columns at
/// reap time).
///
/// `index` and `run_generation` are intentionally absent from this DTO.
/// The data model defines both as derived invariants (`index` is the next
/// `(issue_id, kind)` sequence number; `run_generation` is a copy of
/// `Issue.run_generation` at INSERT time). The repository computes both
/// atomically inside the INSERT — surfacing them on the DTO would let a
/// stale caller view break retry accounting after `cupola reset`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewProcessRun {
    pub issue_id: i64,
    pub kind: ProcessRunKind,
    pub causes: Vec<FixingCause>,
}

#[cfg(test)]
mod tests {
    use super::*;

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    #[test]
    fn process_run_kind_as_str_matches_serialized_form() -> TestResult {
        for kind in [
            ProcessRunKind::Design,
            ProcessRunKind::DesignFix,
            ProcessRunKind::Impl,
            ProcessRunKind::ImplFix,
        ] {
            let serialized = serde_json::to_string(&kind)?;
            let expected = format!("\"{}\"", kind.as_str());
            assert_eq!(serialized, expected, "kind={kind:?}");
        }
        Ok(())
    }

    #[test]
    fn process_run_state_as_str_matches_serialized_form() -> TestResult {
        for state in [
            ProcessRunState::Running,
            ProcessRunState::Succeeded,
            ProcessRunState::Failed,
        ] {
            let serialized = serde_json::to_string(&state)?;
            let expected = format!("\"{}\"", state.as_str());
            assert_eq!(serialized, expected, "state={state:?}");
        }
        Ok(())
    }
}
