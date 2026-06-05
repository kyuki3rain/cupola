//! `cupola start` — foreground and daemon-mode entry points.
//!
//! Authoritative for: R-CMD.2, R-NF.4 (graceful-shutdown wiring),
//! R-PL.13 (startup recovery → polling-loop hand-off).
//!
//! See `docs/commands/start.md`. T7.9.e wired the foreground variant
//! ([`run_foreground`]); T7.9.f added the daemon-mode pair: a sync
//! parent ([`run_daemon_parent`]) that does the precondition checks,
//! atomically claims the PID file, spawns a `--daemon-child` re-exec,
//! and overwrites the PID file with the child's PID before exiting so
//! `cupola status` never sees a transient dead-PID window; and an
//! async child ([`run_daemon_child`]) that `setsid()`s and runs the
//! same start sequence as foreground. The daemon child reuses the
//! same orphan-recovery → signal-handler → polling-loop body that
//! [`run_foreground`] does, via the private [`run_post_pid_claim`]
//! helper, so cycle-body changes downstream apply equally to both
//! modes.
//!
//! ## Cycle body
//!
//! Issue #114 wired the cycle body (Discover → Collect → Decide →
//! Persist → Execute, per `docs/architecture/polling-loop.md`) into the
//! ticker. This module is now responsible for assembling the
//! `application::cycle::CycleDeps` that the per-cycle closure consumes:
//! the GitHub tracker, the SQLite repositories, and the GitCli worktree
//! adapter. Resolve is intentionally absent from the wiring until the
//! `RunnerPool` shell lands in #122; the cycle body simply does not
//! call it. The widened typed Decide dispatcher and the
//! `IssueRepository::list_issues_for_decide` bulk read it consumes
//! land with #118.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use thiserror::Error;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::{Mutex, watch};

use crate::adapter::inbound::cli;
use crate::adapter::outbound::child_process_registry::ChildProcessRegistry;
use crate::adapter::outbound::git_worktree::GitCli;
use crate::adapter::outbound::github::GithubTracker;
use crate::adapter::outbound::sqlite::{
    self, SqliteBootstrapError, SqliteIssueRepository, SqliteProcessRunRepository,
    SqliteTrustedReviewSnapshotRepository,
};
use crate::application::config::{Config, ConfigError};
use crate::application::cycle::{self, CycleDeps};
use crate::application::init::{CONFIG_FILE, CUPOLA_DIR, DATABASE_FILE, PID_FILE};
use crate::application::polling_loop;
use crate::application::port::git_worktree::GitWorktree;
use crate::application::port::issue_repository::IssueRepository;
use crate::application::port::process_alive::ProcessAlivePort;
use crate::application::port::process_run_repository::ProcessRunRepository;
use crate::application::port::tracker::Tracker;
use crate::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository;
use crate::application::recover_orphans;
use crate::application::resolve;
use crate::application::spawn_pool::RunnerPool;
use crate::application::status::ProcessMode;
use crate::domain::state::State;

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
    /// Resolved in [`run_daemon_parent`] before re-exec. A failure here
    /// generally means the binary was deleted while running — a
    /// sysadmin-level event that warrants an explicit error rather
    /// than a silent fallback.
    #[error("failed to determine current executable path: {source}")]
    CurrentExe {
        #[source]
        source: io::Error,
    },
    /// `Command::spawn` failure during the parent → daemon-child re-exec.
    /// The parent rolls back the PID file before surfacing this so the
    /// next start does not have to clean up after a failed spawn.
    #[error("failed to spawn daemon child process: {source}")]
    SpawnChild {
        #[source]
        source: io::Error,
    },
    /// `setsid()` is the first action [`run_daemon_child`] takes (the
    /// CLI adapter has already bootstrapped the logger and the tokio
    /// runtime by this point — this is the first action of the use
    /// case, not the literal first syscall of the child process). A
    /// failure here means the child cannot detach from the parent's
    /// controlling terminal — surface it rather than silently running a
    /// daemon that would die when the terminal closes.
    #[error("setsid() failed: {source}")]
    Setsid {
        #[source]
        source: nix::errno::Errno,
    },
    /// The daemon parent waits for the spawned child to overwrite the
    /// PID file with its own PID before returning to the CLI; if the
    /// child fails to do so within the timeout we surface this error
    /// rather than print `started cupola (pid=N)` against a daemon
    /// that may be wedged or already dead. The parent rolls back the
    /// PID file before returning so the operator's next start does
    /// not have to walk the stale-PID branch.
    #[error(
        "daemon child {expected_pid} did not advertise itself within startup timeout (PID file currently shows: {observed_pid:?})"
    )]
    ChildStartupTimeout {
        expected_pid: u32,
        observed_pid: Option<u32>,
    },
    /// The configured `tracker.kind` does not name a backend the daemon
    /// can drive. Today only `"github"` is wired; future backends extend
    /// this match arm rather than silently falling through.
    #[error("unsupported tracker kind: {kind:?} (only \"github\" is supported)")]
    UnsupportedTracker { kind: String },
    /// Building the GitHub HTTP client failed before the daemon could
    /// enter the polling loop (e.g. an octocrab builder rejection).
    /// Surfacing this distinct from a generic config error keeps the
    /// operator's "fix the token / install gh" path visible separately
    /// from "fix the config file" wording.
    #[error("failed to build the GitHub tracker client: {source}")]
    TrackerClient {
        #[source]
        source: octocrab::Error,
    },
}

/// Inputs the foreground CLI path builds and [`run_foreground`]
/// consumes. Kept as a value type so the application layer never sees
/// `clap`-derived shapes. Daemon mode (parent / child) takes its
/// arguments directly because its option set differs (the parent
/// passes them through to the child via re-exec rather than holding
/// runtime state). Foreground always implies `ProcessMode::Foreground`
/// — we do not carry a `mode` field because the entry point already
/// fixes it; threading one through would be vestigial and invite
/// non-CLI callers to misuse it.
#[derive(Debug, Clone)]
pub struct StartOptions {
    /// Override `cupola.toml`'s `polling_interval_secs`. `None` means
    /// "use the configured value verbatim".
    pub polling_interval_override: Option<Duration>,
}

/// Resolved paths under `.cupola/` that every start path
/// (foreground / daemon parent / daemon child) needs. Centralised
/// here so a future config-path override only has to thread through
/// `StartPaths::resolve`.
struct StartPaths {
    config_path: PathBuf,
    db_path: PathBuf,
    pid_path: PathBuf,
}

impl StartPaths {
    fn resolve(repo_root: &Path) -> Self {
        let cupola_dir = repo_root.join(CUPOLA_DIR);
        Self {
            config_path: cupola_dir.join(CONFIG_FILE),
            db_path: cupola_dir.join(DATABASE_FILE),
            pid_path: cupola_dir.join(PID_FILE),
        }
    }
}

/// Run the documented start preconditions: config exists + parses, DB
/// exists + bootstraps. Shared between [`run_foreground`],
/// [`run_daemon_parent`], and [`run_daemon_child`] so the user gets
/// the same exit-1 wording from every entry point. Returns the parsed
/// [`Config`] and the bootstrapped repository so callers that need
/// them (foreground, daemon child) do not re-pay the cost.
fn check_preconditions(
    paths: &StartPaths,
) -> Result<(Config, SqliteProcessRunRepository), StartError> {
    if !paths.config_path.is_file() {
        return Err(StartError::ConfigMissing {
            path: paths.config_path.clone(),
        });
    }
    let config = Config::load(&paths.config_path).map_err(|source| match source {
        ConfigError::NotFound { path } => StartError::ConfigMissing { path },
        other => StartError::Config { source: other },
    })?;

    if !paths.db_path.is_file() {
        return Err(StartError::DatabaseMissing {
            path: paths.db_path.clone(),
        });
    }
    let conn =
        sqlite::bootstrap(&paths.db_path).map_err(|source| StartError::Database { source })?;
    Ok((config, SqliteProcessRunRepository::new(conn)))
}

/// Body shared by foreground and daemon-child start paths: orphan
/// recovery → signal handlers → cycle-deps assembly → polling-loop
/// ticker. The PID file is already claimed by the caller, so a failure
/// here lets the caller's [`PidFileGuard`] handle cleanup on the way
/// out.
async fn run_post_pid_claim<A>(
    repo_root: &Path,
    config: Config,
    process_repo: SqliteProcessRunRepository,
    alive: &A,
    polling_interval_override: Option<Duration>,
    log_label: &'static str,
) -> Result<(), StartError>
where
    A: ProcessAlivePort + ?Sized,
{
    let paths = StartPaths::resolve(repo_root);

    // Wrap the bootstrapped process-run repo into the same `Arc<dyn
    // ProcessRunRepository>` shape `CycleDeps` carries. Orphan recovery
    // is handed `as_ref()` so it sees a `&dyn ProcessRunRepository`
    // matching its existing `R: ProcessRunRepository + ?Sized` bound.
    let process_run_repo: Arc<dyn ProcessRunRepository> = Arc::new(process_repo);

    // Startup recovery — orphan `state=Running` rows from the
    // previous daemon's crash get SIGKILL'd (best-effort) and flipped
    // Failed/`is_stale=true` so they cannot consume the new daemon's
    // retry budget. Must run *before* the polling loop so the first
    // cycle sees a coherent DB state.
    let recovery = recover_orphans::recover_orphans(process_run_repo.as_ref(), alive)
        .map_err(|source| StartError::OrphanRecovery { source })?;
    if recovery.recovered_count > 0 {
        tracing::info!(
            recovered = recovery.recovered_count,
            killed_pids = ?recovery.killed_pids,
            "startup recovery: reconciled orphan Running rows from a prior daemon",
        );
    }

    // Signal handlers feed the same `watch::Receiver<bool>` shape
    // `polling_loop::run` consumes. SIGTERM/SIGINT/SIGHUP all initiate
    // graceful shutdown; SIGHUP is *not* a config-reload trigger per
    // `docs/commands/start.md`.
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    spawn_signal_listener(shutdown_tx)?;

    // Assemble the rest of the cycle dependencies. Each Sqlite repo
    // owns its own connection because `SqliteIssueRepository::new` /
    // `SqliteTrustedReviewSnapshotRepository::new` take ownership of the
    // `Connection`; WAL mode keeps concurrent readers and writers safe
    // across connections. `sqlite::bootstrap` re-applies the schema
    // every call, but the schema migration is idempotent (CREATE TABLE
    // IF NOT EXISTS), so re-opening against the already-validated DB
    // is safe — the cost is one extra DDL no-op per connection, not
    // a destructive re-run.
    let issue_conn =
        sqlite::bootstrap(&paths.db_path).map_err(|source| StartError::Database { source })?;
    let issue_repo: Arc<dyn IssueRepository> = Arc::new(SqliteIssueRepository::new(issue_conn));

    let snapshot_conn =
        sqlite::bootstrap(&paths.db_path).map_err(|source| StartError::Database { source })?;
    let snapshot_repo: Arc<dyn TrustedReviewSnapshotRepository> =
        Arc::new(SqliteTrustedReviewSnapshotRepository::new(snapshot_conn));

    let tracker = build_tracker(&config)?;
    let worktree: Arc<dyn GitWorktree> = Arc::new(GitCli::new(repo_root));

    let interval = polling_interval_override
        .unwrap_or_else(|| Duration::from_secs(config.polling_interval_secs));
    tracing::info!(
        polling_interval_secs = interval.as_secs_f64(),
        "{log_label}: polling loop entering",
    );

    // Build the [`RunnerPool`] from the configured runners. The shared
    // [`ChildProcessRegistry`] is handed both to the runners (so each
    // spawn registers its PID for the panic-hook safety net) and to the
    // pool's lifetime — `pool.shutdown()` later iterates entries and
    // sends SIGTERM/SIGKILL through the live handles, but the registry
    // remains the last-line defence for a runner Drop that cannot
    // negotiate cleanly.
    let logs_dir = paths
        .db_path
        .parent()
        .unwrap_or(repo_root)
        .join("logs")
        .join("process-runs");
    let child_registry = Arc::new(ChildProcessRegistry::new());
    // `build_runners` returns each adapter paired with its declared
    // `priority`; `RunnerPool::new` sorts that list descending so
    // admission walks higher-priority runners first per R-PL.7.
    let configured_runners = cli::build_runners(
        &config.agent.runners,
        &config.agent.permissions,
        logs_dir,
        Some(Arc::clone(&child_registry)),
    );
    let pool = Arc::new(Mutex::new(RunnerPool::new(configured_runners)));

    let process_run_repo_for_shutdown = Arc::clone(&process_run_repo);
    let issue_repo_for_shutdown = Arc::clone(&issue_repo);
    let pool_for_shutdown = Arc::clone(&pool);

    let deps = CycleDeps {
        tracker,
        issue_repo,
        process_run_repo,
        snapshot_repo,
        worktree,
        config: Arc::new(config),
        pool,
        // Issue #123 wires `LocalAction::InitializeWorkspace` into
        // Execute, which needs the repo root to derive
        // `{repo_root}/.cupola/worktrees/{feature_name}` per
        // `docs/architecture/polling-loop.md`'s "Local actions"
        // section. The CLI adapter has already resolved this to the
        // directory that owns `.git/`.
        repo_root: Arc::new(repo_root.to_path_buf()),
    };

    // Drive the polling-loop ticker. The closure clones `deps` per cycle
    // (each clone bumps the inner `Arc` refcounts), then `async move`s
    // the clone into the future so the future is `'static` — the shape
    // `polling_loop::run`'s `F: FnMut() -> Fut, Fut: Future<...>` bound
    // requires. Each cycle's future owns its own clone for the duration
    // of the await; nothing is shared between cycles beyond the shared
    // `Arc` interior the deps already encapsulate.
    polling_loop::run(interval, shutdown_rx, move || {
        let deps = deps.clone();
        async move { cycle::cycle(&deps).await }
    })
    .await;

    // Graceful shutdown (issue #206) — the daemon must not exit while
    // `state=Running` rows remain, per `docs/architecture/polling-loop.md`'s
    // "Graceful shutdown" section. Four phases, in order:
    //
    // 1. `collect_exited()` (sync) drains entries whose underlying child
    //    has already exited between polling cycles. Removes them from
    //    the pool so the next snapshot can distinguish "still running"
    //    from "completed but not yet resolved".
    //
    // 2. `pending_run_ids()` snapshot + per-id `mark_stale` (NEW) write
    //    a terminal row for every still-running entry. This phase must
    //    run BEFORE the refined Resolve pass below, because Resolve's
    //    `handle.wait().await` can block (output-pipe drain) and a
    //    `cupola stop` SIGKILL at the 30 s grace boundary that lands
    //    during a stalled Resolve would otherwise leave the row
    //    `Running`. By pre-staling first — before any await that
    //    yields to the cancellation surface — the durability
    //    invariant is committed even when the rest of shutdown is
    //    interrupted. Trade-off: runs killed during shutdown carry a
    //    coarse "shutdown reap" message instead of a refined one
    //    (exit code N / rate limited / parse failure). Operators can
    //    recover the refined detail from the per-run process-log
    //    files. Issue #206 chose durability over refinement.
    //
    // 3. Run the refined Resolve pass over the `early_drained` entries.
    //    These can take a long time (`handle.wait()` may drain output
    //    pipes); any SIGKILL during this phase still finds the in-flight
    //    rows terminal because phase 2 already wrote them.
    //
    // 4. `pool.shutdown` (SIGTERM → grace → SIGKILL) drains live
    //    spawns; each drained handle gets `handle.wait().await` for
    //    OS-level child cleanup. No DB writes here: the pre-stale
    //    already wrote terminal state, and re-attempting `mark_stale`
    //    would Err on the `WHERE state='Running'` gate.
    let early_drained = {
        let mut pool = pool_for_shutdown.lock().await;
        pool.collect_exited()
    };
    let pending_run_ids: Vec<i64> = {
        let pool = pool_for_shutdown.lock().await;
        pool.pending_run_ids()
    };
    if !pending_run_ids.is_empty() {
        tracing::info!(
            entries = pending_run_ids.len(),
            "{log_label}: pre-staling in-flight process_runs before pool drain to enforce no-Running-on-exit invariant",
        );
    }
    for run_id in &pending_run_ids {
        if let Err(error) = process_run_repo_for_shutdown.mark_stale(
            *run_id,
            "daemon graceful shutdown: row preemptively marked stale before pool drain to \
             enforce the no-Running-on-exit invariant (issue #206)",
            None,
        ) {
            // `mark_stale`'s `WHERE state='Running'` gate fails when
            // the row had already become terminal between the
            // `collect_exited` above and this snapshot (rare race).
            // The row already satisfies the invariant, so log at
            // debug and continue.
            tracing::debug!(
                run_id,
                error = %error,
                "{log_label}: shutdown pre-stale write rejected; row already terminal",
            );
        }
    }

    if !early_drained.is_empty() {
        tracing::info!(
            entries = early_drained.len(),
            "{log_label}: shutdown collected already-exited spawns; running Resolve pass",
        );
    }
    for (run_id, entry) in early_drained {
        let issue_id = entry.issue_id;
        let registered_state = entry.registered_state;
        let current_state = match issue_repo_for_shutdown.find_state_by_issue_id(issue_id) {
            Ok(Some(state)) => state,
            Ok(None) => State::Closed,
            Err(error) => {
                tracing::warn!(
                    run_id,
                    issue_id,
                    error = %error,
                    "{log_label}: shutdown early-resolve state lookup failed; skipping",
                );
                continue;
            }
        };
        if let Err(error) = resolve::resolve_exited_run(
            process_run_repo_for_shutdown.as_ref(),
            entry.runner.as_ref(),
            run_id,
            registered_state,
            current_state,
            entry.handle,
        )
        .await
        {
            tracing::warn!(
                run_id,
                issue_id,
                error = %error,
                "{log_label}: shutdown early-resolve failed for entry; continuing",
            );
        }
    }

    let shutdown_grace = Duration::from_secs(SHUTDOWN_GRACE_SECS);
    let drained = {
        let mut pool = pool_for_shutdown.lock().await;
        pool.shutdown(shutdown_grace).await
    };
    for (run_id, entry) in drained {
        // The DB row is already terminal (from the pre-stale above);
        // we only need to reap the child for OS-level cleanup. Drain
        // failures here are best-effort diagnostics — the invariant the
        // graceful-shutdown contract guarantees is already met.
        if let Err(error) = entry.handle.wait().await {
            tracing::debug!(
                run_id,
                issue_id = entry.issue_id,
                error = %error,
                "{log_label}: shutdown handle.wait drain error after pre-stale; continuing",
            );
        }
    }

    // The runner-side panic-hook safety net: anything still alive after
    // the pool's drain (e.g. a child the pool never observed because it
    // was admitted between `polling_loop::run` exiting and `shutdown()`
    // running) gets a final best-effort SIGKILL.
    child_registry.shutdown_kill_all();

    tracing::info!("{log_label}: graceful shutdown complete");
    Ok(())
}

/// Grace window the daemon allows between shutdown signal and SIGKILL
/// escalation in [`RunnerPool::shutdown`]. Lifted to a constant so a
/// future config-overridable timeout has one place to thread through.
/// 10 s mirrors the SIGTERM grace `cupola stop` already uses on the
/// daemon level (see `docs/commands/stop.md`).
const SHUTDOWN_GRACE_SECS: u64 = 10;

/// Build the [`Tracker`] adapter from the loaded [`Config`]. Today only
/// `"github"` is supported; other backends surface
/// [`StartError::UnsupportedTracker`] with the configured kind so the
/// operator's fix is "edit `cupola.toml`", not "the daemon mis-loaded
/// your config".
///
/// Mirrors the build path in `adapter::inbound::cli::build_tracker`,
/// which doctor uses. Keeping the construction side-by-side rather than
/// extracting it avoids pulling `octocrab` / `gh_token` into a new
/// shared module just for the daemon's start path; both call sites are
/// short and fail closed for unrecognised kinds.
fn build_tracker(config: &Config) -> Result<Arc<dyn Tracker>, StartError> {
    if config.tracker.kind != "github" {
        return Err(StartError::UnsupportedTracker {
            kind: config.tracker.kind.clone(),
        });
    }
    let mut builder = octocrab::Octocrab::builder();
    if let Ok(token) = gh_token::get() {
        builder = builder.personal_token(token);
    }
    let client = builder
        .build()
        .map_err(|source| StartError::TrackerClient { source })?;
    Ok(Arc::new(
        GithubTracker::new(
            client,
            config.tracker.owner.clone(),
            config.tracker.repo.clone(),
        )
        .with_trust_config(
            config.tracker.trusted_associations.clone(),
            config.tracker.trusted_reviewers.clone(),
        ),
    ))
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
    let paths = StartPaths::resolve(repo_root);
    let (config, process_repo) = check_preconditions(&paths)?;

    // Atomic O_CREAT|O_EXCL claim with the foreground daemon's own PID.
    // The two-line format is owned here; `cupola status` reads the same
    // shape via `application::status::inspect_pid_file`.
    write_pid_file_atomic(&paths.pid_path, alive, ProcessMode::Foreground)?;
    // The guard removes the PID file on every exit path (Ok or panic
    // unwinding through the use case), matching step 9 of
    // `docs/commands/start.md`'s "Graceful shutdown" sequence.
    let _pid_guard = PidFileGuard::new(&paths.pid_path);

    run_post_pid_claim(
        repo_root,
        config,
        process_repo,
        alive,
        options.polling_interval_override,
        "cupola start --foreground",
    )
    .await?;

    // PidFileGuard's Drop runs after this returns — explicit drop is
    // not required, but keeping the binding alive until here documents
    // the lifetime and prevents a future refactor from accidentally
    // shortening it.
    drop(_pid_guard);

    Ok(())
}

/// Daemon parent: validate config, atomically claim the PID file with
/// the parent's own PID, then re-exec the same binary with
/// `--daemon-child`. Returns the spawned child's PID so the CLI can
/// render `started cupola (pid=N)`. The parent never touches the
/// tokio runtime — it stays sync — because launching tokio inside a
/// process that is about to fork-via-respawn would inherit nothing
/// useful and cost startup latency.
///
/// Failure modes:
/// - Same precondition errors as [`run_foreground`].
/// - [`StartError::CurrentExe`] / [`StartError::SpawnChild`] if the
///   re-exec itself cannot proceed; the parent rolls back the PID file
///   in those cases so the next `cupola start` does not have to
///   clean up after a failed launch.
pub fn run_daemon_parent<A>(
    repo_root: &Path,
    polling_interval_secs: Option<u64>,
    log_level: Option<&str>,
    alive: &A,
) -> Result<u32, StartError>
where
    A: ProcessAlivePort + ?Sized,
{
    let paths = StartPaths::resolve(repo_root);
    let (_config, _process_repo) = check_preconditions(&paths)?;
    // The parent does not need the bootstrapped connection — the child
    // re-opens its own after `setsid()`. Drop here so the SQLite
    // file is closed before the child opens it.
    drop(_process_repo);

    // Atomic O_CREAT|O_EXCL claim with the parent's PID + `daemon`.
    // The child overwrites the first line with its own PID after
    // `setsid()` and signal-handler install; the parent then blocks
    // on `wait_for_child_pid_file` (below) until that overwrite is
    // visible. This guarantees the file always names a live PID
    // from the operator's point of view: parent PID while the parent
    // is alive, child PID once the parent returns.
    write_pid_file_atomic(&paths.pid_path, alive, ProcessMode::Daemon)?;

    let exe = std::env::current_exe().map_err(|source| {
        // Roll back the PID file so the next start sees a clean slate.
        let _ = fs::remove_file(&paths.pid_path);
        StartError::CurrentExe { source }
    })?;

    let mut cmd = Command::new(&exe);
    cmd.arg("start").arg("--daemon-child");
    if let Some(secs) = polling_interval_secs {
        cmd.arg("--polling-interval-secs").arg(secs.to_string());
    }
    if let Some(level) = log_level {
        cmd.arg("--log-level").arg(level);
    }
    // The child inherits cwd from the parent's spawn config rather
    // than rediscovering it from `/`, so `.cupola/` resolves to the
    // same directory the parent's preconditions just checked.
    cmd.current_dir(repo_root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let child = match cmd.spawn() {
        Ok(child) => child,
        Err(source) => {
            // The re-exec failed before the child took over the PID
            // file. Roll back so an operator's next `cupola start`
            // does not have to walk the stale-PID branch with a PID
            // that was never going to be alive.
            let _ = fs::remove_file(&paths.pid_path);
            return Err(StartError::SpawnChild { source });
        }
    };
    let child_pid = child.id();
    // Detach the child handle: dropping `Child` does not kill the
    // process, and once the parent exits the kernel reparents the
    // child to init so there is no zombie window.
    drop(child);

    // Block until the child has overwritten the PID file with its
    // own PID. Without this wait, `cupola status` running between
    // parent exit and the child's first action would observe the
    // parent's just-dead PID and report the daemon as stale even
    // though the child is alive. The child overwrites after
    // `setsid()` + precondition re-validation, immediately before
    // installing its own [`PidFileGuard`], so observing the file
    // here is also positive proof the child has progressed past
    // those steps and is about to enter the polling loop.
    if let Err(source) = wait_for_child_pid_file(&paths.pid_path, child_pid) {
        // Child failed to come up. Best-effort kill (it may already
        // be dead) and roll back the PID file so the next start
        // does not see a stale slot.
        if let Ok(nix_pid) = i32::try_from(child_pid).map(nix::unistd::Pid::from_raw) {
            let _ = nix::sys::signal::kill(nix_pid, nix::sys::signal::Signal::SIGTERM);
        }
        let _ = fs::remove_file(&paths.pid_path);
        return Err(source);
    }

    Ok(child_pid)
}

/// Poll the PID file for ~2 seconds waiting for it to name `expected_pid`.
/// Used by the daemon parent after `spawn()` to ensure the child has
/// taken over the PID file before the parent returns to the CLI —
/// closing the dead-PID window where `cupola status` would otherwise
/// see the parent's just-exited PID. Returns [`StartError::ChildStartupTimeout`]
/// if the child does not advertise itself within the budget.
fn wait_for_child_pid_file(path: &Path, expected_pid: u32) -> Result<(), StartError> {
    use std::thread::sleep;
    use std::time::{Duration, Instant};
    // 2s is generous: child startup is `setsid` + a config load + a
    // SQLite bootstrap + signal-handler install, all sub-100ms in
    // practice. We poll at 25ms so a fast machine returns in roughly
    // a single tick.
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if let Some(observed) = read_existing_pid(path)
            && observed == expected_pid
        {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(StartError::ChildStartupTimeout {
                expected_pid,
                observed_pid: read_existing_pid(path),
            });
        }
        sleep(Duration::from_millis(25));
    }
}

/// Daemon child entry point. Called when the binary is re-execed
/// with `--daemon-child` from [`run_daemon_parent`]. Detaches from
/// the parent's session (`setsid()`), overwrites the PID file with
/// its own PID + `daemon`, then runs the same start sequence
/// foreground does. Standard streams are already `/dev/null` (the
/// parent's `Command` set them that way), so the only "stdio
/// redirect" we need explicitly is a no-op.
///
/// The PID-file overwrite here doubles as a readiness signal: the
/// parent in [`run_daemon_parent`] blocks on observing this PID in
/// the file before printing `started cupola (pid=N)` and exiting.
/// That contract closes the user-visible window where `cupola
/// status` would otherwise see the parent's transient PID.
///
/// Caller contract:
/// - Must be called from inside a tokio runtime (signal-handler
///   registration uses `tokio::signal::unix::signal`).
/// - The parent has already created the PID file with O_CREAT|O_EXCL,
///   so this function rewrites it in place rather than racing on a
///   second exclusive create.
pub async fn run_daemon_child<A>(
    repo_root: &Path,
    polling_interval_override: Option<Duration>,
    alive: &A,
) -> Result<(), StartError>
where
    A: ProcessAlivePort + ?Sized,
{
    // First action in `run_daemon_child`: detach from the parent's
    // controlling terminal so closing the terminal that ran
    // `cupola start` does not deliver SIGHUP to the daemon. The CLI
    // adapter (`run_start_in_process`) bootstraps the logger and
    // the tokio runtime before reaching this point — this is not
    // the literal first syscall in the child process, only the
    // first action of the use case.
    nix::unistd::setsid().map_err(|source| StartError::Setsid { source })?;

    let paths = StartPaths::resolve(repo_root);
    // Re-validate. The parent already passed these checks moments
    // ago, but a hostile environment can swap files between the
    // re-exec and now; we would rather surface a precise error than
    // silently drop into the polling loop with bad inputs.
    let (config, process_repo) = check_preconditions(&paths)?;

    // Replace the parent's transient PID with our own. Status / stop
    // readers always see the long-lived daemon PID after this point,
    // and the daemon parent's `wait_for_child_pid_file` poll completes
    // on observing this write.
    overwrite_pid_file_with(&paths.pid_path, std::process::id(), ProcessMode::Daemon)?;
    let _pid_guard = PidFileGuard::new(&paths.pid_path);

    run_post_pid_claim(
        repo_root,
        config,
        process_repo,
        alive,
        polling_interval_override,
        "cupola start (daemon)",
    )
    .await?;

    drop(_pid_guard);
    Ok(())
}

/// Truncate-and-write the PID file with `<pid>\n<mode>\n`. Used by
/// the daemon parent *after* `spawn()` succeeds to replace the
/// parent's transient PID with the long-lived daemon child's PID, so
/// the file is never visibly stale. Truncating in place (instead of
/// remove+create) avoids a window where the file is briefly absent
/// and a concurrent reader would see "no daemon".
fn overwrite_pid_file_with(path: &Path, pid: u32, mode: ProcessMode) -> Result<(), StartError> {
    use std::io::Write;
    let mode_str = match mode {
        ProcessMode::Foreground => "foreground",
        ProcessMode::Daemon => "daemon",
    };
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(path)
        .map_err(|source| StartError::PidFile {
            path: path.to_path_buf(),
            source,
        })?;
    file.write_all(format!("{pid}\n{mode_str}\n").as_bytes())
        .map_err(|source| StartError::PidFile {
            path: path.to_path_buf(),
            source,
        })?;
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
        // forced-shutdown" escape hatch from the legacy implementation is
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
