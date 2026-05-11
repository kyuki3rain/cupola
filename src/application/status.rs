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

use crate::adapter::outbound::sqlite::{self, SqliteIssueRepository, SqliteOpenError};
use crate::application::init::{CONFIG_FILE, CUPOLA_DIR, DATABASE_FILE, PID_FILE};
use crate::application::port::issue_repository::{ActiveIssueRow, AllIssueRow, IssueRepository};
use crate::application::port::process_alive::ProcessAlivePort;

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
    #[error("failed to read active issues: {source}")]
    ReadIssues {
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

/// Outcome of one successful `status` invocation. Render-side concerns
/// (how to phrase each line, which fields to include) live in the CLI
/// adapter so the use case can be unit-tested without parsing strings.
#[derive(Debug, Clone)]
pub struct StatusReport {
    pub process: ProcessState,
    pub active_issues: Vec<ActiveIssueRow>,
}

/// Outcome of `cupola status --all`. Mirrors [`StatusReport`] but
/// carries the wider [`AllIssueRow`] projection so terminal-state rows
/// (`Completed`, `Closed`, `Paused`) participate, with the extra
/// `last_init_error` field the renderer needs for the `err:"…"` suffix.
#[derive(Debug, Clone)]
pub struct FullStatusReport {
    pub process: ProcessState,
    pub all_issues: Vec<AllIssueRow>,
}

/// Inspect `repo_root/.cupola/` and produce a [`StatusReport`].
///
/// `repo_root` must point at the directory that contains `.git`.
/// Walking up from the user's cwd is the CLI adapter's responsibility,
/// exactly as in `application::init::run`. `alive` is the OS liveness
/// probe — the adapter wires the production `nix`-backed implementation;
/// tests substitute a fake.
pub fn run<A>(repo_root: impl AsRef<Path>, alive: &A) -> Result<StatusReport, StatusError>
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
    let conn =
        sqlite::open_read_only(&db_path).map_err(|source| StatusError::Database { source })?;
    let repo = SqliteIssueRepository::new(conn);
    let active_issues = repo
        .list_active_issues()
        .map_err(|source| StatusError::ReadIssues { source })?;

    Ok(StatusReport {
        process,
        active_issues,
    })
}

/// `cupola status --all` variant — same preconditions and PID inspection
/// as [`run`], but the issue listing includes terminal-state rows
/// (`Completed`, `Closed`, `Paused`).
///
/// Implemented as a sibling function rather than a flag on [`run`] so
/// the default-listing read path keeps its narrow [`ActiveIssueRow`]
/// projection: only callers that ask for `--all` pay for the wider
/// [`AllIssueRow`] read.
pub fn run_all<A>(repo_root: impl AsRef<Path>, alive: &A) -> Result<FullStatusReport, StatusError>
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

    let conn =
        sqlite::open_read_only(&db_path).map_err(|source| StatusError::Database { source })?;
    let repo = SqliteIssueRepository::new(conn);
    let all_issues = repo
        .list_all_issue_rows()
        .map_err(|source| StatusError::ReadIssues { source })?;

    Ok(FullStatusReport {
        process,
        all_issues,
    })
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
