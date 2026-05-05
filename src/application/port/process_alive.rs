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
    /// "Alive" here means the OS process exists, regardless of whether
    /// the caller has permission to signal it. Concretely, on Unix the
    /// production adapter follows `kill(pid, 0)` semantics: success and
    /// `EPERM` both report the process as alive; only `ESRCH` (and any
    /// other error) reports it as dead. The `EPERM` case is essentially
    /// unreachable in Cupola's single-user deployment, but reporting it
    /// as alive keeps `cupola status` honest about what the kernel sees.
    ///
    /// Callers that proceed to `kill` on a `true` result must treat the
    /// kill itself as best-effort — see `kill` below — because an
    /// `EPERM`-alive process will reject `SIGKILL` for the same reason
    /// the probe could not fully verify it.
    fn is_alive(&self, pid: u32) -> bool;

    /// Send `SIGKILL` to `pid`. Best-effort: a kill that fails (race,
    /// permission, etc.) does not abort startup recovery — the use case
    /// logs and proceeds to mark the row Failed regardless. Returning
    /// `Result` lets the production adapter surface the underlying
    /// errno without forcing a panic-on-failure contract here.
    fn kill(&self, pid: u32) -> Result<()>;
}
