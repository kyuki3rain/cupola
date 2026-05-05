//! Production [`SignalSenderPort`] backed by `nix`.
//!
//! `cupola stop` is the only call site today: SIGTERM first, then
//! SIGKILL after the 30-second grace window per `docs/commands/stop.md`.
//! The two methods both wrap `nix::sys::signal::kill` with a single
//! `Signal` constant to keep the production behaviour mechanical and
//! easy to spot when reviewing the kill path.
//!
//! Unix-only: `nix` itself is unix-only (mirrored in `Cargo.toml`'s
//! target table), and stop is a unix-only command in the MVP per the
//! issue's "Out of Scope" line.

#![cfg(unix)]

use anyhow::{Context, Result};
use nix::sys::signal::{Signal, kill};
use nix::unistd::Pid;

use crate::application::port::signal_sender::SignalSenderPort;

/// `nix`-backed termination-signal sender. Stateless — a single shared
/// instance is fine for the whole process.
#[derive(Debug, Default, Clone, Copy)]
pub struct NixSignalSender;

impl NixSignalSender {
    pub fn new() -> Self {
        Self
    }
}

impl SignalSenderPort for NixSignalSender {
    fn send_sigterm(&self, pid: u32) -> Result<()> {
        send(pid, Signal::SIGTERM)
    }

    fn send_sigkill(&self, pid: u32) -> Result<()> {
        send(pid, Signal::SIGKILL)
    }
}

fn send(pid: u32, signal: Signal) -> Result<()> {
    let nix_pid = i32::try_from(pid)
        .map(Pid::from_raw)
        .with_context(|| format!("PID {pid} does not fit in i32"))?;
    kill(nix_pid, signal).with_context(|| format!("failed to send {signal:?} to pid {pid}"))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    /// SIGTERM to a real child terminates it. The signal-handling
    /// behaviour of `sleep` itself is what we lean on: it has no custom
    /// SIGTERM handler, so the default action (terminate) applies.
    #[test]
    fn send_sigterm_terminates_a_real_child() {
        let mut child = std::process::Command::new("sleep")
            .arg("60")
            .spawn()
            .expect("spawn sleep");
        let sender = NixSignalSender::new();
        sender.send_sigterm(child.id()).expect("send sigterm");
        // Reap the child so we don't leak it on assertion failure.
        let status = child.wait().expect("wait child");
        assert!(
            !status.success(),
            "child terminated by SIGTERM should not exit success",
        );
    }

    #[test]
    fn send_sigkill_terminates_a_real_child() {
        let mut child = std::process::Command::new("sleep")
            .arg("60")
            .spawn()
            .expect("spawn sleep");
        let sender = NixSignalSender::new();
        sender.send_sigkill(child.id()).expect("send sigkill");
        let status = child.wait().expect("wait child");
        assert!(
            !status.success(),
            "child terminated by SIGKILL should not exit success",
        );
    }
}
