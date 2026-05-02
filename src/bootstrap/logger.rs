use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use thiserror::Error;
use tracing_appender::non_blocking::WorkerGuard;
use tracing_appender::rolling;
use tracing_subscriber::EnvFilter;
use tracing_subscriber::filter::ParseError;

/// Filename prefix for the daily-rotated daemon log files.
///
/// Files land at `<directory>/cupola.YYYY-MM-DD`, matching the layout in
/// `docs/architecture/data-model.md` and the surface that `cupola logs`
/// tails (`docs/commands/logs.md`).
pub const DAEMON_LOG_PREFIX: &str = "cupola";

#[derive(Debug, Error)]
pub enum LoggerError {
    #[error("failed to create log directory {}: {source}", path.display())]
    CreateDir {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("invalid log filter `{level}`: {source}")]
    InvalidLevel {
        level: String,
        #[source]
        source: ParseError,
    },
    #[error("global tracing subscriber already initialized")]
    AlreadyInitialized,
}

/// Owns the non-blocking appender's worker thread for the active daemon
/// logger.
///
/// Dropping the guard joins the appender worker so any buffered lines are
/// flushed to disk. The global `tracing` subscriber installed by [`bootstrap`]
/// stays in place for the rest of the process — `tracing` macros called after
/// the guard is dropped will still be accepted by the subscriber, but their
/// output will not be flushed because the worker is gone. In production the
/// guard lives for the lifetime of `main`; in tests it scopes the active
/// flush window.
#[must_use = "the LoggerGuard owns the appender worker; dropping it ends log flushing for the rest of the process"]
pub struct LoggerGuard {
    _worker: WorkerGuard,
}

/// Initialise the daily-rotated daemon logger inside `directory`.
pub fn bootstrap(directory: impl AsRef<Path>, level: &str) -> Result<LoggerGuard, LoggerError> {
    let directory = directory.as_ref();
    fs::create_dir_all(directory).map_err(|source| LoggerError::CreateDir {
        path: directory.to_path_buf(),
        source,
    })?;

    let filter = EnvFilter::try_new(level).map_err(|source| LoggerError::InvalidLevel {
        level: level.to_string(),
        source,
    })?;

    let appender = rolling::daily(directory, DAEMON_LOG_PREFIX);
    let (writer, worker) = tracing_appender::non_blocking(appender);

    let subscriber = tracing_subscriber::fmt::Subscriber::builder()
        .with_env_filter(filter)
        .with_writer(writer)
        .with_ansi(false)
        .finish();

    tracing::subscriber::set_global_default(subscriber)
        .map_err(|_| LoggerError::AlreadyInitialized)?;

    Ok(LoggerGuard { _worker: worker })
}
