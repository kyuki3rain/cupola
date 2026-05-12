//! Port for persisting issues discovered from the tracker.
//!
//! T2.3 only needs the single behaviour Discover requires: insert a fresh
//! `Idle` row when the tracker reports a ready-labelled open issue we have
//! never seen before. T2.5 extends the port with the read path that the
//! `cupola status` active-issue table consumes; T3.2 grows the Collect-side
//! read so the per-issue persisted `state` rides along, which gates the
//! ready-label trust check to `Idle` rows. T4.4 grows the write side with
//! the immediate Execute write that successful `InitializeWorkspace` owns
//! per `docs/architecture/metadata.md`; T4.5 adds the symmetric failure-side
//! write so a failed init can be recorded without losing the row's history.
//! T4.6 adds `update_state` so Persist can apply `Decision.next_state` to a
//! row, which is what flips the retry-exhausted `Idle -> Paused` transition
//! observably persisted. Later slices will grow it further as
//! state/metadata updates land.

use std::path::{Path, PathBuf};

use anyhow::Result;

use crate::domain::decision::MetadataUpdates;
use crate::domain::issue::Issue;
use crate::domain::state::State;
use crate::domain::tracker::OpenIssueRecord;

/// Outbound port for the `issues` table.
///
/// Implementations must be safe to share across tasks (`Send + Sync`) so the
/// daemon can hand the same handle to Discover, Persist, and (later) Execute.
pub trait IssueRepository: Send + Sync {
    /// Insert `record` as a new `Idle` issue. If a row already exists for
    /// the same `tracker_issue_number`, leave it untouched and return `false`.
    /// Returning `true` means a brand new row was created by this call.
    ///
    /// Idempotency on `tracker_issue_number` matters because Discover is
    /// re-entered every cycle: an issue that was inserted last cycle must
    /// not be touched again.
    fn insert_idle_if_absent(&self, record: &OpenIssueRecord) -> Result<bool>;

    /// Return the issue rows that should populate the `cupola status`
    /// active-issue table — i.e. every row whose `state` is one of the
    /// non-terminal active states from the state machine. Terminal states
    /// (`Completed`, `Closed`, `Paused`) are filtered out at the SQL layer
    /// so the use case does not need to know that list.
    ///
    /// Rows are returned in ascending `tracker_issue_number` order so the
    /// rendered output is stable across cycles. The wider
    /// [`IssueListingRow`] projection carries every per-issue field the
    /// renderer reads (design / impl PR numbers, latest pid, latest
    /// failed run error, plus `issue_id` / `run_generation` for the
    /// follow-on `consecutive_failures` lookup) so the use case does
    /// not have to issue N+1 follow-on lookups per row.
    fn list_active_issues(&self) -> Result<Vec<IssueListingRow>>;

    /// Return every persisted issue row — including terminal states
    /// (`Completed`, `Closed`, `Paused`) — for the `cupola status --all`
    /// listing per `docs/commands/status.md`. The active filter is
    /// removed; ordering remains ascending `tracker_issue_number` so the
    /// rendered table is stable across invocations. Same
    /// [`IssueListingRow`] projection as [`Self::list_active_issues`] so
    /// the per-issue line format is identical between active and
    /// terminal rows; the renderer adds the documented hint suffix for
    /// the `Paused` / `Closed` rows.
    fn list_all_issue_rows(&self) -> Result<Vec<IssueListingRow>>;

    /// Return every persisted issue projected into the wider [`Issue`]
    /// view that Decide reads — including terminal rows.
    ///
    /// Collect builds a `WorldSnapshot` per persisted issue so it can
    /// detect the tracker `Open -> Closed` transition; that visibility
    /// must extend to terminal rows as well, because `Completed` issues
    /// still emit persistent cleanup actions and `Paused` issues remain
    /// on the books until `cupola reset` reopens them. T3.2 also needs
    /// the persisted `state` here to gate `check_label_actor` to `Idle`
    /// rows — calling it for any other state would burn the per-issue
    /// trust-check budget on a verdict that `decide` would discard.
    ///
    /// Issue #118's PR #138 collapsed the prior narrow Collect-side
    /// projection plus the per-issue Decide-side point lookup into this
    /// single bulk read so the polling cycle pays one SQL query (and
    /// one SQLite mutex acquire) for the issues table per cycle, not
    /// `1 + N`. The wider projection surfaces every column the per-state
    /// Decide rows touch (`worktree_path`, `init_failure_count`,
    /// `last_init_error`, `run_generation`, `feature_name`,
    /// `ci_fix_count`, `frozen_issue_title`, `frozen_issue_body`) so
    /// Collect can hand the [`Issue`] straight through to Decide.
    ///
    /// Rows are returned in ascending `tracker_issue_number` order to
    /// keep cycle output stable for tests and logs. Implementations
    /// route the persisted text `state` column through
    /// [`State::from_persisted`] so an unknown variant surfaces as a
    /// schema-invariant `Err` rather than a silent skip that would mask
    /// a regression behind a missing-row branch.
    fn list_issues_for_decide(&self) -> Result<Vec<Issue>>;

    /// Project one persisted issue row into the wider [`Issue`] view
    /// Decide reads, or `None` when no row exists for
    /// `tracker_issue_number`. Same projection as
    /// [`Self::list_issues_for_decide`], scoped to a single row.
    ///
    /// The polling cycle reaches for the bulk
    /// [`Self::list_issues_for_decide`] read instead — keeping the
    /// per-issue lookup as a port method gives single-issue read paths
    /// (e.g. future `cupola show <issue>` rendering) a typed entry
    /// point without forcing them through the bulk projection.
    fn read_issue_for_decide(&self, tracker_issue_number: u64) -> Result<Option<Issue>>;

    /// Apply the immediate Execute writes a successful `InitializeWorkspace`
    /// owns per `docs/architecture/metadata.md`'s "Per-cycle persistence
    /// points" table:
    ///
    /// - SET `worktree_path` to the freshly created worktree directory.
    /// - RESET `init_failure_count` to `0` so the retry budget is restored
    ///   for any future cycle that re-runs initialization (e.g. after a
    ///   `cupola reset --hard`).
    /// - CLEAR `last_init_error` so a stale "this issue is in trouble"
    ///   footprint cannot leak across the boundary between a failed cycle
    ///   and the next successful one.
    ///
    /// The three writes happen as a single statement so a partial success
    /// (e.g. `worktree_path` set but the failure counters left in place)
    /// is not observable to the next cycle's Decide.
    ///
    /// Implementations also bump `updated_at` so the row's last-write
    /// timestamp tracks the success. This is the first `UPDATE` site
    /// against `issues`; later slices that add more writes are expected to
    /// follow the same pattern so `updated_at` stays meaningful.
    fn record_init_success(&self, tracker_issue_number: u64, worktree_path: &Path) -> Result<()>;

    /// Apply the immediate Execute writes a failed `InitializeWorkspace`
    /// owns per `docs/architecture/metadata.md`'s "Per-cycle persistence
    /// points" table and `docs/architecture/polling-loop.md`'s
    /// "Local actions / On failure" list:
    ///
    /// - INCREMENT `init_failure_count` by `1` (NOT a blind SET to `1`)
    ///   so the per-issue retry budget is consumed correctly across
    ///   repeated failures. T4.6's retry-exhaustion threshold reads this
    ///   counter directly; an implementation that overwrote it with `1`
    ///   would silently cap every issue at one failure and break the
    ///   `Idle -> Paused` transition that slice depends on.
    /// - SET `last_init_error` to `error_message` so the next cycle's
    ///   Decide and the `cupola status` failure column can render the
    ///   most recent reason. The previous error string (if any) is
    ///   intentionally overwritten — only the most recent attempt is
    ///   relevant to retry decisions.
    ///
    /// `worktree_path` is intentionally left untouched here. A failed
    /// init may still have created (and not cleaned up) a partial
    /// worktree directory on disk, but the polling-loop spec keeps
    /// `worktree_path = NULL` until a *successful* `InitializeWorkspace`
    /// commits the value, and orphan cleanup is the future
    /// `cupola reset --hard` path's responsibility — not this write's.
    ///
    /// Both writes happen as a single statement so a partial success
    /// (e.g. counter incremented but error string not stored) is not
    /// observable to the next cycle's Decide. Implementations also bump
    /// `updated_at` so the row's last-write timestamp tracks the failure.
    fn record_init_failure(&self, tracker_issue_number: u64, error_message: &str) -> Result<()>;

    /// Apply `Decision.next_state` for one issue per `docs/architecture/metadata.md`'s
    /// `Issue.state` ownership row (Persist owns the UPDATE). The textual
    /// variant tag persisted by [`State::as_str`] is what every other write
    /// site (Discover's INSERT, the future `cupola reset` use case)
    /// already uses, so this method must round-trip the same vocabulary.
    ///
    /// T4.6 introduces this method to make the retry-exhausted
    /// `Idle -> Paused` transition observably persisted: Decide picks the
    /// new state, this write commits it, and the next cycle's Collect
    /// reads `state = "Paused"` so `decide_paused` (not `decide_idle`)
    /// drives the row from there on. The same surface will carry every
    /// future state transition Persist owns; no specialised
    /// "transition `Foo -> Bar`" methods are planned.
    ///
    /// `state` arrives as a typed [`State`] rather than a string so the
    /// adapter cannot accidentally persist an unknown variant — the only
    /// strings that reach SQLite are the ones [`State::as_str`] emits.
    /// Implementations also bump `updated_at` so the row's last-write
    /// timestamp tracks the transition.
    fn update_state(&self, tracker_issue_number: u64, state: State) -> Result<()>;

    /// Apply `Decision.next_state` and `Decision.metadata_updates` for
    /// one issue in a single atomic write per
    /// `docs/architecture/polling-loop.md`'s Phase 5 / Persist contract.
    ///
    /// This is the Persist-from-Decide write surface. `update_state`
    /// stays as a separate, narrower entry point for setup paths that
    /// flip state without a `Decision` (test seeding, the future
    /// `cupola reset` use case): the cycle's Persist phase calls
    /// `apply_persist_writes` so `Decision.metadata_updates` rides
    /// along inside the same statement, never as a follow-on UPDATE
    /// the next cycle could observe half-applied.
    ///
    /// Implementations:
    ///
    /// - Persist `state` via [`State::as_str`], same vocabulary as
    ///   [`Self::update_state`] / Discover's INSERT.
    /// - Apply each `Some(_)` field of `metadata_updates` to its
    ///   matching column (e.g. `ci_fix_count`); `None` columns are
    ///   left untouched.
    /// - Bump `updated_at` so the row's last-write timestamp tracks
    ///   the transition.
    /// - Both the `state` write and the metadata writes happen in the
    ///   same UPDATE statement so a partial success cannot be
    ///   observed by the next cycle's Decide.
    /// - Return `Err` when no row matches `tracker_issue_number` —
    ///   same loud-failure rationale as [`Self::update_state`].
    fn apply_persist_writes(
        &self,
        tracker_issue_number: u64,
        state: State,
        metadata_updates: &MetadataUpdates,
    ) -> Result<()>;

    /// Look up the persisted [`State`] for one issue, or return `None`
    /// when no row exists.
    ///
    /// Used by the `cupola reset` use case so the wrong-state and
    /// unknown-issue preconditions in `docs/commands/reset.md` can be
    /// rendered with the *current* state in the error message
    /// (`cannot reset issue #N in state <state>`). Returning a typed
    /// [`State`] keeps the application layer from re-implementing
    /// SQLite's text→variant translation.
    fn find_state_by_tracker_issue_number(
        &self,
        tracker_issue_number: u64,
    ) -> Result<Option<State>>;

    /// Look up the persisted [`State`] for one issue by its primary
    /// key, or return `None` when no row exists.
    ///
    /// Used by the polling-loop's Phase 1 Resolve wiring (issue #122) so
    /// the runner pool can look up the *current* `state` for each exited
    /// `SpawnEntry` without re-reading the row through
    /// `tracker_issue_number`. The pool keys its `entries` map on
    /// `process_runs.issue_id` (the FK into `issues.id`) and Resolve
    /// needs that same primary-key projection to compute the stale
    /// guard's `current_state` argument per
    /// `docs/architecture/polling-loop.md`'s Phase 1 pseudocode.
    ///
    /// Returning `None` is a per-row signal — Resolve treats a missing
    /// issue as a stale-guard hit (the issue was deleted between
    /// admission and reap) rather than a phase-level error.
    fn find_state_by_issue_id(&self, issue_id: i64) -> Result<Option<State>>;

    /// Apply the `cupola reset` soft-reset write set per
    /// `docs/commands/reset.md`'s "State reset (always done, even
    /// without `--hard`)" section, gated to rows currently in
    /// `Paused` or `Closed`:
    ///
    /// - SET `state = 'Idle'`.
    /// - INCREMENT `run_generation` by `1` (the retry-history fence so
    ///   `consecutive_failures` only counts ProcessRuns from the new
    ///   generation).
    /// - RESET `ci_fix_count = 0`.
    /// - RESET `init_failure_count = 0`.
    /// - CLEAR `last_init_error = NULL`.
    ///
    /// All five writes happen in a single statement so a partial
    /// success cannot leave the row half-reset. The `WHERE state IN
    /// ('Paused','Closed')` guard means a concurrent state change
    /// between the application's precondition read and this UPDATE
    /// cannot silently turn a non-eligible row into `Idle`.
    ///
    /// Returns `true` when one row matched and was updated, `false`
    /// when the issue is missing or its current state is no longer
    /// eligible for soft reset. Callers map `false` back to the
    /// documented exit-1 wrong-state / unknown-issue errors.
    /// Implementations also bump `updated_at` so the row's last-write
    /// timestamp tracks the reset.
    fn soft_reset_to_idle(&self, tracker_issue_number: u64) -> Result<bool>;

    /// Read the persisted `worktree_path` for one issue, or `None` when
    /// either the row is missing or the column is NULL.
    ///
    /// Used by the `cupola reset --hard` use case so the worktree
    /// directory can be removed from disk per
    /// `docs/commands/reset.md`'s "Worktree" cleanup step. Reading the
    /// path through the port keeps the application layer free of
    /// SQLite-specific projection code and matches the
    /// `find_state_by_tracker_issue_number` pattern used by the same use
    /// case for state reads.
    fn find_worktree_path(&self, tracker_issue_number: u64) -> Result<Option<PathBuf>>;

    /// Read the persisted `feature_name` for one issue, or `None` when
    /// the row is missing.
    ///
    /// Used by the `cupola reset --hard` use case so the local
    /// `cupola/{feature_name}/{main,design}` branches can be deleted
    /// after the worktree directory is removed. Reading the value
    /// through the port keeps the application layer free of
    /// SQLite-specific projection code and mirrors
    /// [`Self::find_worktree_path`]'s shape so the same use case can
    /// project both columns the same way.
    fn find_feature_name(&self, tracker_issue_number: u64) -> Result<Option<String>>;

    /// Return every distinct PR number recorded against this issue's
    /// `process_runs` rows, in ascending order so the per-call
    /// `Tracker::close_pr` sequence is stable across cycles and tests.
    ///
    /// `cupola reset --hard` calls this before any DB write to enumerate
    /// the PRs it must close per `docs/commands/reset.md`'s "Open PRs"
    /// step. `DISTINCT` matters: a Continue retry creates a second
    /// ProcessRun row for the same PR, and double-closing the same PR
    /// would trigger redundant tracker calls and inflate the per-issue
    /// failure surface for no behavioural gain.
    ///
    /// Rows whose `pr_number` is NULL are omitted — the caller only
    /// cares about PRs that actually have a tracker-side handle to close.
    fn find_pr_numbers_for_issue(&self, tracker_issue_number: u64) -> Result<Vec<u64>>;

    /// Return the latest design-side and impl-side PR numbers recorded
    /// against this issue's `process_runs` rows, scoped to "across all
    /// generations" per `docs/architecture/world-snapshot.md`'s "Build
    /// sequence" — soft reset must be able to resume from existing PRs,
    /// so generation filtering is the wrong lens here.
    ///
    /// The two slots collapse the per-kind read pattern Collect would
    /// otherwise issue twice: a `(Design, DesignFix)` family produces
    /// the design PR, and `(Impl, ImplFix)` produces the impl PR. Both
    /// fix kinds share the same PR with their non-fix counterpart, so
    /// taking the most recent non-NULL `pr_number` across the family
    /// is what "latest" means for this read. `MAX(id)` is the
    /// tiebreaker because rows are inserted in insertion order — the
    /// stable monotonic surrogate for "most recent".
    ///
    /// Rows with `pr_number IS NULL` (e.g. an `InitializeWorkspace`
    /// run that hasn't reached PR creation yet) are skipped; if no row
    /// in the family carries a PR number, the slot is `None`.
    fn find_latest_pr_numbers(&self, tracker_issue_number: u64) -> Result<LatestPrNumbers>;

    /// Clear `Issue.worktree_path` to NULL on one issue row. Used by
    /// Execute as the deferred persist write that follows a successful
    /// [`GitAction::CleanupWorktree`](crate::domain::decision::GitAction::CleanupWorktree)
    /// dispatch per `docs/architecture/decision.md`.
    ///
    /// Idempotent on already-NULL `worktree_path`: the implementation
    /// always issues the `UPDATE` against the matched row (and bumps
    /// `updated_at` along the way), so calling this twice in a row is
    /// safe — the second call simply re-writes NULL and refreshes the
    /// timestamp. This keeps the persistent action's re-fire pattern
    /// safe across cycles, regardless of whether the previous cycle
    /// already cleared the column.
    ///
    /// Returning `Err` for a missing issue row matches the loud-failure
    /// rationale used by every other site that writes through this
    /// port: a row that disappeared between Decide reading it and
    /// Execute writing it is a regression worth surfacing rather than
    /// silently swallowing. Implementations detect this as
    /// `rows_affected == 0` after the `UPDATE`; an already-NULL value
    /// on an existing row still counts as one affected row, so the
    /// zero-row case is exclusively the missing-row case.
    fn clear_worktree_path(&self, tracker_issue_number: u64) -> Result<()>;

    /// Apply the `cupola reset --hard` DB-clear write set per
    /// `docs/commands/reset.md`'s "DB clear" step:
    ///
    /// - SET `process_runs.pr_number = NULL` for every row that
    ///   references this issue and currently has a non-NULL `pr_number`.
    /// - SET `issues.worktree_path = NULL` on the issue row.
    ///
    /// Both writes happen in one transaction so a partial success
    /// cannot leave the row with `worktree_path` cleared but PR
    /// references still pointing at PRs the next cycle would treat as
    /// authoritative — which is precisely the regression Decide would
    /// quietly act on. Callers run this only after every required
    /// `Tracker::close_pr` has succeeded; the strict ordering is owned
    /// by the use case rather than enforced at the port to keep the
    /// SQL surface narrow.
    ///
    /// Implementations also bump `updated_at` on the issue row so its
    /// last-write timestamp tracks the hard-reset clear step.
    fn clear_hard_reset_artifacts(&self, tracker_issue_number: u64) -> Result<()>;
}

/// Projection of one `issues` row as the `cupola status` listing reads
/// it from SQLite. Issue #129 widens the SELECT to populate every
/// per-issue field documented in `docs/commands/status.md`'s
/// "Per-issue line fields" table, with the PR-side fields pulled from
/// `process_runs` via subqueries (latest non-NULL `pr_number` per
/// design / impl family, latest `Running.pid`, latest
/// `Failed.error_message`).
///
/// Both [`IssueRepository::list_active_issues`] and
/// [`IssueRepository::list_all_issue_rows`] return rows in this shape;
/// the only difference is the state-set filter. `issue_id` and
/// `run_generation` ride along so the use case can ask the
/// `process_runs` repository for the per-row `consecutive_failures`
/// count without a second issues-table lookup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IssueListingRow {
    pub issue_id: i64,
    pub tracker_issue_number: u64,
    pub state: State,
    pub design_pr: Option<u64>,
    pub impl_pr: Option<u64>,
    pub init_failure_count: u32,
    pub worktree_path: Option<String>,
    pub last_init_error: Option<String>,
    pub run_generation: u32,
    /// Latest `Running`-state `process_runs.pid` for this issue, or
    /// `None` when no running spawn currently carries a pid (the
    /// daemon set it to NULL on terminal flip per `mark_succeeded` /
    /// `mark_failed`).
    pub latest_pid: Option<u32>,
    /// Most recent `Failed`-state `process_runs.error_message` for
    /// this issue. The renderer ignores this for terminal-state
    /// `Paused` rows (those use `Issue.last_init_error` instead per
    /// the doc).
    pub latest_error_message: Option<String>,
}

/// Per-kind latest PR numbers returned by
/// [`IssueRepository::find_latest_pr_numbers`]. `design` and `impl_`
/// stay separate slots rather than a `HashMap<ProcessRunKind, u64>`
/// because Collect's downstream consumers branch on the named slot,
/// not on a generic key.
///
/// `impl_` has a trailing underscore for the same reason
/// `ProcessesSnapshot` does: `impl` is a reserved keyword in Rust.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LatestPrNumbers {
    pub design: Option<u64>,
    pub impl_: Option<u64>,
}
