//! Production [`ProcessAlivePort`] backed by `nix`.
//!
//! `is_alive` uses the standard `kill(pid, 0)` semantics documented in
//! `docs/commands/status.md` — the kernel returns success if the
//! process exists and we may signal it, `EPERM` if it exists but we may
//! not, and `ESRCH` if it does not. Both `Ok` and `EPERM` mean the
//! process is alive; only `ESRCH` (and any other failure) is reported
//! as dead.
//!
//! `kill` sends `SIGKILL`. Cupola's only current call site for the
//! kill path is startup recovery (`application::recover_orphans`),
//! which already specifies a best-effort kill — the use case logs and
//! proceeds on failure, so the adapter just surfaces the underlying
//! `nix` errno through `anyhow::Error` without any retry policy.
//!
//! Unix-only: the port itself is platform-agnostic, but the production
//! adapter lives behind `cfg(unix)` because `nix` is a unix-only crate
//! (mirrored in `Cargo.toml`'s target table).

#![cfg(unix)]

use anyhow::{Context, Result};
use nix::errno::Errno;
use nix::sys::signal::{Signal, kill};
use nix::unistd::Pid;

use crate::application::port::process_alive::ProcessAlivePort;

/// `nix`-backed liveness probe + SIGKILL surface.
///
/// Construct one of these and pass `&NixProcessAlive` to any call site
/// that needs the production behaviour; the type carries no state, so a
/// single shared instance is fine.
#[derive(Debug, Default, Clone, Copy)]
pub struct NixProcessAlive;

impl NixProcessAlive {
    pub fn new() -> Self {
        Self
    }
}

impl ProcessAlivePort for NixProcessAlive {
    fn is_alive(&self, pid: u32) -> bool {
        let nix_pid = match i32::try_from(pid) {
            Ok(p) => Pid::from_raw(p),
            // PIDs that overflow `i32` cannot have come from the kernel;
            // treat them as dead rather than panicking.
            Err(_) => return false,
        };
        match kill(nix_pid, None) {
            Ok(()) => true,
            // The process exists but we lack permission to signal it —
            // still alive from the caller's perspective.
            Err(Errno::EPERM) => true,
            Err(_) => false,
        }
    }

    fn kill(&self, pid: u32) -> Result<()> {
        let nix_pid = i32::try_from(pid)
            .map(Pid::from_raw)
            .with_context(|| format!("PID {pid} does not fit in i32"))?;
        kill(nix_pid, Signal::SIGKILL)
            .with_context(|| format!("failed to send SIGKILL to pid {pid}"))
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn is_alive_returns_true_for_self() {
        let probe = NixProcessAlive::new();
        assert!(probe.is_alive(std::process::id()));
    }

    #[test]
    fn is_alive_returns_false_for_a_just_reaped_child() {
        let mut child = std::process::Command::new("true")
            .spawn()
            .expect("spawn /bin/true");
        let pid = child.id();
        child.wait().expect("reap child");
        let probe = NixProcessAlive::new();
        // After `wait` the kernel removes the process entry; until the
        // PID is reused, `kill(pid, 0)` returns `ESRCH`.
        assert!(
            !probe.is_alive(pid),
            "expected reaped PID {pid} to be reported dead",
        );
    }
}
