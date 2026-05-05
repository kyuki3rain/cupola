//! `cupola stop` — terminate the running daemon via the PID file.
//!
//! Authoritative for: R-CMD.3.
//!
//! See `docs/commands/stop.md` for the full procedure. Summary of the
//! branches this use case implements:
//!
//! 1. PID file absent → [`StopOutcome::NotRunning`].
//! 2. PID file does not match the documented `pid\nmode\n` shape (PID
//!    line missing/unparseable, or mode line missing/not one of
//!    `foreground`|`daemon`) → unlink the file and surface
//!    [`StopError::InvalidPidFile`] so the caller can render the
//!    documented exit-1 path. The same validity bounds as
//!    `application::status::parse_pid_file` apply, so a corrupted file
//!    cannot trick `stop` into signalling an unrelated process that
//!    `status` would already report as `not running`.
//! 3. PID parseable + dead → [`StopOutcome::StalePidCleaned`].
//! 4. PID alive → SIGTERM, poll every 500ms up to `sigterm_timeout`
//!    (the binary fixes this at 30s per spec; tests can pass a shorter
//!    duration through the `run` API). On exit, unlink the PID file and
//!    return [`StopOutcome::Stopped`].
//! 5. Still alive after the timeout → SIGKILL, brief re-probe, unlink
//!    the file, return [`StopOutcome::ForceKilled`].
//!
//! Every unlink in branches 3-5 is gated on the file *still* parsing to
//! the PID we observed: between the daemon exiting and our `remove_file`
//! call, a fresh `cupola start` could have raced in (the old PID is dead,
//! so its O_CREAT|O_EXCL contention falls through the stale-cleanup
//! branch in `start::write_pid_file_atomic`) and we must not delete the
//! new daemon's freshly-written PID file.
//!
//! The use case takes the timeout as a parameter rather than hard-coding
//! 30 seconds so the SIGKILL-fallback test in
//! `tests/stop_command.rs` can exercise the same loop body in under a
//! second. The CLI passes [`DEFAULT_SIGTERM_TIMEOUT`] verbatim — the
//! spec is explicit that the timeout is not user-configurable in the
//! MVP.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use thiserror::Error;

use crate::application::init::{CUPOLA_DIR, PID_FILE};
use crate::application::port::process_alive::ProcessAlivePort;
use crate::application::port::signal_sender::SignalSenderPort;

/// Wall-clock window between SIGTERM and the SIGKILL fallback per
/// `docs/commands/stop.md`. The CLI passes this verbatim; the use case
/// itself takes the timeout as a parameter so unit tests can shrink it
/// without touching the production behaviour.
pub const DEFAULT_SIGTERM_TIMEOUT: Duration = Duration::from_secs(30);

/// Cadence at which the use case re-probes liveness while waiting for
/// SIGTERM to take effect. 500ms matches the spec verbatim.
const POLL_INTERVAL: Duration = Duration::from_millis(500);

/// Brief wait between sending SIGKILL and re-checking liveness, so the
/// "still alive after SIGKILL" branch gets a fair chance to observe the
/// process actually gone before declaring failure. 100ms is long enough
/// for the kernel to reap on any reasonable host without measurably
/// padding the user-visible exit time.
const POST_KILL_RECHECK: Duration = Duration::from_millis(100);

/// Render-side categorisation of a successful stop run. The CLI maps
/// each variant to one of the four lines in `docs/commands/stop.md`'s
/// Output table; the use case itself is render-agnostic.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopOutcome {
    /// PID file was absent. Documented as `cupola is not running`.
    NotRunning,
    /// PID file pointed at a dead PID; the file was unlinked.
    StalePidCleaned,
    /// SIGTERM took effect within the grace window. The PID file has
    /// been unlinked.
    Stopped { pid: u32 },
    /// The process did not respond to SIGTERM within the grace window
    /// and was killed via SIGKILL. The PID file has been unlinked.
    ForceKilled { pid: u32 },
}

/// Failure modes surfaced by [`run`]. The CLI maps every variant to
/// exit code 1 — only the `StopOutcome` variants above are exit 0.
#[derive(Debug, Error)]
pub enum StopError {
    /// PID file did not match the documented `pid\nmode\n` shape. Per
    /// step 3 of `docs/commands/stop.md`, the use case attempts to
    /// unlink the file before returning the error so the operator's
    /// next `cupola stop` does not have to walk this branch again. The
    /// unlink is skipped if a concurrent `cupola start` has since
    /// written a valid PID file (verified via re-read), so the operator
    /// never sees the new daemon's PID file deleted underneath them.
    #[error("PID file {} is malformed", path.display())]
    InvalidPidFile { path: PathBuf },
    /// Reading or unlinking the PID file failed for an I/O reason
    /// other than NotFound. NotFound on read collapses to
    /// [`StopOutcome::NotRunning`] in the happy path; any other I/O
    /// error surfaces here so the operator knows the filesystem is
    /// the problem, not the daemon.
    #[error("failed to access PID file {}: {source}", path.display())]
    PidFile {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    /// The signal sender returned an error other than the harmless
    /// "process is already gone" race. Wraps `anyhow::Error` so the
    /// `nix` errno detail rides along into the operator-visible
    /// message.
    #[error("failed to send signal to pid {pid}: {source}")]
    Signal {
        pid: u32,
        #[source]
        source: anyhow::Error,
    },
    /// Sent SIGKILL, but the OS still reports the process as alive on
    /// the post-kill re-probe. Indicates a kernel-level wedge (zombie,
    /// permission, etc.) that `cupola stop` cannot resolve on its own.
    #[error("pid {pid} is still alive after SIGKILL — manual intervention required")]
    StillAliveAfterKill { pid: u32 },
}

/// Execute the documented stop procedure against `repo_root`'s
/// `.cupola/cupola.pid`.
///
/// Caller contract:
/// - `repo_root` is the directory that owns `.git` (the CLI walks up
///   from cwd, just like `init` and `status`).
/// - `alive` is the production [`ProcessAlivePort`] in the binary, and a
///   fake in unit tests; reused so the liveness probe matches what
///   `cupola status` reports.
/// - `signal` is the production [`SignalSenderPort`] in the binary, and
///   a counting fake in unit tests.
/// - `sigterm_timeout` is the wall-clock budget between SIGTERM and the
///   SIGKILL fallback. The CLI hard-codes [`DEFAULT_SIGTERM_TIMEOUT`].
///
/// This function must be called from inside a tokio runtime — the poll
/// loop awaits via `tokio::time::sleep`.
pub async fn run<A, S>(
    repo_root: &Path,
    alive: &A,
    signal: &S,
    sigterm_timeout: Duration,
) -> Result<StopOutcome, StopError>
where
    A: ProcessAlivePort + ?Sized,
    S: SignalSenderPort + ?Sized,
{
    let pid_path = repo_root.join(CUPOLA_DIR).join(PID_FILE);

    let content = match fs::read_to_string(&pid_path) {
        Ok(s) => s,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(StopOutcome::NotRunning),
        Err(source) => {
            return Err(StopError::PidFile {
                path: pid_path,
                source,
            });
        }
    };

    let Some(pid) = parse_pid(&content) else {
        // Step 3 in `docs/commands/stop.md`: an unparseable PID file is
        // not "stale" — it's broken. Unlink it so a follow-up `stop`
        // does not keep tripping on the same garbage, then surface the
        // error so the operator gets the documented exit-1 path. Pass
        // `None` so the unlink is skipped if a concurrent
        // `cupola start` has since written a valid PID file.
        unlink_pid_file_if_matches(&pid_path, None)?;
        return Err(StopError::InvalidPidFile { path: pid_path });
    };

    if !alive.is_alive(pid) {
        unlink_pid_file_if_matches(&pid_path, Some(pid))?;
        return Ok(StopOutcome::StalePidCleaned);
    }

    // PID is alive. Send SIGTERM and poll the liveness probe.
    if let Err(source) = signal.send_sigterm(pid) {
        // The race where the process exited between our `is_alive`
        // probe and the SIGTERM send shows up as `nix` reporting ESRCH;
        // we still need to surface the failure rather than silently
        // claim Stopped, because we cannot prove which case we're in
        // without a re-probe. Re-probe here so the common race resolves
        // cleanly.
        if !alive.is_alive(pid) {
            unlink_pid_file_if_matches(&pid_path, Some(pid))?;
            return Ok(StopOutcome::Stopped { pid });
        }
        return Err(StopError::Signal { pid, source });
    }

    // Sleep for the smaller of POLL_INTERVAL and time-until-deadline so
    // a `sigterm_timeout` shorter than POLL_INTERVAL is honoured rather
    // than overrun by up to a full poll. Production passes 30s and the
    // clamp is a no-op there; the SIGKILL-fallback test in
    // `tests/stop_command.rs` passes 750ms and the unit test passes
    // 50ms — both rely on this clamp to bound their wall-clock cost.
    let deadline = Instant::now() + sigterm_timeout;
    loop {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline.saturating_duration_since(now);
        tokio::time::sleep(remaining.min(POLL_INTERVAL)).await;
        if !alive.is_alive(pid) {
            unlink_pid_file_if_matches(&pid_path, Some(pid))?;
            return Ok(StopOutcome::Stopped { pid });
        }
    }

    // Timed out. SIGKILL fallback per step 7 of `docs/commands/stop.md`.
    if let Err(source) = signal.send_sigkill(pid) {
        if !alive.is_alive(pid) {
            // The process exited just after the SIGTERM grace window
            // and before our SIGKILL — the user-visible outcome is
            // graceful, even if the timing was tight.
            unlink_pid_file_if_matches(&pid_path, Some(pid))?;
            return Ok(StopOutcome::Stopped { pid });
        }
        return Err(StopError::Signal { pid, source });
    }

    // SIGKILL is uncatchable, so the kernel should reap the process
    // promptly. The brief re-check guards against the rare wedge where
    // it does not (zombie, permission, init-style ignores).
    tokio::time::sleep(POST_KILL_RECHECK).await;
    if alive.is_alive(pid) {
        return Err(StopError::StillAliveAfterKill { pid });
    }

    unlink_pid_file_if_matches(&pid_path, Some(pid))?;
    Ok(StopOutcome::ForceKilled { pid })
}

/// Parse the documented `pid\nmode\n` PID-file shape. Returns `None`
/// for any file `application::status::parse_pid_file` would also reject
/// — the two commands must agree on what counts as a valid PID file so
/// a corrupted-but-PID-shaped first line (e.g. `123\nbogus\n`) cannot
/// make `stop` signal a process `status` already calls `not running`.
///
/// The validity bounds match `status::parse_pid_file`: PID 0 and any
/// value past `i32::MAX` are rejected so the kill path cannot target an
/// unintended PID, and the mode line must be exactly one of the two
/// strings `start::write_pid_file_atomic` writes.
fn parse_pid(content: &str) -> Option<u32> {
    let mut lines = content.lines();
    let pid: u32 = lines.next()?.trim().parse().ok()?;
    if pid == 0 || pid > i32::MAX as u32 {
        return None;
    }
    match lines.next()?.trim() {
        "foreground" | "daemon" => Some(pid),
        _ => None,
    }
}

/// Unlink the PID file only if `parse_pid` of its current contents
/// matches `expected`. Protects against the race where a fresh
/// `cupola start` slots in between our observation (liveness probe,
/// signal send, or unparseable read) and our unlink call: the old PID
/// is dead, so `start::write_pid_file_atomic` takes the stale-cleanup
/// branch, removes the file, and re-creates it with the new daemon's
/// PID. An unconditional `remove_file` here would then delete the new
/// daemon's freshly-written PID file and orphan it from `cupola status`
/// and the next `cupola stop`.
///
/// `expected = Some(pid)`: post-stop cleanup. Unlink only if the file
/// still parses to `pid`. If a new daemon's PID is now in the file, we
/// leave it for that daemon to manage.
///
/// `expected = None`: unparseable-file cleanup. Unlink only if the
/// file is *still* unparseable. If a concurrent `cupola start` raced
/// in and wrote a valid `pid + mode`, leave it alone.
///
/// NotFound on read or remove is benign — a concurrent `cupola status`
/// or `cupola stop` running its own cleanup may have beaten us to the
/// punch, and the post-condition (file is gone) is identical.
fn unlink_pid_file_if_matches(path: &Path, expected: Option<u32>) -> Result<(), StopError> {
    match fs::read_to_string(path) {
        Ok(content) if parse_pid(&content) == expected => match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(source) => Err(StopError::PidFile {
                path: path.to_path_buf(),
                source,
            }),
        },
        Ok(_) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(StopError::PidFile {
            path: path.to_path_buf(),
            source,
        }),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU32, Ordering};
    use tempfile::TempDir;

    /// Configurable fake [`ProcessAlivePort`]. The "alive" answer is
    /// driven by a closure so tests can model "alive forever",
    /// "alive once then dead", etc.
    struct FakeAlive<F>
    where
        F: Fn(u32, usize) -> bool + Send + Sync,
    {
        responder: F,
        call_count: AtomicU32,
    }

    impl<F> FakeAlive<F>
    where
        F: Fn(u32, usize) -> bool + Send + Sync,
    {
        fn new(responder: F) -> Self {
            Self {
                responder,
                call_count: AtomicU32::new(0),
            }
        }
    }

    impl<F> ProcessAlivePort for FakeAlive<F>
    where
        F: Fn(u32, usize) -> bool + Send + Sync,
    {
        fn is_alive(&self, pid: u32) -> bool {
            let n = self.call_count.fetch_add(1, Ordering::SeqCst) as usize;
            (self.responder)(pid, n)
        }

        fn kill(&self, _pid: u32) -> anyhow::Result<()> {
            // Stop never reaches `ProcessAlivePort::kill`; that path
            // belongs to startup recovery. If a future change wires it
            // here, this `unreachable!()` will surface immediately so we
            // can make a deliberate decision rather than silently
            // double-counting kills with `SignalSenderPort::send_sigkill`.
            unreachable!("stop must not call ProcessAlivePort::kill")
        }
    }

    /// Counting fake [`SignalSenderPort`]. Records every call so tests
    /// can assert exact send counts.
    #[derive(Default)]
    struct CountingSignal {
        sigterm: AtomicU32,
        sigkill: AtomicU32,
        sigterm_err: Mutex<Option<String>>,
    }

    impl CountingSignal {
        fn new() -> Self {
            Self::default()
        }

        fn with_sigterm_error(self, msg: &str) -> Self {
            #[allow(clippy::unwrap_used)]
            self.sigterm_err.lock().unwrap().replace(msg.to_string());
            self
        }

        fn sigterm_count(&self) -> u32 {
            self.sigterm.load(Ordering::SeqCst)
        }

        fn sigkill_count(&self) -> u32 {
            self.sigkill.load(Ordering::SeqCst)
        }
    }

    impl SignalSenderPort for CountingSignal {
        fn send_sigterm(&self, _pid: u32) -> anyhow::Result<()> {
            self.sigterm.fetch_add(1, Ordering::SeqCst);
            #[allow(clippy::unwrap_used)]
            if let Some(msg) = self.sigterm_err.lock().unwrap().as_ref() {
                anyhow::bail!(msg.clone());
            }
            Ok(())
        }

        fn send_sigkill(&self, _pid: u32) -> anyhow::Result<()> {
            self.sigkill.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    fn write_pid_file(dir: &Path, body: &str) -> PathBuf {
        let cupola_dir = dir.join(CUPOLA_DIR);
        fs::create_dir_all(&cupola_dir).expect("mkdir .cupola");
        let path = cupola_dir.join(PID_FILE);
        fs::write(&path, body).expect("write pid file");
        path
    }

    #[tokio::test]
    async fn returns_not_running_when_pid_file_missing() {
        let tmp = TempDir::new().expect("tempdir");
        // Don't create .cupola/cupola.pid; the use case must collapse
        // NotFound to NotRunning.
        let alive = FakeAlive::new(|_, _| true);
        let signal = CountingSignal::new();

        let outcome = run(tmp.path(), &alive, &signal, Duration::from_secs(30))
            .await
            .expect("not running is success");

        assert_eq!(outcome, StopOutcome::NotRunning);
        assert_eq!(signal.sigterm_count(), 0, "no signal must be sent");
        assert_eq!(signal.sigkill_count(), 0);
    }

    #[tokio::test]
    async fn returns_stale_when_pid_is_dead() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "1234\ndaemon\n");
        let alive = FakeAlive::new(|_, _| false);
        let signal = CountingSignal::new();

        let outcome = run(tmp.path(), &alive, &signal, Duration::from_secs(30))
            .await
            .expect("stale path is success");

        assert_eq!(outcome, StopOutcome::StalePidCleaned);
        assert!(!path.exists(), "stale PID file must be unlinked");
        assert_eq!(signal.sigterm_count(), 0);
        assert_eq!(signal.sigkill_count(), 0);
    }

    #[tokio::test]
    async fn rejects_unparseable_pid_file_and_unlinks() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "not-a-pid\n");
        let alive = FakeAlive::new(|_, _| panic!("must not probe a malformed file"));
        let signal = CountingSignal::new();

        let result = run(tmp.path(), &alive, &signal, Duration::from_secs(30)).await;

        assert!(matches!(result, Err(StopError::InvalidPidFile { .. })));
        assert!(
            !path.exists(),
            "malformed PID file must be unlinked even on the error branch",
        );
    }

    #[tokio::test]
    async fn rejects_pid_zero_as_invalid() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "0\ndaemon\n");
        let alive = FakeAlive::new(|_, _| panic!("must not probe pid 0"));
        let signal = CountingSignal::new();

        let result = run(tmp.path(), &alive, &signal, Duration::from_secs(30)).await;

        assert!(matches!(result, Err(StopError::InvalidPidFile { .. })));
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn graceful_path_sends_sigterm_and_unlinks() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "5678\ndaemon\n");
        // Alive on the pre-SIGTERM probe (call 0) and dead on the
        // first poll-loop probe (call 1) — exactly the "process exits
        // promptly after SIGTERM" sequence.
        let alive = FakeAlive::new(|_, n| n == 0);
        let signal = CountingSignal::new();

        let outcome = run(tmp.path(), &alive, &signal, Duration::from_secs(30))
            .await
            .expect("graceful path is success");

        assert!(matches!(outcome, StopOutcome::Stopped { pid: 5678 }));
        assert!(!path.exists(), "PID file must be unlinked on graceful stop");
        assert_eq!(signal.sigterm_count(), 1);
        assert_eq!(signal.sigkill_count(), 0);
    }

    #[tokio::test]
    async fn force_kill_path_runs_when_sigterm_does_not_take_effect() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "9999\ndaemon\n");
        // Alive forever during SIGTERM polling, dead after SIGKILL.
        // The use case calls `is_alive` once per pre-loop check (n=0),
        // some number of times during the poll loop, and once on the
        // post-kill recheck. Treating "alive until SIGKILL is sent"
        // means responding with `signal.sigkill_count() == 0`.
        let signal = std::sync::Arc::new(CountingSignal::new());
        let signal_ref = std::sync::Arc::clone(&signal);
        let alive = FakeAlive::new(move |_, _| signal_ref.sigkill_count() == 0);

        // Tight timeout so the test stays under a second. The poll
        // loop fires once at 500ms (since we sleep before checking),
        // sees alive, then sees the deadline expired and proceeds to
        // SIGKILL — exercising the same branch the production 30s
        // timeout reaches.
        let outcome = run(
            tmp.path(),
            &alive,
            signal.as_ref(),
            Duration::from_millis(50),
        )
        .await
        .expect("force-kill path is success");

        assert!(matches!(outcome, StopOutcome::ForceKilled { pid: 9999 }));
        assert!(!path.exists());
        assert_eq!(signal.sigterm_count(), 1);
        assert_eq!(signal.sigkill_count(), 1);
    }

    #[tokio::test]
    async fn surfaces_signal_error_when_process_still_alive() {
        let tmp = TempDir::new().expect("tempdir");
        let _path = write_pid_file(tmp.path(), "4242\ndaemon\n");
        // Always alive, so the SIGTERM-error branch cannot be excused
        // as a benign race.
        let alive = FakeAlive::new(|_, _| true);
        let signal = CountingSignal::new().with_sigterm_error("permission denied");

        let result = run(tmp.path(), &alive, &signal, Duration::from_millis(50)).await;

        assert!(
            matches!(result, Err(StopError::Signal { pid: 4242, .. })),
            "expected Signal error; got {result:?}",
        );
    }

    #[tokio::test]
    async fn sigterm_error_against_already_gone_process_is_graceful() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "1010\ndaemon\n");
        // Alive on the pre-SIGTERM probe (call 0) so we attempt the
        // signal, dead on the post-error re-probe (call 1) — the
        // race documented in the use case body.
        let alive = FakeAlive::new(|_, n| n == 0);
        let signal = CountingSignal::new().with_sigterm_error("ESRCH");

        let outcome = run(tmp.path(), &alive, &signal, Duration::from_secs(1))
            .await
            .expect("race-with-exit path is success");

        assert!(matches!(outcome, StopOutcome::Stopped { pid: 1010 }));
        assert!(!path.exists());
    }

    /// PID file with a valid PID line but a missing mode line is
    /// rejected by `cupola status` (which returns "not running" rather
    /// than risk acting on a half-written file). `cupola stop` must
    /// agree — otherwise a partially written PID file would still get
    /// SIGTERM'd, possibly hitting an unrelated process.
    #[tokio::test]
    async fn rejects_pid_file_with_missing_mode_line() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "1234\n");
        let alive = FakeAlive::new(|_, _| panic!("must not probe a malformed file"));
        let signal = CountingSignal::new();

        let result = run(tmp.path(), &alive, &signal, Duration::from_secs(30)).await;

        assert!(matches!(result, Err(StopError::InvalidPidFile { .. })));
        assert!(!path.exists());
        assert_eq!(signal.sigterm_count(), 0);
    }

    /// Same protection as the missing-mode case, but for a mode line
    /// that exists yet is not one of the documented `foreground`/
    /// `daemon` strings. The Copilot review on PR #109 flagged exactly
    /// this scenario: a corrupted `123\nbogus\n` file used to fall
    /// through to SIGTERM, which could terminate an unrelated process
    /// that happens to hold PID 123.
    #[tokio::test]
    async fn rejects_pid_file_with_unknown_mode() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "1234\nbogus\n");
        let alive = FakeAlive::new(|_, _| panic!("must not probe a file with bogus mode"));
        let signal = CountingSignal::new();

        let result = run(tmp.path(), &alive, &signal, Duration::from_secs(30)).await;

        assert!(matches!(result, Err(StopError::InvalidPidFile { .. })));
        assert!(!path.exists());
        assert_eq!(signal.sigterm_count(), 0);
    }

    /// Stale-branch race: between observing `alive=false` and unlinking
    /// the PID file, a concurrent `cupola start` replaces the file with
    /// the new daemon's PID. The unlink must be skipped — deleting the
    /// new daemon's PID file would orphan it from `cupola status` and
    /// the next `cupola stop`.
    #[tokio::test]
    async fn stale_branch_skips_unlink_when_pid_file_was_replaced() {
        let tmp = TempDir::new().expect("tempdir");
        let path = write_pid_file(tmp.path(), "1234\ndaemon\n");
        let path_for_alive = path.clone();
        // On the first (and only) liveness probe, simulate the race by
        // overwriting the PID file with the new daemon's content before
        // returning `false`. The use case must then read the file again
        // before unlinking, see PID 9999, and leave the file alone.
        let alive = FakeAlive::new(move |_, _| {
            fs::write(&path_for_alive, "9999\ndaemon\n").expect("simulate concurrent start");
            false
        });
        let signal = CountingSignal::new();

        let outcome = run(tmp.path(), &alive, &signal, Duration::from_secs(30))
            .await
            .expect("stale path is success");

        assert_eq!(outcome, StopOutcome::StalePidCleaned);
        assert!(
            path.exists(),
            "PID file replaced by a concurrent writer must be left intact",
        );
        let after = fs::read_to_string(&path).expect("read pid file");
        assert_eq!(
            after, "9999\ndaemon\n",
            "new daemon's PID file must be preserved"
        );
    }

    /// Timeout precision: a `sigterm_timeout` shorter than POLL_INTERVAL
    /// (500ms) must not overrun by a full poll. With 50ms requested and
    /// an always-alive process, the loop should reach the SIGKILL
    /// fallback in roughly 50-150ms, not 500ms.
    #[tokio::test]
    async fn honours_sub_poll_interval_timeout() {
        let tmp = TempDir::new().expect("tempdir");
        let _path = write_pid_file(tmp.path(), "9999\ndaemon\n");
        let signal = std::sync::Arc::new(CountingSignal::new());
        let signal_ref = std::sync::Arc::clone(&signal);
        let alive = FakeAlive::new(move |_, _| signal_ref.sigkill_count() == 0);

        let start = Instant::now();
        let outcome = run(
            tmp.path(),
            &alive,
            signal.as_ref(),
            Duration::from_millis(50),
        )
        .await
        .expect("force-kill path is success");
        let elapsed = start.elapsed();

        assert!(matches!(outcome, StopOutcome::ForceKilled { pid: 9999 }));
        // Loose upper bound — 300ms is comfortably below the 500ms
        // overrun the unclamped sleep would have caused, while leaving
        // headroom for slow CI hosts. The lower bound (the requested
        // 50ms) is enforced implicitly by the deadline check.
        assert!(
            elapsed < Duration::from_millis(300),
            "stop must not sleep past the requested timeout; took {elapsed:?}",
        );
    }
}
