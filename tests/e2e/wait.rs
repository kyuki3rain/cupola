//! Polling helpers for E2E scenarios.
//!
//! Scenarios that wait for the daemon to walk a state machine (e.g.
//! S03 `Idle → InitializeRunning`, S05 `… → DesignReviewWaiting`) need
//! a deadline-bounded poll loop. Per `docs/testing/e2e-strategy.md §5.9`
//! the loop sleeps at least 5 s between attempts and backs off to 15 s
//! after the first one so we do not hammer GitHub or the daemon under
//! a real cycle.

use std::time::{Duration, Instant};

use super::{E2eError, E2eResult};

const FIRST_SLEEP: Duration = Duration::from_secs(5);
const STEADY_SLEEP: Duration = Duration::from_secs(15);

/// Poll `check` until it returns `Ok(Some(value))` or `deadline`
/// elapses. The first wait is 5 s; subsequent waits are 15 s.
/// Returns `E2eError::Fail` (with the supplied label) on timeout so a
/// scenario can map it to its own failure context.
pub fn poll_until<F, T>(label: &str, deadline: Duration, mut check: F) -> E2eResult<T>
where
    F: FnMut() -> E2eResult<Option<T>>,
{
    let start = Instant::now();
    let mut first = true;
    loop {
        if let Some(v) = check()? {
            return Ok(v);
        }
        if start.elapsed() >= deadline {
            return Err(E2eError::Fail(anyhow::anyhow!(
                "poll `{label}` timed out after {:.0?}",
                deadline,
            )));
        }
        let sleep = if first { FIRST_SLEEP } else { STEADY_SLEEP };
        first = false;
        std::thread::sleep(sleep);
    }
}
