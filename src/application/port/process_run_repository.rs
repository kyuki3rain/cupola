//! Port for persisting `ProcessRun` rows.
//!
//! T5.1 introduces the storage primitive itself: the Execute-owned INSERT
//! that admits a freshly-spawned agent as `Running`, plus the read path
//! that Resolve / startup recovery uses to find still-running rows. T5.5
//! adds the success-path terminal write (`mark_succeeded`); T5.6 adds the
//! parse-failure (and, by re-use, future non-zero-exit) terminal write
//! (`mark_failed`); T5.7 adds the stale-guard terminal write
//! (`mark_stale`) that flips the row to `Failed` + `is_stale = true` when
//! the issue's `state` changed between admission and reap. T6.4 adds the
//! deferred Execute-owned write (`mark_pr_created`) that persists
//! `pr_number` and flips `acted_on_output` to `true` after a successful
//! `Push + CreatePr` post-processing chain.
//!
//! T7.5 adds the immediate per-thread `delivered_thread_ids` append
//! (`append_delivered_thread_id`). It is owned by Execute and fires once
//! per successful `Tracker::reply_and_resolve_thread`, *before* the next
//! thread is attempted, so a crash mid-batch leaves the database with an
//! accurate prefix of delivered ids and the next cycle can skip them
//! rather than re-replying.
//!
//! Later slices grow the surface as their owners land — the
//! consecutive-failure scan (Decide), the immediate `pid` / `session_id`
//! writes (Execute), and the deferred `acted_on_output` flip that
//! closes a ThreadReplies run once every thread has been delivered.
//! Adding them ahead of their owning slice would couple this port to
//! behaviors whose semantics are not yet pinned by a failing test.

use anyhow::Result;

use crate::domain::process_run::{
    FixingCause, NewProcessRun, ParsedOutput, ProcessRun, ProcessRunKind, ProcessRunState,
};

/// Intermediate per-row projection of `process_runs` used by Collect to
/// build the per-issue [`crate::domain::snapshot::ProcessesSnapshot`].
///
/// This is the C-01 read-side seam: it carries every column
/// [`crate::domain::snapshot::ProcessSnapshot`] needs to populate, with
/// the deliberate exception of `consecutive_failures`. The trailing-fail
/// count requires a separate scan that walks every row for a
/// `(issue_id, kind, run_generation)` triple in `idx DESC` order — the
/// "latest per kind" projection this struct rides on cannot answer it.
/// Callers therefore call [`ProcessRunRepository::consecutive_failures`]
/// once per kind they actually intend to surface and merge the result on
/// the application side.
///
/// Field semantics mirror their `ProcessRun` counterparts so the
/// adapter's decode path can reuse the existing JSON helpers without
/// reshaping the data on the way out:
///
/// - `run_id` is `process_runs.id`; Decide threads it through to
///   `PostProcessingAction::Push` / `CreatePr` so Execute's deferred
///   `mark_pr_created` write targets the right row.
/// - `index` is the per-`(issue_id, kind)` sequence number copied from
///   `process_runs.idx`. Future fix-state Decide rows that re-number a
///   retry chain key off this.
/// - `parsed_output` is the typed enum (`PrDraft` / `ThreadReplies` /
///   `Empty`), not the raw JSON. The adapter is the only seam where the
///   `serde_json::from_str` runs so Decide can branch on the variant
///   directly per `docs/architecture/world-snapshot.md`'s pending-reply
///   computation.
/// - `delivered_thread_ids` rides through verbatim (order preserved) so
///   the `pending = parsed_output.ThreadReplies.thread_ids \\
///   delivered_thread_ids` set difference stays computable inside
///   Decide.
/// - `session_id` carries the agent-runtime identifier through to
///   post-processing so executors can correlate downstream effects with
///   the originating run (and a future `Continue` retry can resume it).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawProcessRow {
    pub run_id: i64,
    pub kind: ProcessRunKind,
    pub index: u32,
    pub state: ProcessRunState,
    pub is_stale: bool,
    pub acted_on_output: bool,
    pub parsed_output: Option<ParsedOutput>,
    pub session_id: Option<String>,
    pub delivered_thread_ids: Vec<String>,
    pub causes: Vec<FixingCause>,
}

/// Outbound port for the `process_runs` table.
///
/// Implementations must be safe to share across tasks (`Send + Sync`) so
/// the daemon can hand the same handle to Execute and Resolve once those
/// slices wire it in.
pub trait ProcessRunRepository: Send + Sync {
    /// Insert a fresh row owned by Execute on admission per
    /// `docs/architecture/metadata.md`'s "Whole-row INSERT" entry. The
    /// row starts in `state = Running`, with `is_stale = false`,
    /// `acted_on_output = false`, and `delivered_thread_ids = []` per the
    /// metadata "INSERT as ..." defaults.
    ///
    /// Returns the new row's primary key. Callers persist it on the
    /// in-memory handle so later updates (`pid`, terminal state) can
    /// target the correct row.
    fn insert_running(&self, new: &NewProcessRun) -> Result<i64>;

    /// Persist the OS PID for a freshly spawned run. Called by Execute
    /// immediately after the `AgentRunner::spawn` call returns the
    /// handle per the `pid SET / Execute / after successful spawn` row
    /// in `docs/architecture/metadata.md`.
    ///
    /// The Execute-owned admission sequence per
    /// `docs/architecture/polling-loop.md`'s "Runner pool admission"
    /// pseudocode is:
    ///
    /// ```text
    /// runner.try_acquire_slot();
    /// let handle = runner.spawn(slot, request).await?;
    /// let run_id = repo.insert_running(NewProcessRun { ... })?;
    /// repo.set_pid(run_id, handle.pid())?;
    /// ```
    ///
    /// `insert_running` runs *after* the spawn syscall (so a
    /// synchronous spawn failure cannot leave a never-reaped `Running`
    /// row), but its `NewProcessRun` argument is deliberately free of
    /// runtime metadata: it carries only the admission-time fields
    /// (`issue_id`, `kind`, `causes`) and lets the adapter derive `idx`
    /// / `run_generation` atomically inside the INSERT. The handle's
    /// `pid` lives outside that admission contract, so it lands as a
    /// separate, immediate write surface owned by Execute. This also
    /// keeps the `pid` column under exactly one writer (this method
    /// SET, every terminal surface CLEAR) — folding the SET into
    /// `insert_running` would split that ownership across two methods.
    ///
    /// The status renderer's per-issue
    /// `(SELECT pid FROM process_runs ...)` projection (see
    /// `SqliteIssueRepository::list_active_issues`) is the only consumer
    /// today; future debugging surfaces will pick it up automatically.
    ///
    /// Behaviour:
    ///
    /// - Sets `pid = ?2` on the row identified by `?1`.
    /// - Gated by `state = 'Running'` so a row already flipped terminal
    ///   (the stale guard, startup recovery, a concurrent reap) cannot
    ///   have its `pid` clobbered after the reap path cleared it. Every
    ///   terminal write surface in this trait clears `pid` to `NULL`;
    ///   re-populating it post-reap would surface a "still-running" pid
    ///   in `cupola status` for a row Resolve has already finalised.
    /// - A no-op match (row missing or already terminal) is **not** an
    ///   error here. Unlike `mark_succeeded` / `mark_failed` /
    ///   `mark_stale` / `mark_pr_created` / `append_delivered_thread_id`
    ///   — every other surface that gates on a row state — `set_pid` is
    ///   pure observability. A row reaped between the spawn return and
    ///   this write is genuinely no longer interesting to display; the
    ///   `status` command degrades to a `pid:-` cell rather than failing
    ///   the cycle. The caller (`spawn_pool::admit_spawn`) logs the
    ///   anomaly at `warn` and continues so a spawn-handle leak cannot
    ///   masquerade as a terminal cycle error.
    fn set_pid(&self, run_id: i64, pid: u32) -> Result<()>;

    /// Return every `process_runs` row whose `state` is currently
    /// `Running`, in ascending `id` order so observation is stable across
    /// Resolve passes and tests.
    ///
    /// Resolve scans this set every cycle to reap exited processes;
    /// startup recovery scans the same set to flip orphaned `Running`
    /// rows to `is_stale = true`. Both consumers read whole rows, not
    /// just primary keys, so the projection includes every field
    /// `ProcessRun` exposes.
    fn list_running(&self) -> Result<Vec<ProcessRun>>;

    /// Flip a `Running` row to terminal `Succeeded` and persist the
    /// adapter-parsed output. Resolve's success-path write per the
    /// `state UPDATE -> Succeeded`, `pid CLEAR`,
    /// `session_id SET / overwrite`, and `parsed_output SET` rows in
    /// `docs/architecture/metadata.md`.
    ///
    /// Behaviour:
    ///
    /// - Sets `state = 'Succeeded'`, clears `pid`, stamps `finished_at =
    ///   now()`, and writes `parsed_output` as JSON.
    /// - When `final_session_id` is `Some(_)`, overwrites the existing
    ///   `session_id` column. When `None`, the existing value is left
    ///   untouched (per metadata: "SET / overwrite ... if backend
    ///   surfaces authoritative final session ID on exit"). This
    ///   protects a future Execute-side write that records `session_id`
    ///   immediately after spawn from being clobbered when the adapter
    ///   has no final id to surface.
    /// - Gated by `state = 'Running'` so a row already flipped terminal
    ///   (by the stale guard, by startup recovery, or by a concurrent
    ///   reap) is not overwritten. A no-op match surfaces as `Err` so
    ///   callers see the contract violation rather than a silent skip.
    fn mark_succeeded(
        &self,
        run_id: i64,
        parsed_output: &ParsedOutput,
        final_session_id: Option<&str>,
    ) -> Result<()>;

    /// Flip a `Running` row to terminal `Failed` and persist a
    /// human-readable failure detail. Resolve's failure-path write per
    /// the `state UPDATE -> Failed`, `pid CLEAR`, `session_id SET /
    /// overwrite`, `parsed_output SET None`, `finished_at SET`, and
    /// `error_message SET` rows in `docs/architecture/metadata.md`.
    ///
    /// T5.6 introduces this surface for the parse-failure branch (clean
    /// exit, adapter could not produce a typed `ParsedOutput`). Per the
    /// metadata table the same write also covers the non-zero-exit
    /// branch owned by a later slice — both surface as a `Failed` row
    /// with `is_stale = false`. The stale-guard / post-spawn rate-limit
    /// branches (which set `is_stale = true`) are deliberately not
    /// folded in: they belong to T5.7 and the rate-limit slice and need
    /// a different write surface.
    ///
    /// Behaviour:
    ///
    /// - Sets `state = 'Failed'`, clears `pid`, stamps `finished_at =
    ///   now()`, writes `error_message`, and explicitly clears
    ///   `parsed_output` so a row that once had a stale parse cannot
    ///   leave its prior payload visible after being re-marked.
    /// - When `final_session_id` is `Some(_)`, overwrites the existing
    ///   `session_id` column. When `None`, the existing value is left
    ///   untouched (per metadata: "SET / overwrite ... if backend
    ///   surfaces authoritative final session ID on exit"). A future
    ///   `Continue` retry needs the authoritative session id even when
    ///   the prior run could not be parsed.
    /// - Leaves `is_stale` untouched. Rows arrive here with `is_stale =
    ///   false` from the INSERT default; the two writers that flip it to
    ///   true (stale guard, post-spawn rate-limit) own their own write
    ///   surface and do not flow through this method.
    /// - Gated by `state = 'Running'` so a row already flipped terminal
    ///   (by the stale guard, by startup recovery, or by a concurrent
    ///   reap) is not overwritten. A no-op match surfaces as `Err` so
    ///   callers see the contract violation rather than a silent skip.
    fn mark_failed(
        &self,
        run_id: i64,
        error_message: &str,
        final_session_id: Option<&str>,
    ) -> Result<()>;

    /// Flip a `Running` row to terminal `Failed` + `is_stale = true` and
    /// drop any agent-surfaced output. Resolve's stale-guard write per
    /// the `is_stale SET true | Resolve | registered_state !=
    /// current_state at reap`, `parsed_output SET None | ... or stale
    /// guard`, and `error_message SET | ... or stale guard` rows in
    /// `docs/architecture/metadata.md`.
    ///
    /// T5.7 introduces this surface for the case where the issue's
    /// `state` column changed between admission (`registered_state`) and
    /// reap (`current_state`). Per `docs/architecture/polling-loop.md`'s
    /// "Stale guard" section: "When a run is stale, its output must not
    /// affect workflow retry logic or post-processing decisions. Resolve
    /// therefore discards `parsed_output` for stale runs."
    ///
    /// Behaviour:
    ///
    /// - Sets `state = 'Failed'`, `is_stale = 1`, clears `pid`, stamps
    ///   `finished_at = now()`, writes `error_message`, and explicitly
    ///   clears `parsed_output` so a payload the agent surfaced cannot
    ///   leak past the guard. Even though stale runs are skipped by
    ///   `consecutive_failures` accounting (per the `is_stale=true` rule
    ///   in `docs/architecture/data-model.md`), Decide also relies on
    ///   `parsed_output` being absent so post-processing can never act on
    ///   discarded output by mistake.
    /// - When `final_session_id` is `Some(_)`, overwrites the existing
    ///   `session_id` column. When `None`, the existing value is left
    ///   untouched. A future `Continue` retry needs the authoritative
    ///   session id even though *this* run is being discarded.
    /// - Gated by `state = 'Running'` so a row already flipped terminal
    ///   (by startup recovery, by a concurrent reap, or by the rate-limit
    ///   slice's own `is_stale = true` write surface) is not overwritten.
    ///   A no-op match surfaces as `Err` so callers see the contract
    ///   violation rather than a silent skip.
    ///
    /// The post-spawn rate-limit branch (`AgentExit.rate_limit =
    /// Some(_)`) also needs `Failed + is_stale = true`, but its
    /// `error_message` shape and the failing test that pins it belong to
    /// a separate slice. The two write surfaces are deliberately distinct
    /// so each slice's primary verification can pin the wording it owns.
    fn mark_stale(
        &self,
        run_id: i64,
        error_message: &str,
        final_session_id: Option<&str>,
    ) -> Result<()>;

    /// Persist the PR number returned by a successful `CreatePr` and flip
    /// `acted_on_output` to `true` so Decide stops re-emitting `Push +
    /// CreatePr` for this run. The deferred Execute write per the
    /// `pr_number SET | Execute (deferred) | CreatePr succeeded` and
    /// `acted_on_output SET true | Execute (deferred) | all
    /// post-processing for the run completed` rows in
    /// `docs/architecture/metadata.md`, and the
    /// `(run_id, pr_number) and acted_on_output=true` line in
    /// `docs/architecture/decision.md`.
    ///
    /// Behaviour:
    ///
    /// - Sets `pr_number = ?2` and `acted_on_output = 1` in one UPDATE
    ///   so a partial write where one column lands without the other is
    ///   not observable. Decide's gate keys off `acted_on_output`; an
    ///   intermediate state with `pr_number` set but `acted_on_output`
    ///   still false would silently re-emit `CreatePr` and look like a
    ///   duplicate write.
    /// - Gated by `state = 'Succeeded' AND acted_on_output = 0`. The
    ///   crash-replay contract per `docs/architecture/polling-loop.md`
    ///   re-fires `Push + CreatePr` after a crash before deferred
    ///   persist, so a row already past this gate must surface as `Err`
    ///   rather than silently overwrite a previously-persisted PR
    ///   number with a freshly-returned (idempotent) one. The
    ///   `state = 'Succeeded'` predicate also rejects rows that were
    ///   reclassified as `Failed` (parse failure, stale guard) between
    ///   the prior cycle and this one — Decide would not have re-emitted
    ///   for them, but the gate makes the contract explicit instead of
    ///   trusting a caller invariant.
    /// - Leaves every other column (`parsed_output`, `session_id`,
    ///   `error_message`, `is_stale`, `finished_at`, etc.) untouched.
    ///   `parsed_output` in particular must remain the original
    ///   `PrDraft`: Decide and the deferred chain both re-read it on
    ///   crash-replay, and clearing it here would break that path.
    fn mark_pr_created(&self, run_id: i64, pr_number: u64) -> Result<()>;

    /// Append one successfully-delivered review-thread id to a
    /// `Succeeded` run's `delivered_thread_ids`. The Execute-owned
    /// immediate write per the `delivered_thread_ids APPEND one id |
    /// Execute (immediate) | one ReplyAndResolveThread succeeded;
    /// persisted before the next thread is attempted` row in
    /// `docs/architecture/metadata.md`, and the
    /// `ProcessRun.delivered_thread_ids after each successful
    /// review-thread reply` line in that doc's "Per-cycle persistence
    /// points" / "Immediate Execute-owned writes" section.
    ///
    /// Behaviour:
    ///
    /// - Appends `thread_id` to the JSON array stored in
    ///   `delivered_thread_ids`, preserving insertion order so the
    ///   on-disk column reflects the order Execute observed successful
    ///   `Tracker::reply_and_resolve_thread` calls. The append must be
    ///   performed as a single atomic update so that no concurrent
    ///   writer can interleave between reading the existing array and
    ///   writing the extended one.
    /// - Leaves every other column (`state`, `is_stale`, `pid`,
    ///   `session_id`, `pr_number`, `parsed_output`, `acted_on_output`,
    ///   `error_message`, `finished_at`) untouched. In particular
    ///   `acted_on_output` stays at its caller-observed value: this
    ///   slice owns only the per-thread append, and the deferred
    ///   end-of-batch flip that closes the ThreadReplies chain belongs
    ///   to a later slice.
    /// - Gated by `state = 'Succeeded' AND acted_on_output = 0`. The
    ///   `state = 'Succeeded'` half rejects rows that never passed
    ///   Resolve's success path (`Running` rows still under spawn,
    ///   `Failed` rows the stale guard / parse-failure flipped). The
    ///   `acted_on_output = 0` half is the crash-replay boundary:
    ///   appending after the deferred persist flipped the boolean
    ///   would silently grow the array past the point Decide treats
    ///   the chain as complete. A no-op match surfaces as `Err` so
    ///   callers see the contract violation rather than a silent skip,
    ///   matching every other terminal write surface in this trait.
    /// - Does not deduplicate against the existing array. Idempotency
    ///   is the caller's responsibility: Execute reads
    ///   `delivered_thread_ids` from the row before dispatching and
    ///   skips ids already present, so a duplicate append would only
    ///   land on a regression in that read path. Folding a
    ///   "skip-if-present" guard into the append surface would mask
    ///   that regression and inflate the gate this slice ships.
    fn append_delivered_thread_id(&self, run_id: i64, thread_id: &str) -> Result<()>;

    /// Count the trailing run of `Failed` ProcessRun rows for one
    /// `(issue_id, kind, run_generation)` triple per the
    /// `consecutive_failures derivation` algorithm in
    /// `docs/architecture/data-model.md`:
    ///
    /// > For `(issue_id, kind, run_generation = issue.run_generation)`,
    /// > scan `ProcessRun` rows by `index DESC`:
    /// > - skip rows where `is_stale = true`
    /// > - count rows where `state = Failed`
    /// > - stop at the first `state = Succeeded` or `state = Running`
    ///
    /// Returns the count of trailing `Failed` rows.
    ///
    /// Decide reads this counter to gate the retry-exhaustion
    /// transitions per `docs/architecture/state-machine.md` (the
    /// `Idle -> Paused` row when init retries are spent, the
    /// `*Fixing -> Paused` rows when a fix kind exhausts its budget).
    /// Issue #115 introduces this surface so the `Paused` transitions
    /// stop being unreachable in production: until now no read path
    /// existed that reproduced the doc's "scan idx DESC and stop at
    /// the first non-Failed terminal" semantics.
    ///
    /// Behaviour:
    ///
    /// - The scan is keyed on `(issue_id, kind, run_generation)`, so a
    ///   `cupola reset` that bumps `Issue.run_generation` partitions
    ///   off the prior generation's failures cleanly. New ProcessRuns
    ///   inherited the post-reset generation at INSERT time per the
    ///   data-model doc; older rows with smaller `run_generation`
    ///   never enter the count.
    /// - Stale rows are skipped without resetting the count, matching
    ///   the doc bullet "skip rows where is_stale = true". A stale
    ///   row sandwiched between two genuine Failed rows therefore
    ///   counts as two consecutive failures, not zero. The stale-guard
    ///   is `polling-loop.md`'s mechanism for "this run was
    ///   discarded"; treating it as a continuation of the trailing
    ///   Failed run is what keeps retry budget honest across
    ///   stale-guarded cycles.
    /// - The first non-stale `Succeeded` or `Running` row stops the
    ///   scan, even when there are older Failed rows behind it. This
    ///   matches the spec's "trailing run of failures" semantics: a
    ///   successful retry resets the budget for the next chain.
    /// - An empty result set (no rows at all for this triple) returns
    ///   `0`. That is the correct count: zero failures have been
    ///   observed so the next attempt is the first one.
    fn consecutive_failures(
        &self,
        issue_id: i64,
        kind: ProcessRunKind,
        run_generation: u32,
    ) -> Result<u32>;

    /// Return the latest [`RawProcessRow`] per [`ProcessRunKind`] for
    /// one `(issue_id, run_generation)` pair, in `kind ASC` order.
    ///
    /// Used by Collect to build the per-issue
    /// [`crate::domain::snapshot::ProcessesSnapshot`] without exposing
    /// the SQLite-side `MAX(idx)` projection through the port. At most
    /// four rows are returned — one per [`ProcessRunKind`] variant —
    /// and the kind set is whatever the underlying table currently
    /// holds for the triple (a kind that has never been admitted is
    /// simply absent from the result).
    ///
    /// Rows from a different `run_generation` are excluded: a `cupola
    /// reset` that bumps `Issue.run_generation` partitions the prior
    /// generation's runs cleanly off the snapshot view, matching the
    /// same partitioning [`Self::consecutive_failures`] applies. This
    /// keeps the post-reset Decide phase from observing stale
    /// `Succeeded` / `Failed` rows that would otherwise force
    /// post-processing on a discarded chain.
    ///
    /// The `kind ASC` ordering is a stability guarantee for log lines
    /// and tests rather than a Decide-side requirement: Collect
    /// dispatches each row into its matching
    /// [`crate::domain::snapshot::ProcessesSnapshot`] slot by `kind`,
    /// so the iteration order is not semantically observable. Pinning
    /// it in the contract avoids flaky test diffs across SQLite plan
    /// changes.
    fn latest_per_kind_in_generation(
        &self,
        issue_id: i64,
        run_generation: u32,
    ) -> Result<Vec<RawProcessRow>>;
}
