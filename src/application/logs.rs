//! `cupola logs` use case (T7.9.b).
//!
//! Authoritative for: R-CMD.6, R-OB.2, R-OB.4. Implements the read side
//! of the daily-rotated log files written by the `tracing-appender`
//! daily roller (T1.4). Two responsibilities live here:
//!
//! 1. Picking the latest `cupola.YYYY-MM-DD` file under a given log
//!    directory. The selection rule is lex-last over the
//!    `starts_with("cupola.")` set so that the dated suffix orders
//!    correctly without parsing the date — matching how the writer side
//!    names files in `bootstrap::logger`.
//! 2. Streaming the trailing window: a one-shot tail for the default
//!    path and a poll-and-reopen loop for `--follow` so a midnight
//!    rotation seamlessly switches to the new file.
//!
//! The follow loop is deliberately written to take a writer, a polling
//! interval, and a stop predicate so unit tests can drive a few
//! iterations against an in-process buffer instead of racing the
//! binary's stdout. The CLI handler in `adapter::inbound::cli` wires
//! real stdout, the documented 200ms cadence, and an unbroken loop
//! (Ctrl-C is the natural stop signal).

use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use thiserror::Error;

/// Default trailing-line count when `-n` is omitted, per
/// `docs/commands/logs.md`.
pub const DEFAULT_TAIL_LINES: usize = 20;

/// Documented poll interval for `--follow` mode. Exposed so the CLI
/// adapter and tests share the same constant; the value is not
/// load-bearing for correctness but matches the cadence used in
/// the legacy implementation to keep operator muscle memory.
pub const FOLLOW_POLL_INTERVAL: Duration = Duration::from_millis(200);

/// Failure modes for the logs use case. The two `*Missing` variants are
/// what the CLI translates to the verbatim wording in
/// `docs/commands/logs.md`; everything else is unexpected I/O and maps
/// to the same exit code with the underlying `io::Error` chained for
/// debuggability.
#[derive(Debug, Error)]
pub enum LogsError {
    #[error("logs directory not found; run cupola start first")]
    LogsDirMissing { path: PathBuf },
    #[error("no log files found")]
    NoLogFiles { path: PathBuf },
    #[error("failed to read {}: {source}", path.display())]
    ReadDir {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to open {}: {source}", path.display())]
    OpenFile {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to read {}: {source}", path.display())]
    ReadFile {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to write to output: {source}")]
    Write {
        #[source]
        source: io::Error,
    },
}

/// Locate the latest daily log file under `log_dir`. The selection
/// criteria mirror `docs/commands/logs.md`:
///
/// * Only regular files whose name starts with `cupola.` are considered
///   — sub-directories such as `process-runs/` are skipped.
/// * Among the candidates the lex-greatest entry wins. `YYYY-MM-DD` is
///   ASCII-sortable, so this is equivalent to "newest date".
pub fn find_latest_log(log_dir: &Path) -> Result<PathBuf, LogsError> {
    // Open the directory directly rather than checking existence first.
    // A `Path::exists()` pre-check would (a) be racy, and (b) collapse
    // permission/IO failures into `false`, which would surface as
    // `LogsDirMissing` and mislead operators. By matching on the
    // `read_dir` error kind we keep the documented "missing" message
    // for `NotFound` while letting other I/O failures (e.g. EACCES)
    // bubble up as `ReadDir` with the underlying cause attached.
    let entries = match fs::read_dir(log_dir) {
        Ok(entries) => entries,
        Err(source) if source.kind() == io::ErrorKind::NotFound => {
            return Err(LogsError::LogsDirMissing {
                path: log_dir.to_path_buf(),
            });
        }
        Err(source) => {
            return Err(LogsError::ReadDir {
                path: log_dir.to_path_buf(),
                source,
            });
        }
    };

    let mut latest: Option<PathBuf> = None;
    for entry in entries {
        // Per-entry errors (lost race with deletion, transient I/O,
        // permission flips) are surfaced rather than swallowed: a
        // partial scan that returns `NoLogFiles` would mask the real
        // problem from the operator.
        let entry = entry.map_err(|source| LogsError::ReadDir {
            path: log_dir.to_path_buf(),
            source,
        })?;
        let path = entry.path();
        let file_type = entry.file_type().map_err(|source| LogsError::ReadDir {
            path: path.clone(),
            source,
        })?;
        if !file_type.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with("cupola.") {
            continue;
        }
        match &latest {
            None => latest = Some(path),
            Some(prev) => {
                let prev_name = prev.file_name().and_then(|n| n.to_str()).unwrap_or("");
                if name > prev_name {
                    latest = Some(path);
                }
            }
        }
    }

    latest.ok_or_else(|| LogsError::NoLogFiles {
        path: log_dir.to_path_buf(),
    })
}

/// Read the last `n` lines of `path` without buffering the whole file
/// in memory. The bounded `VecDeque` keeps memory usage at O(n) lines
/// regardless of file size, which matters because daemon logs can
/// easily reach tens of MB by mid-day.
pub fn read_tail_lines(path: &Path, n: usize) -> Result<Vec<String>, LogsError> {
    if n == 0 {
        return Ok(Vec::new());
    }
    let file = File::open(path).map_err(|source| LogsError::OpenFile {
        path: path.to_path_buf(),
        source,
    })?;
    let reader = BufReader::new(file);
    let mut tail: VecDeque<String> = VecDeque::with_capacity(n);
    for line in reader.lines() {
        let line = line.map_err(|source| LogsError::ReadFile {
            path: path.to_path_buf(),
            source,
        })?;
        if tail.len() == n {
            tail.pop_front();
        }
        tail.push_back(line);
    }
    Ok(tail.into_iter().collect())
}

/// Render the tail of the latest log file to `out`. This is the
/// non-`--follow` happy path: locate, read, write, exit.
pub fn print_tail(log_dir: &Path, n: usize, out: &mut impl Write) -> Result<(), LogsError> {
    let latest = find_latest_log(log_dir)?;
    let lines = read_tail_lines(&latest, n)?;
    for line in lines {
        writeln!(out, "{line}").map_err(|source| LogsError::Write { source })?;
    }
    out.flush().map_err(|source| LogsError::Write { source })?;
    Ok(())
}

/// Run the follow loop: print the tail, then stream appended lines,
/// reopening the latest file when a newer dated file appears.
///
/// The loop is parameterised so callers can drive it deterministically:
///
/// * `poll_interval` — how long to wait between read attempts when EOF
///   is reached.
/// * `should_stop` — invoked once per poll cycle; returning `true` ends
///   the loop. The CLI passes a never-stop predicate (Ctrl-C tears down
///   the process); tests pass a counter so the loop terminates.
pub fn follow_loop(
    log_dir: &Path,
    n: usize,
    poll_interval: Duration,
    out: &mut impl Write,
    mut should_stop: impl FnMut() -> bool,
) -> Result<(), LogsError> {
    let mut current = find_latest_log(log_dir)?;
    let initial_tail = read_tail_lines(&current, n)?;
    for line in initial_tail {
        writeln!(out, "{line}").map_err(|source| LogsError::Write { source })?;
    }
    out.flush().map_err(|source| LogsError::Write { source })?;

    let mut file = File::open(&current).map_err(|source| LogsError::OpenFile {
        path: current.clone(),
        source,
    })?;
    file.seek(SeekFrom::End(0))
        .map_err(|source| LogsError::ReadFile {
            path: current.clone(),
            source,
        })?;
    let mut reader = BufReader::new(file);
    let mut buf = String::new();

    loop {
        if should_stop() {
            return Ok(());
        }
        buf.clear();
        match reader.read_line(&mut buf) {
            Ok(0) => {
                // EOF: poll for rotation, then sleep before retrying.
                if let Some(newest) = latest_if_newer(log_dir, &current)? {
                    let new_file = File::open(&newest).map_err(|source| LogsError::OpenFile {
                        path: newest.clone(),
                        source,
                    })?;
                    reader = BufReader::new(new_file);
                    current = newest;
                    continue;
                }
                std::thread::sleep(poll_interval);
            }
            Ok(_) => {
                out.write_all(buf.as_bytes())
                    .map_err(|source| LogsError::Write { source })?;
                if !buf.ends_with('\n') {
                    writeln!(out).map_err(|source| LogsError::Write { source })?;
                }
                out.flush().map_err(|source| LogsError::Write { source })?;
            }
            Err(source) => {
                return Err(LogsError::ReadFile {
                    path: current.clone(),
                    source,
                });
            }
        }
    }
}

/// Return the latest log file *only if* it is different from the path
/// the follow loop is currently reading from. This is the rotation
/// trigger: when midnight produces `cupola.YYYY-MM-(DD+1)`, the loop
/// reopens it; otherwise it stays on the current file.
fn latest_if_newer(log_dir: &Path, current: &Path) -> Result<Option<PathBuf>, LogsError> {
    let newest = find_latest_log(log_dir)?;
    if newest == current {
        Ok(None)
    } else {
        Ok(Some(newest))
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    fn write(dir: &Path, name: &str, body: &str) {
        fs::write(dir.join(name), body).expect("write log file");
    }

    #[test]
    fn find_latest_log_picks_lex_last_cupola_file() {
        let tmp = TempDir::new().expect("tmp");
        write(tmp.path(), "cupola.2026-04-01", "a\n");
        write(tmp.path(), "cupola.2026-04-03", "c\n");
        write(tmp.path(), "cupola.2026-04-02", "b\n");

        let latest = find_latest_log(tmp.path()).expect("find");
        assert!(
            latest.ends_with("cupola.2026-04-03"),
            "expected lex-last, got {latest:?}",
        );
    }

    #[test]
    fn find_latest_log_skips_non_cupola_and_subdirs() {
        let tmp = TempDir::new().expect("tmp");
        write(tmp.path(), "other.log", "x\n");
        write(tmp.path(), "cupola.2026-04-02", "y\n");
        fs::create_dir_all(tmp.path().join("process-runs")).expect("mkdir");
        fs::write(
            tmp.path().join("process-runs").join("cupola.2030-01-01"),
            "should-be-ignored\n",
        )
        .expect("seed nested");

        let latest = find_latest_log(tmp.path()).expect("find");
        assert!(latest.ends_with("cupola.2026-04-02"));
    }

    #[test]
    fn find_latest_log_errors_when_dir_missing() {
        let err = find_latest_log(Path::new("/definitely/not/here")).unwrap_err();
        assert!(matches!(err, LogsError::LogsDirMissing { .. }));
    }

    #[test]
    fn find_latest_log_errors_when_no_cupola_files() {
        let tmp = TempDir::new().expect("tmp");
        write(tmp.path(), "other.log", "x\n");
        let err = find_latest_log(tmp.path()).unwrap_err();
        assert!(matches!(err, LogsError::NoLogFiles { .. }));
    }

    #[test]
    fn read_tail_lines_returns_last_n_when_file_longer() {
        let tmp = TempDir::new().expect("tmp");
        let path = tmp.path().join("cupola.2026-04-02");
        let body: String = (1..=30).map(|i| format!("line {i}\n")).collect();
        fs::write(&path, body).expect("write");

        let lines = read_tail_lines(&path, 3).expect("tail");
        assert_eq!(lines, vec!["line 28", "line 29", "line 30"]);
    }

    #[test]
    fn read_tail_lines_returns_all_when_file_shorter() {
        let tmp = TempDir::new().expect("tmp");
        let path = tmp.path().join("cupola.2026-04-02");
        fs::write(&path, "a\nb\n").expect("write");

        let lines = read_tail_lines(&path, 20).expect("tail");
        assert_eq!(lines, vec!["a", "b"]);
    }

    #[test]
    fn print_tail_writes_lines_with_trailing_newline() {
        let tmp = TempDir::new().expect("tmp");
        write(tmp.path(), "cupola.2026-04-02", "alpha\nbeta\n");
        let mut buf: Vec<u8> = Vec::new();
        print_tail(tmp.path(), 20, &mut buf).expect("print_tail");
        assert_eq!(buf, b"alpha\nbeta\n");
    }

    /// Drive the follow loop end-to-end: seed an initial file, run a
    /// few iterations while a writer thread appends a line and rotates
    /// to a newer file, then assert both the appended line and the line
    /// from the rotated file are observed in order.
    #[test]
    fn follow_loop_streams_appends_and_reopens_after_rotation() {
        let tmp = TempDir::new().expect("tmp");
        let log_dir = tmp.path().to_path_buf();
        let day1 = log_dir.join("cupola.2026-04-01");
        fs::write(&day1, "history-1\nhistory-2\n").expect("seed");

        // Append a line to day1, then rotate to day2 with a fresh line.
        // The follow loop polls on a short interval and reads from
        // `day1` until rotation is detected, then switches to `day2`.
        let log_dir_clone = log_dir.clone();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            // Re-open with append so the existing tail observation is
            // not disturbed.
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(log_dir_clone.join("cupola.2026-04-01"))
                .expect("append day1");
            writeln!(f, "appended-1").expect("append-write");
            drop(f);

            std::thread::sleep(Duration::from_millis(20));
            std::fs::write(log_dir_clone.join("cupola.2026-04-02"), "rotated-1\n")
                .expect("write day2");
        });

        // Stop predicate: terminate after we've seen enough output. We
        // poll on the writer's progress by counting iterations; in
        // practice ~30 iterations at 5ms each gives the writer thread
        // time to do both appends.
        let counter = Arc::new(AtomicUsize::new(0));
        let counter_for_stop = Arc::clone(&counter);
        let mut buf: Vec<u8> = Vec::new();
        let result = follow_loop(
            &log_dir,
            20,
            Duration::from_millis(5),
            &mut buf,
            move || counter_for_stop.fetch_add(1, Ordering::SeqCst) > 80,
        );
        writer.join().expect("writer thread");
        result.expect("follow loop");

        let captured = String::from_utf8_lossy(&buf).into_owned();
        assert!(
            captured.contains("history-1"),
            "should print initial tail; got: {captured:?}",
        );
        assert!(
            captured.contains("appended-1"),
            "should stream appends; got: {captured:?}",
        );
        assert!(
            captured.contains("rotated-1"),
            "should reopen on rotation; got: {captured:?}",
        );
        // Order: history before appended, appended before rotated.
        let pos_history = captured.find("history-1").expect("history");
        let pos_append = captured.find("appended-1").expect("append");
        let pos_rotated = captured.find("rotated-1").expect("rotated");
        assert!(pos_history < pos_append && pos_append < pos_rotated);
    }
}
