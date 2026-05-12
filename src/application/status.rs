//! `cupola status` — read-only inspection of process and workflow state.
//!
//! Authoritative for: R-CMD.4.
//!
//! See `docs/commands/status.md`. T1.6 was the no-daemon slice; T2.5
//! extended the report with the active-issue table populated from
//! persisted `Idle` rows. T7.9 wires the four PID-file-aware
//! `Process: …` branches: `running (foreground|daemon, pid=N)`,
//! `not running (stale PID file cleaned)`, and
//! `not running (stale PID file exists, but cleanup failed)`.
//!
//! Detecting the missing-config and missing-DB cases here, even though
//! the corresponding tables are not yet exercised, gives users
//! actionable errors when they run `cupola status` against an
//! unbootstrapped repo. Without these guards the command would happily
//! report "Process: not running" against a directory that isn't actually
//! a Cupola project.

use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use thiserror::Error;

use crate::adapter::outbound::sqlite::{
    self, SqliteIssueRepository, SqliteOpenError, SqliteProcessRunRepository,
};
use crate::application::init::{CONFIG_FILE, CUPOLA_DIR, DATABASE_FILE, PID_FILE};
use crate::application::port::issue_repository::{IssueListingRow, IssueRepository};
use crate::application::port::process_alive::ProcessAlivePort;
use crate::application::port::process_run_repository::ProcessRunRepository;
use crate::domain::process_run::ProcessRunKind;
use crate::domain::state::State;

/// Failure modes surfaced by [`run`]. Each variant maps to a documented
/// error condition in `docs/commands/status.md`.
#[derive(Debug, Error)]
pub enum StatusError {
    #[error("config file not found: {} (run `cupola init` first)", path.display())]
    ConfigMissing { path: PathBuf },
    #[error(
        "database not found: {} — run `cupola init` to create it",
        path.display()
    )]
    DatabaseMissing { path: PathBuf },
    #[error(
        "expected {} to be a regular file, but it already exists as something else",
        path.display()
    )]
    NotARegularFile { path: PathBuf },
    #[error("failed to inspect {}: {source}", path.display())]
    Inspect {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to open the control-plane database: {source}")]
    Database {
        #[source]
        source: SqliteOpenError,
    },
    #[error("failed to read issues: {source}")]
    ReadIssues {
        #[source]
        source: anyhow::Error,
    },
    #[error("failed to read process runs: {source}")]
    ReadProcessRuns {
        #[source]
        source: anyhow::Error,
    },
}

/// Mode the running daemon advertised via the second line of the PID
/// file. Mirrors the `(foreground|daemon)` distinction in
/// `docs/commands/status.md`'s Process line table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessMode {
    Foreground,
    Daemon,
}

impl fmt::Display for ProcessMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProcessMode::Foreground => f.write_str("foreground"),
            ProcessMode::Daemon => f.write_str("daemon"),
        }
    }
}

/// Process-line state, mirroring the table in `docs/commands/status.md`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessState {
    /// No PID file present, or the file was unreadable / malformed and
    /// the conservative path is to leave it alone.
    NotRunning,
    /// PID file points at a process the OS still reports as alive.
    Running { pid: u32, mode: ProcessMode },
    /// PID file pointed at a dead PID; the file was unlinked.
    StalePidCleaned,
    /// PID file pointed at a dead PID, but the unlink failed (e.g.
    /// `EROFS`, `EACCES`); the file is still on disk.
    StalePidCleanupFailed,
}

/// Renderer-side projection of one issue row, populated by the use
/// case from the SQL-side [`IssueListingRow`] plus per-row enrichment:
/// `consecutive_failures` is computed via the `process_runs`
/// repository per the kind active in the current state; `pid_alive`
/// rides the [`ProcessAlivePort`] liveness probe; `max_retries` comes
/// from the operator's `cupola.toml`. Each field maps 1:1 to the doc's
/// "Per-issue line fields" table in `docs/commands/status.md`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveIssueRow {
    pub tracker_issue_number: u64,
    pub state: State,
    /// Latest design PR number recorded against any
    /// `Design` / `DesignFix` ProcessRun for this issue.
    pub design_pr: Option<u64>,
    /// Latest impl PR number recorded against any
    /// `Impl` / `ImplFix` ProcessRun for this issue.
    pub impl_pr: Option<u64>,
    /// `consecutive_failures` for the [`ProcessRunKind`] active in the
    /// current state — `Design` for Design* states, `DesignFix` for
    /// `DesignFixing`, `Impl` for Implementation* states, `ImplFix` for
    /// `ImplementationFixing`. `0` for Idle / terminal states, where
    /// the active-kind concept does not apply and the renderer shows
    /// `retry:-` (or omits the field).
    pub consecutive_failures: u32,
    pub init_failure_count: u32,
    /// Mirrored copy of `cupola.toml`'s `max_retries` so the renderer
    /// can produce `init_retry:N/M` without a follow-on config read.
    /// Identical for every row in a single invocation.
    pub max_retries: u32,
    pub worktree_path: Option<String>,
    /// Latest `Running`-state `process_runs.pid` for this issue, or
    /// `None` when no running spawn carries one. Probed for liveness
    /// via [`ProcessAlivePort::is_alive`] before rendering.
    pub pid: Option<u32>,
    /// Outcome of the `kill(pid, 0)`-style liveness probe — `Some(true)`
    /// for alive, `Some(false)` for dead. `None` when no `pid` was
    /// available to probe.
    pub pid_alive: Option<bool>,
    /// Latest `Failed`-state `process_runs.error_message`. The renderer
    /// uses this for the active-row `error_message:` label; `Paused`
    /// rows render `Issue.last_init_error` via `err:"…"` instead per
    /// the doc.
    pub error_message: Option<String>,
    /// `Issue.last_init_error` — surfaced as `init_error:` on `Idle`
    /// rows whose initialization is currently failing, and as `err:"…"`
    /// on `Paused` rows per `docs/commands/status.md`.
    pub last_init_error: Option<String>,
}

/// Aggregate runner-slot accounting for the status report's
/// `Runner slots (aggregate): {used}/{total}` line.
///
/// `used` counts ProcessRuns currently in state `Running` (the
/// daemon's live in-flight work, as observed by the read-only command
/// since the daemon owns the only `Running` writer). `total` is the
/// sum of `max_concurrent` across configured `[[agent.runners]]`
/// entries in `cupola.toml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunnerSlots {
    pub used: u32,
    pub total: u32,
}

/// Outcome of one successful `status` invocation. Render-side concerns
/// (how to phrase each line, which fields to include) live in the CLI
/// adapter so the use case can be unit-tested without parsing strings.
#[derive(Debug, Clone)]
pub struct StatusReport {
    pub process: ProcessState,
    pub active_issues: Vec<ActiveIssueRow>,
    pub runner_slots: RunnerSlots,
}

/// Outcome of `cupola status --all`. Mirrors [`StatusReport`] but
/// carries every persisted row (terminal states included). The
/// renderer adds the documented `hint: cupola reset …` suffix for
/// `Paused` / `Closed` rows.
#[derive(Debug, Clone)]
pub struct FullStatusReport {
    pub process: ProcessState,
    pub all_issues: Vec<ActiveIssueRow>,
    pub runner_slots: RunnerSlots,
}

/// Inspect `repo_root/.cupola/` and produce a [`StatusReport`].
///
/// `repo_root` must point at the directory that contains `.git`.
/// Walking up from the user's cwd is the CLI adapter's responsibility,
/// exactly as in `application::init::run`. `alive` is the OS liveness
/// probe — the adapter wires the production `nix`-backed implementation;
/// tests substitute a fake. `max_retries` mirrors `cupola.toml` so the
/// renderer can produce `init_retry:N/M` without re-reading the
/// config; `runner_slots_total` is the sum of `max_concurrent` across
/// the configured `[[agent.runners]]` entries, used for the aggregate
/// runner-slot line.
pub fn run<A>(
    repo_root: impl AsRef<Path>,
    alive: &A,
    max_retries: u32,
    runner_slots_total: u32,
) -> Result<StatusReport, StatusError>
where
    A: ProcessAlivePort + ?Sized,
{
    let repo_root = repo_root.as_ref();
    let cupola_dir = repo_root.join(CUPOLA_DIR);

    let config_path = cupola_dir.join(CONFIG_FILE);
    require_regular_file(&config_path, |path| StatusError::ConfigMissing { path })?;

    let db_path = cupola_dir.join(DATABASE_FILE);
    require_regular_file(&db_path, |path| StatusError::DatabaseMissing { path })?;

    // Probe the PID file before opening the DB so the process line
    // reflects the on-disk state at one consistent moment, regardless of
    // how long the active-issue read takes.
    let pid_path = cupola_dir.join(PID_FILE);
    let process = inspect_pid_file(&pid_path, alive);

    // `status` is read-only by contract — `sqlite::open_read_only` skips
    // the WAL pragma reapplication and schema migration that `bootstrap`
    // runs, so this path cannot contend for a write lock or fail on a
    // read-only filesystem.
    let issues_conn =
        sqlite::open_read_only(&db_path).map_err(|source| StatusError::Database { source })?;
    let issue_repo = SqliteIssueRepository::new(issues_conn);
    let rows = issue_repo
        .list_active_issues()
        .map_err(|source| StatusError::ReadIssues { source })?;

    // ProcessRun reads run on their own read-only connection — the two
    // never contend (SQLite serialises readers on a shared cache, and
    // `open_read_only` is the same pragma surface) and reusing the
    // existing pattern keeps the read path straightforward.
    let process_runs_conn =
        sqlite::open_read_only(&db_path).map_err(|source| StatusError::Database { source })?;
    let process_runs = SqliteProcessRunRepository::new(process_runs_conn);

    let active_issues = enrich_rows(&rows, &process_runs, alive, max_retries)?;
    let runner_slots = compute_runner_slots(&process_runs, runner_slots_total)?;

    Ok(StatusReport {
        process,
        active_issues,
        runner_slots,
    })
}

/// `cupola status --all` variant — same preconditions and PID inspection
/// as [`run`], but the issue listing includes terminal-state rows
/// (`Completed`, `Closed`, `Paused`). The renderer adds the documented
/// hint suffix for `Paused` / `Closed` rows; every other field renders
/// identically to the active-row format.
pub fn run_all<A>(
    repo_root: impl AsRef<Path>,
    alive: &A,
    max_retries: u32,
    runner_slots_total: u32,
) -> Result<FullStatusReport, StatusError>
where
    A: ProcessAlivePort + ?Sized,
{
    let repo_root = repo_root.as_ref();
    let cupola_dir = repo_root.join(CUPOLA_DIR);

    let config_path = cupola_dir.join(CONFIG_FILE);
    require_regular_file(&config_path, |path| StatusError::ConfigMissing { path })?;

    let db_path = cupola_dir.join(DATABASE_FILE);
    require_regular_file(&db_path, |path| StatusError::DatabaseMissing { path })?;

    let pid_path = cupola_dir.join(PID_FILE);
    let process = inspect_pid_file(&pid_path, alive);

    let issues_conn =
        sqlite::open_read_only(&db_path).map_err(|source| StatusError::Database { source })?;
    let issue_repo = SqliteIssueRepository::new(issues_conn);
    let rows = issue_repo
        .list_all_issue_rows()
        .map_err(|source| StatusError::ReadIssues { source })?;

    let process_runs_conn =
        sqlite::open_read_only(&db_path).map_err(|source| StatusError::Database { source })?;
    let process_runs = SqliteProcessRunRepository::new(process_runs_conn);

    let all_issues = enrich_rows(&rows, &process_runs, alive, max_retries)?;
    let runner_slots = compute_runner_slots(&process_runs, runner_slots_total)?;

    Ok(FullStatusReport {
        process,
        all_issues,
        runner_slots,
    })
}

/// Per-row enrichment: take SQL-side [`IssueListingRow`] projections
/// and layer on `consecutive_failures` (via the `process_runs`
/// repository's per-kind count) plus `pid_alive` (via the OS liveness
/// probe). The same enrichment applies to active and `--all` rows so
/// both code paths see identical [`ActiveIssueRow`] shape, with the
/// renderer branching on `State` for terminal-row hint suffixes.
fn enrich_rows<P, A>(
    rows: &[IssueListingRow],
    process_runs: &P,
    alive: &A,
    max_retries: u32,
) -> Result<Vec<ActiveIssueRow>, StatusError>
where
    P: ProcessRunRepository + ?Sized,
    A: ProcessAlivePort + ?Sized,
{
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let consecutive_failures = match kind_for_state(row.state) {
            Some(kind) => process_runs
                .consecutive_failures(row.issue_id, kind, row.run_generation)
                .map_err(|source| StatusError::ReadProcessRuns { source })?,
            None => 0,
        };
        let pid_alive = row.latest_pid.map(|pid| alive.is_alive(pid));
        out.push(ActiveIssueRow {
            tracker_issue_number: row.tracker_issue_number,
            state: row.state,
            design_pr: row.design_pr,
            impl_pr: row.impl_pr,
            consecutive_failures,
            init_failure_count: row.init_failure_count,
            max_retries,
            worktree_path: row.worktree_path.clone(),
            pid: row.latest_pid,
            pid_alive,
            error_message: row.latest_error_message.clone(),
            last_init_error: row.last_init_error.clone(),
        });
    }
    Ok(out)
}

/// Aggregate runner-slot accounting. `used` is the count of
/// `Running`-state `process_runs` rows visible right now; `total` is
/// the operator-provided cap (`sum(max_concurrent)` across the
/// configured `[[agent.runners]]` entries). `Running` rows are the
/// daemon's source of truth for in-flight work — the schema flips
/// terminal states to `Failed`/`Succeeded` synchronously, so a
/// snapshot read produces a stable count even though the daemon
/// owns the writer.
fn compute_runner_slots<P>(
    process_runs: &P,
    runner_slots_total: u32,
) -> Result<RunnerSlots, StatusError>
where
    P: ProcessRunRepository + ?Sized,
{
    let running = process_runs
        .list_running()
        .map_err(|source| StatusError::ReadProcessRuns { source })?;
    let used = u32::try_from(running.len()).unwrap_or(u32::MAX);
    Ok(RunnerSlots {
        used,
        total: runner_slots_total,
    })
}

/// Map workflow [`State`] → [`ProcessRunKind`] for the
/// `consecutive_failures` lookup, mirroring the per-state ownership in
/// `docs/architecture/state-machine.md`. Idle / terminal states have
/// no active kind — the renderer shows `retry:-` (or omits the field)
/// for those.
fn kind_for_state(state: State) -> Option<ProcessRunKind> {
    match state {
        State::DesignRunning | State::DesignReviewWaiting => Some(ProcessRunKind::Design),
        State::DesignFixing => Some(ProcessRunKind::DesignFix),
        State::ImplementationRunning | State::ImplementationReviewWaiting => {
            Some(ProcessRunKind::Impl)
        }
        State::ImplementationFixing => Some(ProcessRunKind::ImplFix),
        State::Idle | State::Completed | State::Paused | State::Closed => None,
    }
}

/// Read the PID file at `pid_path`, decide which `Process:` branch to
/// render, and on a stale PID try to unlink the file.
///
/// The contract documented in `docs/commands/status.md`:
///
/// - missing file → `NotRunning`
/// - alive PID → `Running { pid, mode }`
/// - dead PID, unlink succeeds → `StalePidCleaned`
/// - dead PID, unlink fails → `StalePidCleanupFailed`
///
/// I/O errors and parse errors collapse to `NotRunning` rather than
/// surfacing as `StatusError`: the user runs `status` to diagnose
/// trouble, so a half-corrupt PID file should not abort the report. The
/// alternative — propagating a hard error — would leave the user
/// without the active-issue table they came for. A conservative
/// `NotRunning` keeps the PID file untouched so they can inspect it.
fn inspect_pid_file<A>(pid_path: &Path, alive: &A) -> ProcessState
where
    A: ProcessAlivePort + ?Sized,
{
    let content = match fs::read_to_string(pid_path) {
        Ok(s) => s,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return ProcessState::NotRunning,
        Err(err) => {
            tracing::warn!(
                pid_path = %pid_path.display(),
                error = %err,
                "failed to read PID file; treating as not running",
            );
            return ProcessState::NotRunning;
        }
    };

    let Some((pid, mode)) = parse_pid_file(&content) else {
        tracing::warn!(
            pid_path = %pid_path.display(),
            "PID file is malformed; leaving it on disk and reporting not running",
        );
        return ProcessState::NotRunning;
    };

    if alive.is_alive(pid) {
        return ProcessState::Running { pid, mode };
    }

    match fs::remove_file(pid_path) {
        Ok(()) => ProcessState::StalePidCleaned,
        // The `NotFound` race (another process unlinked the file
        // between our read and our remove) is observationally
        // identical to a successful clean-up: the file is gone and
        // there is nothing more to do.
        Err(err) if err.kind() == io::ErrorKind::NotFound => ProcessState::StalePidCleaned,
        Err(err) => {
            tracing::warn!(
                pid_path = %pid_path.display(),
                error = %err,
                "failed to unlink stale PID file",
            );
            ProcessState::StalePidCleanupFailed
        }
    }
}

/// Parse the documented `pid\nmode\n` PID-file format. Returns `None`
/// if the PID line is missing/unparseable or if the mode line is absent
/// or not one of the documented strings — the caller's contract is to
/// treat that as "leave the file alone, report not running".
fn parse_pid_file(content: &str) -> Option<(u32, ProcessMode)> {
    let mut lines = content.lines();
    let pid_line = lines.next()?;
    let pid: u32 = pid_line.trim().parse().ok()?;
    if pid == 0 {
        return None;
    }
    let mode = match lines.next()?.trim() {
        "foreground" => ProcessMode::Foreground,
        "daemon" => ProcessMode::Daemon,
        _ => return None,
    };
    Some((pid, mode))
}

/// Require `path` to point at a regular file. Mirrors the
/// error-classification pattern in `init::create_file_if_absent` so the
/// two read-only commands agree on what a healthy `.cupola/` layout
/// looks like:
///
/// - `Path::exists()` would collapse permission errors into "missing",
///   and would silently accept a directory or socket where a file is
///   expected.
/// - `symlink_metadata` lets us return the documented `*Missing`
///   variant on true `NotFound`, surface other I/O errors as
///   [`StatusError::Inspect`], and reject the wrong-kind case as
///   [`StatusError::NotARegularFile`].
fn require_regular_file(
    path: &Path,
    on_missing: impl FnOnce(PathBuf) -> StatusError,
) -> Result<(), StatusError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(()),
        Ok(_) => Err(StatusError::NotARegularFile {
            path: path.to_path_buf(),
        }),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Err(on_missing(path.to_path_buf())),
        Err(source) => Err(StatusError::Inspect {
            path: path.to_path_buf(),
            source,
        }),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use anyhow::Result as AnyResult;
    use std::sync::Mutex;
    use tempfile::TempDir;

    /// Fake `ProcessAlivePort` that answers `is_alive` from a fixed set
    /// and records `kill` calls so a test can assert it was — or was
    /// not — invoked. Mirrors the fake in `tests/startup_recovery.rs`.
    struct FakeAlive {
        alive_pids: Vec<u32>,
        killed: Mutex<Vec<u32>>,
    }

    impl FakeAlive {
        fn new(alive_pids: Vec<u32>) -> Self {
            Self {
                alive_pids,
                killed: Mutex::new(Vec::new()),
            }
        }
    }

    impl ProcessAlivePort for FakeAlive {
        fn is_alive(&self, pid: u32) -> bool {
            self.alive_pids.contains(&pid)
        }

        fn kill(&self, pid: u32) -> AnyResult<()> {
            #[allow(clippy::unwrap_used)]
            // Test-only fake; mutex lock failure here means the test
            // harness is broken, which we want surfaced loudly.
            self.killed.lock().unwrap().push(pid);
            Ok(())
        }
    }

    fn write_pid_file(dir: &Path, body: &str) -> PathBuf {
        let path = dir.join("cupola.pid");
        fs::write(&path, body).expect("write pid file");
        path
    }

    #[test]
    fn inspect_returns_not_running_when_pid_file_missing() {
        let tmp = TempDir::new().expect("tempdir");
        let alive = FakeAlive::new(vec![]);
        let state = inspect_pid_file(&tmp.path().join("cupola.pid"), &alive);
        assert_eq!(state, ProcessState::NotRunning);
    }

    #[test]
    fn inspect_returns_running_foreground_when_pid_alive() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "12345\nforeground\n");
        let alive = FakeAlive::new(vec![12345]);

        let state = inspect_pid_file(&path, &alive);

        assert_eq!(
            state,
            ProcessState::Running {
                pid: 12345,
                mode: ProcessMode::Foreground,
            }
        );
        assert!(path.exists(), "alive PID file must NOT be removed");
    }

    #[test]
    fn inspect_returns_running_daemon_when_pid_alive() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "999\ndaemon\n");
        let alive = FakeAlive::new(vec![999]);

        let state = inspect_pid_file(&path, &alive);

        assert_eq!(
            state,
            ProcessState::Running {
                pid: 999,
                mode: ProcessMode::Daemon,
            }
        );
    }

    #[test]
    fn inspect_cleans_up_stale_pid_when_dead() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "777\nforeground\n");
        // Deliberately omit 777 from `alive_pids`: the fake says dead,
        // so `inspect` must unlink the file and report the cleaned
        // branch.
        let alive = FakeAlive::new(vec![]);

        let state = inspect_pid_file(&path, &alive);

        assert_eq!(state, ProcessState::StalePidCleaned);
        assert!(!path.exists(), "stale PID file must be removed");
    }

    /// `inspect_pid_file` only attempts liveness probing — it must NEVER
    /// call `kill`. Killing belongs to `cupola stop`, not to `status`.
    #[test]
    fn inspect_never_invokes_kill_on_the_alive_port() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "777\nforeground\n");
        let alive = FakeAlive::new(vec![]);

        let _ = inspect_pid_file(&path, &alive);

        #[allow(clippy::unwrap_used)]
        let killed = alive.killed.lock().unwrap();
        assert!(
            killed.is_empty(),
            "status must not send kill signals; got {killed:?}",
        );
    }

    #[cfg(unix)]
    #[test]
    fn inspect_reports_cleanup_failed_when_unlink_fails() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "555\ndaemon\n");

        // Strip write permission from the parent directory so the
        // unlink fails with EACCES while the read still succeeds —
        // exactly the condition `StalePidCleanupFailed` documents.
        let original = fs::metadata(tmp.path()).expect("read perms").permissions();
        let mut readonly = original.clone();
        readonly.set_mode(0o555);
        fs::set_permissions(tmp.path(), readonly).expect("chmod readonly");

        // Restore writable permissions even if the assertion panics so
        // `TempDir::drop` can clean up.
        struct RestorePerms<'a> {
            dir: &'a Path,
            perms: fs::Permissions,
        }
        impl Drop for RestorePerms<'_> {
            fn drop(&mut self) {
                let _ = fs::set_permissions(self.dir, self.perms.clone());
            }
        }
        let _guard = RestorePerms {
            dir: tmp.path(),
            perms: original,
        };

        let alive = FakeAlive::new(vec![]);
        let state = inspect_pid_file(&path, &alive);

        assert_eq!(state, ProcessState::StalePidCleanupFailed);
        assert!(
            path.exists(),
            "PID file must remain on disk when cleanup fails",
        );
    }

    #[test]
    fn inspect_treats_missing_mode_line_as_malformed() {
        let tmp = TempDir::new().expect("tempdir");
        // Legacy single-line PID format (no mode line). The minimal
        // T7.9 slice rejects it conservatively rather than guessing —
        // the docs only define the foreground/daemon shapes.
        let path = write_pid_file(tmp.path(), "12345\n");
        let alive = FakeAlive::new(vec![12345]);

        let state = inspect_pid_file(&path, &alive);

        assert_eq!(state, ProcessState::NotRunning);
        assert!(
            path.exists(),
            "malformed PID file must be left on disk for the user to inspect",
        );
    }

    #[test]
    fn inspect_treats_unparseable_pid_as_malformed() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "not-a-pid\nforeground\n");
        let alive = FakeAlive::new(vec![]);

        let state = inspect_pid_file(&path, &alive);

        assert_eq!(state, ProcessState::NotRunning);
        assert!(path.exists(), "malformed PID file must be left on disk");
    }

    #[test]
    fn inspect_rejects_unknown_mode_string() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "12345\nbackground\n");
        let alive = FakeAlive::new(vec![12345]);

        let state = inspect_pid_file(&path, &alive);

        assert_eq!(state, ProcessState::NotRunning);
        assert!(path.exists());
    }
}
