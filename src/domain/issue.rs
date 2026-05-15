//! Persisted-issue view consumed by `decide`.
//!
//! Authoritative for: the subset of `docs/architecture/data-model.md`'s
//! `Issue` table that `decide` reads. Issue #115 widens the projection to
//! every column the Decide phase touches: `tracker_issue_number` and
//! `run_generation` so `consecutive_failures` accounting can be keyed
//! correctly, `last_init_error` so retry / status rendering keeps the
//! most recent failure detail, and the `frozen_issue_title` /
//! `frozen_issue_body` snapshots so future Decide rows that hand them to
//! agents (Design / Impl input templates) can read them directly off the
//! struct rather than re-querying the row mid-cycle.
//!
//! Marked `#[non_exhaustive]` so adding further fields in later slices
//! does not force a coordinated update of every external constructor —
//! call sites in tests and adapters only need updating for the field
//! they actually start using. New fields land as builder methods (e.g.
//! [`Self::with_ci_fix_count`]) so existing call sites that do not need
//! the new column stay untouched.
//!
//! ## Read path
//!
//! `IssueRepository::list_issues_for_decide` is the bulk SQLite read
//! path Collect drives once per cycle, projecting every column Decide
//! consumes (`state`, `tracker_issue_number`, `worktree_path`,
//! `init_failure_count`, `last_init_error`, `run_generation`,
//! `feature_name`, `ci_fix_count`, `frozen_issue_title`,
//! `frozen_issue_body`, `frozen_issue_labels_json`); the matching
//! single-row `IssueRepository::read_issue_for_decide` reuses the same
//! projection for callers that only need one issue. Schema columns the
//! Decide phase does not yet read (e.g. `weight`, `created_at`,
//! `updated_at`) stay out of the projection until a slice that needs
//! them widens it.

use crate::domain::state::State;

/// One persisted issue row, projected to the columns `decide` reads.
///
/// `state` is the current workflow state (the `From` side of the transition
/// table). The remaining fields mirror the `docs/architecture/data-model.md`
/// `Issue` columns Decide consumes:
///
/// - `id` — surrogate primary key (`issues.id`). Decide does not read it
///   directly, but Persist threads it through alongside the typed
///   projection so trusted-review-snapshot writes can populate the
///   `(issue_id, pr_kind, comment_id)` foreign key without a second
///   lookup against `issues`.
/// - `tracker_issue_number` — keys retry accounting and persist writes.
/// - `worktree_path` — `initialized ≡ worktree_path.is_some()` per the
///   state-machine spec.
/// - `init_failure_count` — compared against `cfg.max_retries` for the
///   `Idle -> Paused` retry-exhaustion transition.
/// - `last_init_error` — surfaced into `cupola status` and used by
///   future Decide rows that render the previous failure reason.
/// - `run_generation` — the explicit reset fence so
///   `consecutive_failures` only counts ProcessRuns from the current
///   generation per `data-model.md`'s "consecutive_failures derivation".
/// - `feature_name` — the per-issue identifier used to derive the
///   design / impl branch names (`cupola/{feature_name}/design`,
///   `cupola/{feature_name}/main`).
/// - `ci_fix_count` — the persisted CI/conflict fix budget consumed.
/// - `frozen_issue_title` / `frozen_issue_body` — Discovery-time
///   snapshots used as agent input by Design / Impl spawn rows.
/// - `frozen_issue_labels` — Discovery-time tracker labels snapshot
///   (deserialized from the `frozen_issue_labels_json` column).
///   Threaded through to the `Labels:` section in `issue.md` per
///   `docs/architecture/agent-runner.md`'s Design input contract.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Issue {
    pub id: i64,
    pub state: State,
    pub tracker_issue_number: u64,
    pub worktree_path: Option<String>,
    pub init_failure_count: u32,
    pub last_init_error: Option<String>,
    pub run_generation: u32,
    pub feature_name: String,
    pub ci_fix_count: u32,
    pub frozen_issue_title: String,
    pub frozen_issue_body: String,
    pub frozen_issue_labels: Vec<String>,
}

impl Issue {
    /// Construct an [`Issue`] from the columns Decide read before #115.
    ///
    /// `Issue` is `#[non_exhaustive]` so external crates (in particular
    /// the integration tests under `tests/`) cannot use a struct literal.
    /// Existing tests that built an `Issue` via this constructor get the
    /// new columns at safe defaults: `tracker_issue_number = 0`,
    /// `run_generation = 0`, `last_init_error = None`,
    /// `frozen_issue_title = ""`, `frozen_issue_body = ""`,
    /// `frozen_issue_labels = vec![]`. Tests that exercise the new
    /// columns reach for builder methods (e.g.
    /// [`Self::with_tracker_issue_number`], [`Self::with_run_generation`])
    /// rather than threading every field through this `new`.
    pub fn new(
        state: State,
        worktree_path: Option<String>,
        init_failure_count: u32,
        feature_name: impl Into<String>,
    ) -> Self {
        Self {
            id: 0,
            state,
            tracker_issue_number: 0,
            worktree_path,
            init_failure_count,
            last_init_error: None,
            run_generation: 0,
            feature_name: feature_name.into(),
            ci_fix_count: 0,
            frozen_issue_title: String::new(),
            frozen_issue_body: String::new(),
            frozen_issue_labels: Vec::new(),
        }
    }

    /// Override `id` on an `Issue` built via [`Self::new`]. Production
    /// callers (the SQLite read path) populate it from `issues.id`;
    /// row tests under `tests/` keep the safe `0` default unless they
    /// exercise the snapshot-FK path Persist threads through.
    pub fn with_id(mut self, id: i64) -> Self {
        self.id = id;
        self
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

    /// Override `tracker_issue_number` on an `Issue` built via
    /// [`Self::new`]. Tests that exercise the read path or assert
    /// behaviour keyed on the tracker-side issue number set it
    /// explicitly; rows constructed for state-machine row tests where
    /// the issue number does not matter keep the safe `0` default.
    pub fn with_tracker_issue_number(mut self, tracker_issue_number: u64) -> Self {
        self.tracker_issue_number = tracker_issue_number;
        self
    }

    /// Override `run_generation` on an `Issue` built via [`Self::new`].
    /// Decide rows that drive `consecutive_failures` accounting after a
    /// `cupola reset` set this to the post-reset generation; row tests
    /// for the pre-reset path keep the `0` default.
    pub fn with_run_generation(mut self, run_generation: u32) -> Self {
        self.run_generation = run_generation;
        self
    }

    /// Override `last_init_error` on an `Issue` built via [`Self::new`].
    /// Tests that exercise retry-exhaustion rendering or status output
    /// surface the most recent failure string here; the default `None`
    /// matches a row that has never experienced an init failure.
    pub fn with_last_init_error(mut self, last_init_error: Option<String>) -> Self {
        self.last_init_error = last_init_error;
        self
    }

    /// Override `frozen_issue_title` on an `Issue` built via [`Self::new`].
    /// Future Design / Impl spawn rows read this snapshot for agent
    /// input templating; row tests that do not exercise that input
    /// surface keep the empty default.
    pub fn with_frozen_issue_title(mut self, frozen_issue_title: impl Into<String>) -> Self {
        self.frozen_issue_title = frozen_issue_title.into();
        self
    }

    /// Override `frozen_issue_body` on an `Issue` built via [`Self::new`].
    /// Future Design / Impl spawn rows read this snapshot for agent
    /// input templating; row tests that do not exercise that input
    /// surface keep the empty default.
    pub fn with_frozen_issue_body(mut self, frozen_issue_body: impl Into<String>) -> Self {
        self.frozen_issue_body = frozen_issue_body.into();
        self
    }

    /// Override `frozen_issue_labels` on an `Issue` built via
    /// [`Self::new`]. Design spawn rows render this snapshot into the
    /// `Labels:` section of `issue.md` per
    /// `docs/architecture/agent-runner.md`'s Design input contract; row
    /// tests that do not exercise that input surface keep the empty
    /// default.
    pub fn with_frozen_issue_labels(mut self, frozen_issue_labels: Vec<String>) -> Self {
        self.frozen_issue_labels = frozen_issue_labels;
        self
    }
}
