//! Outbound port for OS-level liveness checks and best-effort kills.
//!
//! T5.8 introduces this port for startup recovery: when the daemon
//! starts, it walks every `state = Running` `ProcessRun` row from a
//! prior process and decides whether to send `SIGKILL` before flipping
//! the row terminal. Per `docs/architecture/polling-loop.md` "Startup
//! recovery": "if `pid` is live, SIGKILL once".
//!
//! The port is deliberately thin — `is_alive` answers the OS check and
//! `kill` performs the best-effort termination. The use case decides
//! when to call which; the production adapter (a later slice owns it)
//! will be `nix::sys::signal::kill`-backed, while the integration test
//! substitutes a fake.
//!
//! Future call sites (graceful shutdown's stragglers pass, the
//! Resolve-time stall reaper) are expected to reuse this same port; both
//! need exactly the "is the OS process still there?" + "send SIGKILL"
//! pair this trait already exposes.

use anyhow::Result;

/// Best-effort liveness probe + SIGKILL surface for orphan recovery.
///
/// Implementations must be safe to share across tasks (`Send + Sync`)
/// because the daemon hands the same handle to startup recovery and,
/// later, to the graceful-shutdown reaper.
pub trait ProcessAlivePort: Send + Sync {
    /// Return `true` if the OS reports a process with `pid` still alive.
    ///
    /// `false` covers both "process is gone" and "we have no permission
    /// to probe": from the recovery use case's perspective the response
    /// is identical — do not send `SIGKILL`, just mark the row Failed.
    fn is_alive(&self, pid: u32) -> bool;

    /// Send `SIGKILL` to `pid`. Best-effort: a kill that fails (race,
    /// permission, etc.) does not abort startup recovery — the use case
    /// logs and proceeds to mark the row Failed regardless. Returning
    /// `Result` lets the production adapter surface the underlying
    /// errno without forcing a panic-on-failure contract here.
    fn kill(&self, pid: u32) -> Result<()>;
}
