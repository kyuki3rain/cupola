//! T5.8 — startup recovery for orphan `Running` rows.
//!
//! When the daemon starts, any `process_runs` row left in
//! `state = Running` is, by definition, an orphan: the prior daemon
//! process either crashed or was killed before it could reap that row,
//! and the live child it owned is no longer attached to anything that
//! could mark the row terminal.
//!
//! Per `docs/architecture/polling-loop.md` "Startup recovery":
//!
//! 1. read every `ProcessRun` row where `state == Running`,
//! 2. if `pid` is live, SIGKILL once,
//! 3. mark the row `state = Failed`, `is_stale = true`,
//!    `error_message = "orphaned at startup"`, `pid = NULL`,
//!    `finished_at = now()`,
//! 4. start the polling loop.
//!
//! `is_stale = true` is what keeps the orphan out of retry accounting
//! per `docs/architecture/data-model.md`'s `is_stale` rules — a previous
//! crash must not consume the new daemon's first cycle's retry budget
//! through `consecutive_failures`.
//!
//! This slice ships the use case + its `ProcessAlivePort` injection
//! seam. Wiring `recover_orphans` into a `cupola start` command (and
//! shipping the production `nix`-backed adapter that the issue's
//! "E2E / manual" line refers to) belongs to the daemon-loop slice and
//! is intentionally left out here.

use anyhow::Result;

use crate::application::port::process_alive::ProcessAlivePort;
use crate::application::port::process_run_repository::ProcessRunRepository;

/// The persisted `error_message` value the polling-loop spec requires
/// for orphan rows reconciled at startup. Lifted to a constant so the
/// integration test, future production logging, and any later
/// observability surface all agree on the exact string.
pub const ORPHAN_ERROR_MESSAGE: &str = "orphaned at startup";

/// Result of one startup-recovery pass. Returned for observability —
/// the eventual daemon entry point is expected to log the counts so
/// operators can see at a glance how many orphans the new daemon found.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct OrphanRecoveryResult {
    /// Number of `Running` rows that were force-failed.
    pub recovered_count: usize,
    /// PIDs that were alive at probe time and received `SIGKILL`. The
    /// list is in the order the rows were scanned (`id ASC`, per
    /// `list_running`'s contract) so logs read deterministically.
    pub killed_pids: Vec<u32>,
}

/// Force-fail every `state = Running` row, sending `SIGKILL` first to
/// any row whose `pid` the OS still reports as alive.
///
/// Behaviour:
///
/// - Reads via [`ProcessRunRepository::list_running`] in `id ASC`
///   order, so the assertions and logs are deterministic.
/// - For a row with `pid = Some(p)` where the port reports `is_alive`,
///   calls `kill(p)` exactly once. A kill that returns `Err` is logged
///   and swallowed — the spec describes the kill as best-effort, and
///   abandoning the row mid-recovery would leave it `Running` and
///   re-orphan it on the next start.
/// - For a row with `pid = None`, no kill is attempted: the prior
///   daemon crashed before [`ProcessRunRepository`] learned the PID
///   (Execute writes `pid` post-spawn through a surface a later slice
///   owns). The row is still flipped Failed/`is_stale` so it cannot
///   stay `Running` forever.
/// - Marks every visited row terminal via
///   [`ProcessRunRepository::mark_stale`]. That write already enforces
///   the full column shape required by the metadata table
///   (`state = Failed`, `is_stale = 1`, `pid = NULL`,
///   `parsed_output = NULL`, `finished_at = now()`,
///   `error_message = ?`), so there is no second write needed here.
///
/// `mark_stale` is gated on `state = 'Running'` and surfaces a no-op
/// match as `Err`. Startup recovery runs before the polling loop, so
/// nothing else should be racing against these rows; if a future caller
/// invokes this concurrently with a Resolve pass, the gate's `Err`
/// will surface here rather than be silently swallowed.
pub fn recover_orphans<R, A>(repo: &R, alive: &A) -> Result<OrphanRecoveryResult>
where
    R: ProcessRunRepository + ?Sized,
    A: ProcessAlivePort + ?Sized,
{
    let running = repo.list_running()?;
    let mut result = OrphanRecoveryResult::default();

    for run in &running {
        match run.pid {
            Some(pid) if alive.is_alive(pid) => match alive.kill(pid) {
                Ok(()) => result.killed_pids.push(pid),
                Err(err) => {
                    // Swallow the error — see the function-level doc:
                    // the spec treats SIGKILL as best-effort and the
                    // row must still be flipped terminal so it does
                    // not re-orphan on the next start.
                    tracing::warn!(
                        run_id = run.id,
                        issue_id = run.issue_id,
                        pid,
                        error = ?err,
                        "orphan SIGKILL failed; continuing with mark_stale",
                    );
                }
            },
            Some(pid) => {
                tracing::debug!(
                    run_id = run.id,
                    issue_id = run.issue_id,
                    pid,
                    "orphan PID already gone at startup; no kill needed",
                );
            }
            None => {
                // PID never landed on the row — Execute's post-spawn
                // PID write did not run before the prior crash. We
                // cannot kill what we cannot identify; the mark_stale
                // below still keeps the row from staying Running.
                tracing::warn!(
                    run_id = run.id,
                    issue_id = run.issue_id,
                    "orphan Running row has pid=NULL; cannot kill — marking stale anyway",
                );
            }
        }

        repo.mark_stale(run.id, ORPHAN_ERROR_MESSAGE, None)?;
        result.recovered_count += 1;
    }

    Ok(result)
}
