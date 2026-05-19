//! Minimal child-process supervision for E2E scenarios.
//!
//! Today this is only used by scenarios that spawn `cupola start`
//! (the daemon) — `init` / `doctor` / `status` are one-shot
//! invocations covered by `TestEnv::run_cupola`. The intent of this
//! module is to centralise the "hard wall-clock deadline plus SIGKILL
//! escalation" contract from `docs/testing/e2e-strategy.md §5.8` so
//! daemon-mode scenarios in later PRs (S12, S13, S14) do not each
//! reinvent the same dance.
//!
//! Anything more involved (stdout draining into an in-memory buffer,
//! per-child tracing-subscriber capture) lands when the first daemon
//! scenario actually needs it.

use std::process::{Child, ExitStatus};
use std::time::{Duration, Instant};

use anyhow::{Context, anyhow};

use super::E2eResult;

/// A child process owned by the test. `Drop` guarantees the process
/// is reaped (`kill` + `wait`) so a scenario panic does not leak
/// daemons across tests.
pub struct ManagedChild {
    label: String,
    inner: Option<Child>,
}

impl ManagedChild {
    pub fn new(label: impl Into<String>, child: Child) -> Self {
        Self {
            label: label.into(),
            inner: Some(child),
        }
    }

    pub fn id(&self) -> Option<u32> {
        self.inner.as_ref().map(Child::id)
    }

    /// Wait up to `deadline` for the child to exit on its own. A
    /// timeout returns `Ok(None)` so the caller can decide whether to
    /// escalate (SIGTERM, then SIGKILL).
    pub fn wait_with_deadline(&mut self, deadline: Duration) -> E2eResult<Option<ExitStatus>> {
        let Some(child) = self.inner.as_mut() else {
            return Err(anyhow!("ManagedChild `{}` was already taken", self.label).into());
        };
        let start = Instant::now();
        loop {
            match child.try_wait().context("try_wait failed")? {
                Some(status) => {
                    self.inner = None;
                    return Ok(Some(status));
                }
                None if start.elapsed() >= deadline => return Ok(None),
                None => std::thread::sleep(Duration::from_millis(100)),
            }
        }
    }

    /// Send SIGTERM (Unix). On other platforms this falls back to
    /// `Child::kill` (SIGKILL-equivalent) — Cupola only runs on Unix
    /// today so this is a best-effort cross-platform shim, not a
    /// supported configuration.
    pub fn terminate(&mut self) -> E2eResult<()> {
        let Some(child) = self.inner.as_mut() else {
            return Ok(());
        };
        #[cfg(unix)]
        {
            let pid = child.id() as i32;
            // SAFETY: `kill(2)` is async-signal-safe; we pass a valid
            // pid we just read from the live `Child`.
            let _ = unsafe { libc_kill(pid, SIGTERM) };
        }
        #[cfg(not(unix))]
        {
            let _ = child.kill();
        }
        Ok(())
    }

    /// Force the child down. Idempotent — calling twice is fine.
    pub fn force_kill(&mut self) -> E2eResult<Option<ExitStatus>> {
        let Some(child) = self.inner.as_mut() else {
            return Ok(None);
        };
        let _ = child.kill();
        let status = child.wait().context("wait after kill failed")?;
        self.inner = None;
        Ok(Some(status))
    }
}

impl Drop for ManagedChild {
    fn drop(&mut self) {
        if self.inner.is_some() {
            eprintln!(
                "WARN: ManagedChild `{}` dropped without explicit reap; killing",
                self.label,
            );
            let _ = self.force_kill();
        }
    }
}

#[cfg(unix)]
const SIGTERM: i32 = 15;

#[cfg(unix)]
unsafe fn libc_kill(pid: i32, sig: i32) -> i32 {
    // Bridge to `nix` would be cleaner, but the production crate only
    // pulls `nix` in under `cfg(unix)` and we want this harness to
    // compile cleanly without dragging the dependency into test
    // builds. `libc` is already a transitive dep via tempfile/tokio.
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe { kill(pid, sig) }
}
