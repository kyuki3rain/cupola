//! Shared daemon-running gate used by `cupola init` and `cupola reset`.
//!
//! Replaces the previous `pid_path.exists()` check that left stale PID
//! files blocking both commands indefinitely. Mirrors the stale-cleanup
//! contract `cupola stop` already enforces (parse the PID, probe
//! liveness, unlink on a dead or unparseable file) so the write-side
//! commands agree on what counts as a live daemon.
//!
//! Contract:
//!
//! - PID file missing → `Ok(None)`.
//! - PID file present, parseable as `<pid>\n…`, and `kill(pid, 0)`
//!   reports the PID alive → `Ok(Some(pid))`.
//! - PID file present but the first line cannot be parsed as a valid
//!   `u32` PID, OR the parsed PID is no longer alive → unlink the
//!   file, return `Ok(None)` so the next `init`/`reset` sees a clean
//!   `.cupola/` directory.
//!
//! Note that `cupola status` is intentionally not symmetric here:
//! being a read-only command, it cleans up dead-PID files but leaves
//! unparseable files on disk for the operator to inspect. The
//! write-side commands (`init`, `reset`, `stop`) treat unparseable
//! files as stale and clean them up because they are about to mutate
//! `.cupola/` anyway.
//!
//! IO errors during read or unlink surface as [`DaemonGateError`]; the
//! caller decides whether to abort or proceed (today both `init` and
//! `reset` abort with their own error variants).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use thiserror::Error;

use crate::application::port::process_alive::ProcessAlivePort;

#[derive(Debug, Error)]
pub enum DaemonGateError {
    #[error("failed to read PID file {}: {source}", path.display())]
    Read {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to unlink stale PID file {}: {source}", path.display())]
    Unlink {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
}

/// Probe `pid_path` and decide whether a daemon is actually alive.
///
/// `alive` is the OS liveness probe — the CLI wires the production
/// `NixProcessAlive`; tests substitute a fake. Sharing the port with
/// `cupola status` keeps both surfaces in agreement about what
/// "running" means.
pub fn is_daemon_running<A>(pid_path: &Path, alive: &A) -> Result<Option<u32>, DaemonGateError>
where
    A: ProcessAlivePort + ?Sized,
{
    let content = match fs::read_to_string(pid_path) {
        Ok(s) => s,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(source) => {
            return Err(DaemonGateError::Read {
                path: pid_path.to_path_buf(),
                source,
            });
        }
    };

    if let Some(pid) = parse_pid(&content)
        && alive.is_alive(pid)
    {
        return Ok(Some(pid));
    }

    // Either unparseable or parsed-but-dead. Either way `cupola status`
    // would unlink the file in this state, so do the same here. A
    // concurrent `cupola stop` racing with us collapses to `NotFound`,
    // which is observationally identical to a successful unlink.
    match fs::remove_file(pid_path) {
        Ok(()) => Ok(None),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(source) => Err(DaemonGateError::Unlink {
            path: pid_path.to_path_buf(),
            source,
        }),
    }
}

/// Parse the PID off the first line of the PID-file content. Mirrors
/// the validity bounds `cupola stop::parse_pid` enforces: PID 0 and any
/// value strictly greater than `i32::MAX` are rejected so the liveness
/// probe (`NixProcessAlive::is_alive` does an `i32::try_from` before
/// `kill(pid, 0)`) cannot signal an unintended target. `cupola status`
/// only rejects PID 0 — the upper bound is a write-side hardening that
/// has no functional cost on the read-side, hence the asymmetry.
fn parse_pid(content: &str) -> Option<u32> {
    let first = content.lines().next()?.trim();
    let pid = first.parse::<u32>().ok()?;
    if pid == 0 || pid > i32::MAX as u32 {
        return None;
    }
    Some(pid)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use anyhow::Result as AnyResult;
    use tempfile::TempDir;

    struct FakeAlive {
        alive_pids: Vec<u32>,
    }

    impl FakeAlive {
        fn new(alive_pids: Vec<u32>) -> Self {
            Self { alive_pids }
        }
    }

    impl ProcessAlivePort for FakeAlive {
        fn is_alive(&self, pid: u32) -> bool {
            self.alive_pids.contains(&pid)
        }

        fn kill(&self, _pid: u32) -> AnyResult<()> {
            // The gate must never invoke kill; if it does, this Ok keeps
            // the test from masking the surprise — the test would fail
            // on an unrelated assertion about kill-call-count, but we
            // do not own a recorder here because the simpler tests do
            // not need one.
            Ok(())
        }
    }

    #[test]
    fn returns_none_when_pid_file_missing() {
        let tmp = TempDir::new().expect("tempdir");
        let alive = FakeAlive::new(vec![]);
        let observed =
            is_daemon_running(&tmp.path().join("cupola.pid"), &alive).expect("is_daemon_running");
        assert_eq!(observed, None);
    }

    #[test]
    fn returns_pid_when_pid_file_names_live_process() {
        let tmp = TempDir::new().expect("tempdir");
        let path = tmp.path().join("cupola.pid");
        fs::write(&path, "12345\nforeground\n").expect("write pid file");
        let alive = FakeAlive::new(vec![12345]);

        let observed = is_daemon_running(&path, &alive).expect("is_daemon_running");

        assert_eq!(observed, Some(12345));
        assert!(path.exists(), "live PID file must NOT be removed");
    }

    #[test]
    fn cleans_up_stale_pid_when_dead() {
        let tmp = TempDir::new().expect("tempdir");
        let path = tmp.path().join("cupola.pid");
        fs::write(&path, "777\nforeground\n").expect("write pid file");
        let alive = FakeAlive::new(vec![]);

        let observed = is_daemon_running(&path, &alive).expect("is_daemon_running");

        assert_eq!(observed, None);
        assert!(!path.exists(), "stale PID file must be removed");
    }

    #[test]
    fn cleans_up_unparseable_pid_file() {
        let tmp = TempDir::new().expect("tempdir");
        let path = tmp.path().join("cupola.pid");
        fs::write(&path, "not-a-pid\nforeground\n").expect("write pid file");
        let alive = FakeAlive::new(vec![]);

        let observed = is_daemon_running(&path, &alive).expect("is_daemon_running");

        assert_eq!(observed, None);
        assert!(
            !path.exists(),
            "unparseable PID file is treated as stale and removed",
        );
    }

    #[test]
    fn cleans_up_pid_zero_as_stale() {
        let tmp = TempDir::new().expect("tempdir");
        let path = tmp.path().join("cupola.pid");
        fs::write(&path, "0\nforeground\n").expect("write pid file");
        let alive = FakeAlive::new(vec![0]);

        let observed = is_daemon_running(&path, &alive).expect("is_daemon_running");

        assert_eq!(observed, None, "PID 0 is rejected before the alive probe",);
        assert!(!path.exists());
    }
}
