//! Outbound port for sending termination signals to the running daemon.
//!
//! T7.9.g introduces this port for `cupola stop`: the use case sends
//! `SIGTERM` first, polls the daemon's liveness, and falls back to
//! `SIGKILL` after the documented 30-second grace window. Keeping the
//! signal-send seam behind a trait lets the use case unit tests assert
//! "exactly one SIGTERM was sent, then exactly one SIGKILL after the
//! timeout" without launching a real OS process.
//!
//! Liveness probing stays on [`super::process_alive::ProcessAlivePort`];
//! the two ports complement each other on the stop path. The integration
//! test wires the production [`crate::adapter::outbound::signal_sender::NixSignalSender`]
//! against a real child; unit tests substitute a counting fake.

use anyhow::Result;

/// Send termination signals to a running PID.
///
/// Implementations must be safe to share across tasks (`Send + Sync`)
/// because the use case may be reused from a tokio runtime that calls it
/// from multiple worker threads. Both methods are best-effort: a failure
/// to deliver a signal (race against process exit, permission, etc.) is
/// surfaced as `Err` so the caller can decide whether to retry, fall
/// back, or treat the process as already dead.
pub trait SignalSenderPort: Send + Sync {
    /// Send `SIGTERM` to `pid`. The graceful-shutdown path uses this as
    /// the first signal; the daemon's signal handler is expected to flip
    /// its shutdown channel and exit cleanly.
    fn send_sigterm(&self, pid: u32) -> Result<()>;

    /// Send `SIGKILL` to `pid`. Used as the timeout fallback after the
    /// grace window expires. SIGKILL is uncatchable, so a successful
    /// return here is followed by a short re-probe of liveness rather
    /// than another wait loop.
    fn send_sigkill(&self, pid: u32) -> Result<()>;
}
