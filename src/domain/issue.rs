//! Persisted-issue view consumed by `decide`.
//!
//! Authoritative for: the subset of `docs/architecture/data-model.md`'s
//! `Issue` table that `decide` actually reads. T3.4 is the first slice where
//! a typed `Issue` is needed — the `Idle` rows in
//! `docs/architecture/state-machine.md` branch on `prev.worktree_path` (to
//! derive `initialized`) and `prev.init_failure_count` (against
//! `cfg.max_retries`). Other persisted columns are not yet needed by any
//! decide row, so they are deferred to the slice that introduces the
//! transition reading them.
//!
//! Marked `#[non_exhaustive]` so adding those forthcoming fields does not
//! force a coordinated update of every external constructor — call sites in
//! tests and adapters will only need updating for the field they actually
//! start using.
//!
//! ## Read path is not widened yet
//!
//! The repository read path (`IssueRepository::list_known_issues` /
//! `KnownIssueRef`) currently surfaces only `tracker_issue_number` and
//! `state`. Widening it to project `worktree_path` and
//! `init_failure_count` is the job of the slice that wires `decide_idle`
//! into Persist/Execute (T4.x); until then this struct is constructed in
//! unit tests only, and `decide_idle`'s rows 4–5 are exercised through
//! those tests rather than through any real persisted row.
//!
//! T6.5 extends `Issue` with `feature_name` so `decide_design_running` /
//! `decide_design_review_waiting` can derive `cupola/{feature_name}/design`,
//! and that field joins `worktree_path` / `init_failure_count` on the same
//! deferred-projection list. `KnownIssueRef` is still the two-field Collect
//! read, so `feature_name` only flows through unit and integration tests
//! until the slice that wires the design rows into the daemon widens the
//! SQL projection to include it (alongside `worktree_path` /
//! `init_failure_count`) on the existing read path.

use crate::domain::state::State;

/// One persisted issue row, projected to the columns `decide` reads today.
///
/// `state` is the current workflow state (the `From` side of the transition
/// table). `worktree_path`, `init_failure_count`, `feature_name`, and
/// `ci_fix_count` are the columns Decide currently touches:
///
/// - `initialized ≡ worktree_path.is_some()` per the state-machine spec.
/// - `init_failure_count` is compared against `cfg.max_retries` to decide
///   whether a still-uninitialized trusted-ready `Idle` issue should hold
///   in `Idle` for another retry or move to `Paused`.
/// - `feature_name` is the per-issue identifier
///   (`docs/architecture/data-model.md`) used to derive the design / impl
///   branch names (`cupola/{feature_name}/design`,
///   `cupola/{feature_name}/main`). T6.5's `decide_design_running` reads
///   it to populate `PostProcessingAction::Push.branch` and
///   `PostProcessingAction::CreatePr.head` for the design row.
/// - `ci_fix_count` is the persisted CI/conflict fix budget consumed.
///   T7.6's `decide_impl_review_waiting` rows 5–6 read it so the
///   `ImplementationFixing` transition can emit
///   `metadata_updates.ci_fix_count = Some(prev.ci_fix_count + 1)` per
///   `state-machine.md`'s per-row table. Callers without that
///   requirement build `Issue` via [`Self::new`] and rely on the default
///   of `0`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Issue {
    pub state: State,
    pub worktree_path: Option<String>,
    pub init_failure_count: u32,
    pub feature_name: String,
    pub ci_fix_count: u32,
}

impl Issue {
    /// Construct an [`Issue`] from the columns `decide` read before T7.6.
    ///
    /// `Issue` is `#[non_exhaustive]` so external crates (in particular
    /// the integration tests under `tests/`) cannot use a struct literal
    /// even for the fields that already exist. Until the SQLite read
    /// path widens to project these columns and become the production
    /// constructor, this `new` keeps test setup honest. New fields added
    /// in later slices land as builder methods (e.g.
    /// [`Self::with_ci_fix_count`]) rather than threading through every
    /// existing call site.
    pub fn new(
        state: State,
        worktree_path: Option<String>,
        init_failure_count: u32,
        feature_name: impl Into<String>,
    ) -> Self {
        Self {
            state,
            worktree_path,
            init_failure_count,
            feature_name: feature_name.into(),
            ci_fix_count: 0,
        }
    }

    /// Override `ci_fix_count` on an `Issue` built via [`Self::new`].
    /// T7.6's row tests use it to drive
    /// `decide_impl_review_waiting`'s CI/conflict rows where the
    /// emitted `metadata_updates.ci_fix_count` depends on the
    /// previously-persisted value.
    pub fn with_ci_fix_count(mut self, ci_fix_count: u32) -> Self {
        self.ci_fix_count = ci_fix_count;
        self
    }
}
