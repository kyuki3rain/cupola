//! `cupola start --foreground` — foreground daemon entry point.
//!
//! Authoritative for: R-CMD.2, R-NF.4 (graceful-shutdown wiring),
//! R-PL.13 (startup recovery → polling-loop hand-off).
//!
//! See `docs/commands/start.md`. T7.9.e wires the foreground variant of
//! the start command: load the validated config, atomically claim the
//! PID file, run startup recovery (T5.8) against the persisted
//! `process_runs` table, register signal handlers that feed the
//! polling-loop driver's shutdown channel (T7.9.d), drive the loop, and
//! best-effort delete the PID file on the way out.
//!
//! Daemon-mode detach (`fork`/`setsid`/stdio redirect) is intentionally
//! out of scope here; that is T7.9.f. Asking for it from this entry
//! point surfaces as [`StartError::DaemonNotImplemented`] so users get a
//! clear "use --foreground" message instead of a confusing failure
//! mid-startup.
//!
//! ## Cycle body
//!
//! The polling cycle body (the six-phase Resolve → Discover → Collect
//! → Decide → Persist → Execute pipeline from
//! `docs/architecture/polling-loop.md`) is a no-op in this slice. The
//! tracker probe, runner probes, and spawn-pool wiring those phases
//! depend on land in subsequent slices; this slice's job is to prove
//! the *daemon lifecycle* — config + PID + recovery + signals + ticker
//! exit — works end-to-end so later slices can drop their cycle code in
//! through the existing `FnMut() -> impl Future` seam.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use thiserror::Error;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::watch;

use crate::adapter::outbound::sqlite::{self, SqliteBootstrapError, SqliteProcessRunRepository};
use crate::application::config::{Config, ConfigError};
use crate::application::init::{CONFIG_FILE, CUPOLA_DIR, DATABASE_FILE, PID_FILE};
use crate::application::polling_loop;
use crate::application::port::process_alive::ProcessAlivePort;
use crate::application::recover_orphans;
use crate::application::status::ProcessMode;

/// Failure modes surfaced by [`run_foreground`]. Each variant maps to a
/// row in `docs/commands/start.md`'s "Errors" table; the CLI adapter
/// owns the exit-code translation.
#[derive(Debug, Error)]
pub enum StartError {
    #[error("config file not found: {} (run `cupola init` first)", path.display())]
    ConfigMissing { path: PathBuf },
    #[error("invalid config: {source}")]
    Config {
        #[source]
        source: ConfigError,
    },
    #[error(
        "database not found: {} — run `cupola init` to create it",
        path.display()
    )]
    DatabaseMissing { path: PathBuf },
    #[error("failed to open the control-plane database: {source}")]
    Database {
        #[source]
        source: SqliteBootstrapError,
    },
    /// Documented as exit 3 in `docs/commands/start.md` so callers can
    /// distinguish "stop the daemon first" from "fix your config".
    #[error("cupola is already running (pid={pid})")]
    AlreadyRunning { pid: u32 },
    #[error("failed to write PID file {}: {source}", path.display())]
    PidFile {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to register signal handler: {source}")]
    Signal {
        #[source]
        source: io::Error,
    },
    #[error("failed to recover orphan processes: {source}")]
    OrphanRecovery {
        #[source]
        source: anyhow::Error,
    },
    /// Reserved for the not-yet-foreground branch so users get a clear
    /// pointer rather than a partial-startup error. Daemon-mode detach
    /// lands in T7.9.f.
    #[error("daemon mode is not yet implemented; pass `--foreground` (T7.9.f)")]
    DaemonNotImplemented,
}

/// Inputs the CLI builds and the use case consumes. Kept as a value type
/// so the application layer never sees `clap`-derived shapes.
#[derive(Debug, Clone)]
pub struct StartOptions {
    pub mode: ProcessMode,
    /// Override `cupola.toml`'s `polling_interval_secs`. `None` means
    /// "use the configured value verbatim".
    pub polling_interval_override: Option<Duration>,
}

/// Drive the foreground daemon: claim the PID file, run startup
/// recovery, mount the polling-loop ticker, and shut down on
/// SIGTERM/SIGINT/SIGHUP.
///
/// Caller contract:
/// - `repo_root` is the directory that owns `.git` (the CLI walks up
///   from cwd, just like `init` and `status`).
/// - `alive` is the production [`ProcessAlivePort`] in the binary, and
///   a fake in tests; both the PID-file race check and orphan recovery
///   share this dependency rather than constructing their own probes.
/// - This function must be called from inside a tokio runtime — the
///   signal-handler registration uses `tokio::signal::unix::signal`.
pub async fn run_foreground<A>(
    repo_root: &Path,
    options: StartOptions,
    alive: &A,
) -> Result<(), StartError>
where
    A: ProcessAlivePort + ?Sized,
{
    if !matches!(options.mode, ProcessMode::Foreground) {
        return Err(StartError::DaemonNotImplemented);
    }

    let cupola_dir = repo_root.join(CUPOLA_DIR);
    let config_path = cupola_dir.join(CONFIG_FILE);
    let db_path = cupola_dir.join(DATABASE_FILE);
    let pid_path = cupola_dir.join(PID_FILE);

    // 1. Load and validate config. `Config::load` runs validation
    //    internally and rejects empty required fields / zero polling
    //    interval, so the daemon never enters the loop with a config
    //    that would panic `tokio::time::interval` downstream.
    if !config_path.is_file() {
        return Err(StartError::ConfigMissing { path: config_path });
    }
    let config = Config::load(&config_path).map_err(|source| match source {
        ConfigError::NotFound { path } => StartError::ConfigMissing { path },
        other => StartError::Config { source: other },
    })?;

    // 2. Database must exist. Bootstrap re-applies idempotent schema
    //    migrations so a daemon coming up against a slightly older DB
    //    file picks up new columns without manual intervention.
    if !db_path.is_file() {
        return Err(StartError::DatabaseMissing { path: db_path });
    }
    let conn = sqlite::bootstrap(&db_path).map_err(|source| StartError::Database { source })?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // 3. Claim the PID file atomically. The two-line format and
    //    O_CREAT|O_EXCL contract are owned here; `cupola status` reads
    //    the same shape via `application::status::inspect_pid_file`.
    write_pid_file_atomic(&pid_path, alive, options.mode)?;
    // The guard removes the PID file on every exit path (Ok or panic
    // unwinding through the use case), matching step 9 of
    // `docs/commands/start.md`'s "Graceful shutdown" sequence.
    let _pid_guard = PidFileGuard::new(&pid_path);

    // 4. Startup recovery — orphan `state=Running` rows from the
    //    previous daemon's crash get SIGKILL'd (best-effort) and
    //    flipped Failed/`is_stale=true` so they cannot consume the
    //    new daemon's retry budget. This must run *before* the
    //    polling loop so the first cycle sees a coherent DB state.
    let recovery = recover_orphans::recover_orphans(&process_repo, alive)
        .map_err(|source| StartError::OrphanRecovery { source })?;
    if recovery.recovered_count > 0 {
        tracing::info!(
            recovered = recovery.recovered_count,
            killed_pids = ?recovery.killed_pids,
            "startup recovery: reconciled orphan Running rows from a prior daemon",
        );
    }

    // 5. Signal handlers feed the same `watch::Receiver<bool>` shape
    //    `polling_loop::run` consumes. SIGTERM/SIGINT/SIGHUP all
    //    initiate graceful shutdown; SIGHUP is *not* a config-reload
    //    trigger per `docs/commands/start.md`.
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    spawn_signal_listener(shutdown_tx)?;

    // 6. Drive the polling-loop ticker. The cycle body is a no-op in
    //    this slice (see module docs); subsequent slices wire the
    //    six-phase pipeline through this same `FnMut() -> impl Future`
    //    seam.
    let interval = options
        .polling_interval_override
        .unwrap_or_else(|| Duration::from_secs(config.polling_interval_secs));
    tracing::info!(
        polling_interval_secs = interval.as_secs_f64(),
        "cupola start --foreground: polling loop entering",
    );
    polling_loop::run(interval, shutdown_rx, || async { Ok(()) }).await;

    tracing::info!("cupola start --foreground: graceful shutdown complete");
    // PidFileGuard's Drop runs after this returns — explicit drop is
    // not required, but keeping the binding alive until here documents
    // the lifetime and prevents a future refactor from accidentally
    // shortening it.
    drop(_pid_guard);

    Ok(())
}

/// Atomically create the PID file with `O_CREAT|O_EXCL`. If the file
/// exists with a live PID, surface [`StartError::AlreadyRunning`] so
/// the CLI can render the documented exit-3 message; if it exists with
/// a *parseable + provably dead* PID, treat it as stale and replace it.
/// An empty / unparseable file is treated as a contender mid-write
/// rather than stale: deleting it would break the O_CREAT|O_EXCL
/// single-daemon invariant by clearing another process's just-claimed
/// slot.
fn write_pid_file_atomic<A>(path: &Path, alive: &A, mode: ProcessMode) -> Result<(), StartError>
where
    A: ProcessAlivePort + ?Sized,
{
    use std::fs::OpenOptions;
    use std::io::{ErrorKind, Write};

    // The retry loop matters: a stale file must be unlinked *before*
    // the create_new attempt that succeeds, and an attacker between
    // remove and create cannot win because the second `create_new`
    // would itself surface AlreadyExists and re-evaluate. We only
    // retry once on stale to keep the loop bounded — a second
    // AlreadyExists with a still-live PID immediately returns the
    // documented exit-3.
    let mut already_retried_after_stale = false;
    loop {
        match OpenOptions::new().write(true).create_new(true).open(path) {
            Ok(mut file) => {
                let mode_str = match mode {
                    ProcessMode::Foreground => "foreground",
                    ProcessMode::Daemon => "daemon",
                };
                let pid = std::process::id();
                // Two-line shape per `docs/commands/start.md` "PID file
                // format". `cupola status` parses the same lines via
                // `application::status::parse_pid_file`.
                if let Err(source) = write!(file, "{pid}\n{mode_str}\n") {
                    // The exclusive-create succeeded but the write did
                    // not — leaving the half-formed file on disk would
                    // force the next start through the stale-cleanup
                    // path (or worse, into the unparseable branch
                    // above). Drop the handle first to release the
                    // OS-level lock on Windows; on Unix `remove_file`
                    // does not need this but keeping the order
                    // platform-agnostic costs nothing. Best-effort
                    // unlink — surface the *original* write error
                    // either way.
                    drop(file);
                    let _ = fs::remove_file(path);
                    return Err(StartError::PidFile {
                        path: path.to_path_buf(),
                        source,
                    });
                }
                return Ok(());
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                // Only conclude "stale" when we can *both* parse a PID
                // and prove that PID is dead. An empty or malformed
                // file is what a concurrent `cupola start` looks like
                // between its own create_new and write — unlinking it
                // would let two daemons run simultaneously.
                let Some(pid) = read_existing_pid(path) else {
                    return Err(StartError::AlreadyRunning { pid: 0 });
                };
                if alive.is_alive(pid) {
                    return Err(StartError::AlreadyRunning { pid });
                }
                if already_retried_after_stale {
                    // Two AlreadyExists in a row means another writer
                    // is racing us. Treat the contender as
                    // authoritative and report already-running rather
                    // than spin-looping.
                    return Err(StartError::AlreadyRunning { pid });
                }
                // Stale PID file. NotFound on remove is benign — a
                // concurrent `cupola stop` (or another start that
                // beat us to the cleanup) already unlinked it. Either
                // way the next create_new attempt is the right next
                // step.
                match fs::remove_file(path) {
                    Ok(()) => {}
                    Err(e) if e.kind() == ErrorKind::NotFound => {}
                    Err(source) => {
                        return Err(StartError::PidFile {
                            path: path.to_path_buf(),
                            source,
                        });
                    }
                }
                already_retried_after_stale = true;
            }
            Err(e) => {
                return Err(StartError::PidFile {
                    path: path.to_path_buf(),
                    source: e,
                });
            }
        }
    }
}

/// Read the first line of the PID file as a `u32`, applying the same
/// validity bounds `application::status::parse_pid_file` enforces (PID
/// 0 and overflow past `i32::MAX` are rejected so the kill path cannot
/// signal an unintended target). Returns `None` if the file cannot be
/// read or parsed; the caller treats `None` as "stale, replace".
fn read_existing_pid(path: &Path) -> Option<u32> {
    let content = fs::read_to_string(path).ok()?;
    let first = content.lines().next()?.trim();
    let pid = first.parse::<u32>().ok()?;
    if pid == 0 || pid > i32::MAX as u32 {
        return None;
    }
    Some(pid)
}

/// Spawn the signal-listener task. Any of SIGTERM, SIGINT, or SIGHUP
/// flips the shutdown channel to `true`; the polling-loop driver
/// returns at its next select-arm tick.
fn spawn_signal_listener(shutdown_tx: watch::Sender<bool>) -> Result<(), StartError> {
    let mut sigterm =
        signal(SignalKind::terminate()).map_err(|source| StartError::Signal { source })?;
    let mut sigint =
        signal(SignalKind::interrupt()).map_err(|source| StartError::Signal { source })?;
    let mut sighup =
        signal(SignalKind::hangup()).map_err(|source| StartError::Signal { source })?;

    tokio::spawn(async move {
        // `tokio::select!` resolves on the first signal the runtime
        // delivers. After the first signal we set shutdown=true and
        // exit; subsequent signals during graceful shutdown are
        // currently ignored by this slice. The "double-Ctrl-C =
        // forced-shutdown" escape hatch from `cupola-old` is
        // intentionally deferred until the cycle body grows
        // in-flight spawns to clean up.
        let signal_name = tokio::select! {
            _ = sigterm.recv() => "SIGTERM",
            _ = sigint.recv() => "SIGINT",
            _ = sighup.recv() => "SIGHUP (config reload not supported; restart to apply changes)",
        };
        tracing::info!(
            signal = signal_name,
            "received signal; initiating graceful shutdown"
        );
        // Send error implies the receiver was dropped — i.e. the
        // polling loop already exited on its own. That is fine; the
        // shutdown sequence is idempotent.
        let _ = shutdown_tx.send(true);
    });

    Ok(())
}

/// RAII guard: best-effort delete the PID file on Drop so every exit
/// path — graceful shutdown, error returned by the use case, panic
/// unwinding — leaves the `.cupola/` directory in a state where the
/// next `cupola start` does not have to clean up after this run.
struct PidFileGuard<'a> {
    path: &'a Path,
}

impl<'a> PidFileGuard<'a> {
    fn new(path: &'a Path) -> Self {
        Self { path }
    }
}

impl Drop for PidFileGuard<'_> {
    fn drop(&mut self) {
        // Swallow the error: if the file has already been unlinked
        // (e.g. by a racing `cupola stop`) there is nothing to do, and
        // a hard failure here would only obscure whatever caused the
        // primary exit path.
        let _ = fs::remove_file(self.path);
    }
}
