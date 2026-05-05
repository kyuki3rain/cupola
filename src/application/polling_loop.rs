//! Polling-loop ticker.
//!
//! Authoritative for: the **driver half** of `docs/architecture/polling-loop.md`'s
//! six-phase cycle pseudocode. T7.9.d isolates the ticker so the cycle body
//! (Resolve → Discover → Collect → Decide → Persist → Execute) can be wired
//! in by T7.9.e (`cupola start --foreground`) without entangling PID/signal
//! handling with the loop itself.
//!
//! ## Contract
//!
//! - The driver runs `cycle` once per [`polling_interval_secs`]. The first
//!   cycle fires immediately on entry (matching `tokio::time::interval`'s
//!   default behaviour); each subsequent cycle waits until either the
//!   interval elapses or the shutdown channel signals, whichever comes
//!   first (R-PL.1).
//! - Per-cycle failure isolation: a `cycle()` call returning `Err` is
//!   logged and the loop proceeds to the next tick. The architecture's
//!   failure-isolation table puts the inner skip-rest-of-cycle behaviour
//!   (R-PL.12 / R-IT.15 — `list_open_issues` failure aborts the rest of
//!   *that* cycle) inside the cycle body itself; the driver's only job is
//!   to refuse to turn that into a process-killing error.
//! - On shutdown: stops accepting new cycles and returns control to the
//!   caller. The graceful-shutdown procedure for in-flight spawns and the
//!   final Resolve pass is owned by T7.9.e — that wiring lives one slice
//!   above this driver, with the signal handlers.
//! - On a zero `interval_duration`: `tokio::time::interval` would panic,
//!   so the driver clamps to a 1 ms floor and logs a warning. Config
//!   validation enforces `polling_interval_secs > 0` upstream; the floor
//!   here is belt-and-suspenders for callers that bypass `Config::load`.
//!
//! ## Why a closure rather than a `Deps` parameter
//!
//! The per-phase functions today take widely different parameter mixes:
//! [`crate::application::resolve`] needs an `AgentHandle` and a
//! `ProcessRunRepository`, [`crate::application::discover`] needs an
//! `IssueRepository` plus the open-set, [`crate::application::collect`]
//! adds a `Tracker`, and so on. A uniform `Deps` trait would either be a
//! god-object or force every phase to grow its parameter shape just to
//! satisfy the loop. A `FnMut() -> impl Future` callback lets `cupola
//! start --foreground` build whatever shape it needs locally and hand
//! back a single async function that runs one cycle — keeping this slice's
//! surface area to exactly the timer + shutdown plumbing.
//!
//! [`polling_interval_secs`]: crate::application::config::Config::polling_interval_secs

use std::future::Future;
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::{MissedTickBehavior, interval};

/// Shutdown receiver shape shared with the eventual `cupola start`
/// signal-handler wiring (T7.9.e). Exported so the daemon-mode caller
/// and the polling loop agree on a single channel type.
pub type ShutdownRx = watch::Receiver<bool>;

/// Drive `cycle` on `interval_duration` until shutdown is signalled.
///
/// `cycle` is the per-tick body. For `cupola start --foreground` it will
/// fan out to the six-phase pipeline; tests can pass any `FnMut` returning
/// a future whose `Result` shape mirrors the production cycle.
///
/// `shutdown_rx`'s value is the polling loop's exit predicate. The driver
/// returns the moment that value flips to `true`, or earlier if all
/// senders are dropped (treated as an implicit shutdown so a runaway loop
/// cannot outlive the daemon orchestrator).
pub async fn run<F, Fut>(interval_duration: Duration, mut shutdown_rx: ShutdownRx, mut cycle: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = anyhow::Result<()>>,
{
    // `tokio::time::interval` panics on a zero duration. Config validation
    // already rejects `polling_interval_secs == 0`, but the driver clamps
    // defensively so a misconfigured caller surfaces as a loud warning
    // rather than a process-killing panic.
    let interval_duration = if interval_duration.is_zero() {
        tracing::warn!(
            "polling loop received zero interval_duration; clamping to 1ms (this indicates a config validation bypass)"
        );
        Duration::from_millis(1)
    } else {
        interval_duration
    };

    let mut ticker = interval(interval_duration);
    // Default `Burst` would catch up on missed ticks if a cycle ever ran
    // longer than `interval_duration`, stacking work back-to-back. The
    // polling loop is happier dropping a missed tick than running two
    // cycles with no breathing room.
    ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            // Bias toward shutdown so a signal that lands while the
            // ticker is also ready exits immediately rather than after
            // one more cycle.
            biased;

            _ = wait_for_shutdown(&mut shutdown_rx) => {
                tracing::info!("polling loop received shutdown signal; exiting");
                return;
            }
            _ = ticker.tick() => {
                if let Err(err) = cycle().await {
                    // Per-cycle failure isolation: log and proceed to the
                    // next tick. The cycle body itself decides what
                    // happens *inside* the cycle when one phase fails;
                    // here we only guarantee that the loop stays alive.
                    tracing::warn!(error = %err, "polling cycle failed; continuing");
                }
            }
        }
    }
}

/// Resolve once `*shutdown_rx == true`, or all senders drop.
///
/// Shutdown is monotonic (false → true, never back), so the loop only
/// needs to observe the *latest* value rather than every transition —
/// which `watch::Receiver` could not guarantee anyway, since intermediate
/// values may be overwritten before the receiver polls. `borrow_and_update`
/// marks the current value seen so the next `changed().await` waits for a
/// genuinely newer one rather than re-firing on the value we just read.
async fn wait_for_shutdown(rx: &mut ShutdownRx) {
    loop {
        let current = *rx.borrow_and_update();
        if current {
            return;
        }
        if rx.changed().await.is_err() {
            // All senders dropped. The orchestrator is gone; treating
            // this as shutdown rather than busy-looping on a closed
            // channel keeps the loop from outliving its driver.
            return;
        }
    }
}
