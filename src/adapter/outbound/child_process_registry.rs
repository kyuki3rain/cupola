//! Shared registry of live agent-child PIDs.
//!
//! Issue #121 introduces this primitive so the runner adapter can
//! track every spawned `claude` child outside the per-handle scope.
//! The intended consumer is shutdown / panic-recovery code — not the
//! production reap path, which still flows through
//! `ClaudeCodeHandle::wait()` and `Drop`.
//!
//! The registry is `Arc<Mutex<HashSet<u32>>>` shaped: `Arc` so the
//! runner, every spawned handle, and a future shutdown hook can hold
//! independent references; `HashSet<u32>` so registration /
//! unregistration is O(1) and duplicate registers (a programming
//! error from a buggy adapter) collapse into one entry instead of
//! growing unbounded.
//!
//! Per `docs/architecture/agent-runner.md` ("Implementation safety
//! notes"): "maintain a child-process registry so unexpected process
//! teardown can still issue best-effort termination to live children".
//! The `shutdown_kill_all` method is the documented entry point; the
//! production wiring that actually calls it lands with the panic-hook
//! / SIGTERM handler slice in a follow-up.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

/// Tracks live agent-child PIDs across multiple in-flight
/// `ClaudeCodeHandle`s.
///
/// Cloning is shallow — the inner `Arc<Mutex<...>>` is shared, so a
/// `register` on one clone is visible to a `live_pids` on another.
/// This is the property the runner relies on when handing the
/// registry to a freshly-spawned handle.
#[derive(Debug, Clone, Default)]
pub struct ChildProcessRegistry {
    pids: Arc<Mutex<HashSet<u32>>>,
}

impl ChildProcessRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Add `pid` to the live set. Re-registering an existing PID is a
    /// no-op (not an error) so a Drop fallback that races with a
    /// successful `wait()` does not panic. A poisoned mutex is
    /// silently swallowed: the registry is a best-effort safety net,
    /// not authoritative state, so locking failures must not stop the
    /// runner from spawning further children.
    pub fn register(&self, pid: u32) {
        if let Ok(mut g) = self.pids.lock() {
            g.insert(pid);
        } else {
            tracing::warn!(
                pid,
                "ChildProcessRegistry mutex poisoned during register; skipping",
            );
        }
    }

    /// Remove `pid` from the live set. Idempotent: removing an
    /// already-removed PID is silently ignored so the `wait()` reap
    /// path and the `Drop` fallback can both call this without
    /// coordination.
    pub fn unregister(&self, pid: u32) {
        if let Ok(mut g) = self.pids.lock() {
            g.remove(&pid);
        } else {
            tracing::warn!(
                pid,
                "ChildProcessRegistry mutex poisoned during unregister; skipping",
            );
        }
    }

    /// Snapshot of the live set. Returns an empty Vec if the lock is
    /// poisoned — callers (shutdown sweep) prefer a degraded "no PIDs
    /// observed" outcome over panicking under contention.
    pub fn live_pids(&self) -> Vec<u32> {
        match self.pids.lock() {
            Ok(g) => g.iter().copied().collect(),
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    "ChildProcessRegistry mutex poisoned during live_pids; returning empty set",
                );
                Vec::new()
            }
        }
    }

    /// Best-effort SIGKILL every still-live PID. Intended for the
    /// shutdown hook that fires on panic / SIGTERM after the polling
    /// loop has stopped admitting new spawns. Errors are swallowed —
    /// at this point there is no upstream caller and the most common
    /// cause (the child has already exited on its own) is the outcome
    /// we wanted.
    ///
    /// Non-Unix backends are a no-op for now: the caller is expected
    /// to fall back to `Child::start_kill()` on each handle's `Drop`,
    /// which is platform-portable.
    #[cfg(unix)]
    pub fn shutdown_kill_all(&self) {
        use nix::sys::signal::{Signal, kill};
        use nix::unistd::Pid;

        for pid_u32 in self.live_pids() {
            let Ok(pid_i32) = i32::try_from(pid_u32) else {
                tracing::warn!(
                    pid = pid_u32,
                    "registered PID does not fit in i32; skipping shutdown kill",
                );
                continue;
            };
            // SIGKILL because the shutdown hook is the last-line
            // defence — SIGTERM here would race the daemon's own exit
            // and risk leaving zombies if the agent ignores the signal.
            if let Err(err) = kill(Pid::from_raw(pid_i32), Signal::SIGKILL) {
                tracing::warn!(
                    pid = pid_u32,
                    error = %err,
                    "best-effort SIGKILL of agent child failed during shutdown",
                );
            }
        }
    }

    #[cfg(not(unix))]
    pub fn shutdown_kill_all(&self) {
        // Non-Unix path is a no-op; per-handle Drop already calls
        // `Child::start_kill()` which translates to TerminateProcess
        // on Windows. The registry is a Unix-shaped concept and the
        // architecture doc explicitly scopes Cupola to Unix-first.
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn register_and_unregister_round_trip() {
        let reg = ChildProcessRegistry::new();
        reg.register(42);
        reg.register(43);
        let mut live = reg.live_pids();
        live.sort_unstable();
        assert_eq!(live, vec![42, 43]);

        reg.unregister(42);
        let live = reg.live_pids();
        assert_eq!(live, vec![43]);
    }

    #[test]
    fn duplicate_register_collapses_to_one_entry() {
        let reg = ChildProcessRegistry::new();
        reg.register(99);
        reg.register(99);
        assert_eq!(reg.live_pids(), vec![99]);
    }

    #[test]
    fn unregister_unknown_pid_is_noop() {
        let reg = ChildProcessRegistry::new();
        reg.unregister(404);
        assert!(reg.live_pids().is_empty());
    }

    #[test]
    fn clones_share_the_same_underlying_set() {
        let a = ChildProcessRegistry::new();
        let b = a.clone();
        a.register(7);
        assert_eq!(b.live_pids(), vec![7]);
        b.unregister(7);
        assert!(a.live_pids().is_empty());
    }
}
