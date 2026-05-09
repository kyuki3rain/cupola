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
    /// rendered output is stable across cycles.
    fn list_active_issues(&self) -> Result<Vec<ActiveIssueRow>>;

    /// Return every persisted issue with its current `state`, including
    /// terminal rows.
    ///
    /// Collect builds a `WorldSnapshot` per persisted issue so it can detect
    /// the tracker `Open -> Closed` transition; that visibility must extend
    /// to terminal rows as well, because `Completed` issues still emit
    /// persistent cleanup actions and `Paused` issues remain on the books
    /// until `cupola reset` reopens them. T3.2 also needs the persisted
    /// `state` here to gate `check_label_actor` to `Idle` rows — calling it
    /// for any other state would burn the per-issue trust-check budget on a
    /// verdict that `decide` would discard. Rows are returned in ascending
    /// `tracker_issue_number` order to keep cycle output stable for tests
    /// and logs.
    fn list_known_issues(&self) -> Result<Vec<KnownIssueRef>>;

    /// Project one persisted issue row into the wider [`Issue`] view that
    /// `decide` reads. Returns `None` when no row exists for
    /// `tracker_issue_number`.
    ///
    /// `KnownIssueRef` is the narrow Collect/Discover projection
    /// (`tracker_issue_number`, `state`); this method is the matching
    /// Decide-side read that surfaces every column the per-state Decide
    /// rows touch (`worktree_path`, `init_failure_count`,
    /// `last_init_error`, `run_generation`, `feature_name`,
    /// `ci_fix_count`, `frozen_issue_title`, `frozen_issue_body`).
    ///
    /// Issue #115 introduces this read surface only. Wiring it into the
    /// per-cycle dispatcher in `src/application/cycle.rs` (replacing the
    /// placeholder `Issue::new(...)` and lifting the trusted-ready /
    /// active-state skip arms) is the job of issue #118; the cycle
    /// pipeline still constructs the placeholder `Issue` and skips
    /// those rows until that slice lands.
    ///
    /// The read is one query against `issues` keyed by
    /// `tracker_issue_number`. Implementations route the persisted text
    /// `state` column through [`State::from_persisted`] so an unknown
    /// variant surfaces as a schema-invariant `Err` rather than a
    /// silent `None` that would mask a regression as a missing-row
    /// branch.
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

/// Minimal projection of one `issues` row as it appears in the active-issue
/// table. T2.5 only renders `tracker_issue_number` and `state`; later slices
/// (worktree path, retry counts, PR references) extend this struct rather
/// than introduce a parallel one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveIssueRow {
    pub tracker_issue_number: u64,
    pub state: String,
}

/// Reference to one persisted issue row consumed by Collect.
///
/// `state` is the textual variant tag stored in the `issues` table. T3.2
/// only needs to compare it against the literal `"Idle"` to decide whether
/// `check_label_actor` is worth calling, which is why a typed `State` enum
/// is intentionally deferred until a slice that actually branches on the
/// other variants lands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnownIssueRef {
    pub tracker_issue_number: u64,
    pub state: String,
}
