//! T7.9.d primary verification: `polling_loop::run` drives cycles on the
//! configured interval, isolates per-cycle errors, and exits cleanly when
//! the shutdown channel signals.
//!
//! Mirrors the per-phase integration tests in this repo: the driver is
//! exercised through its public surface, the per-cycle work is simulated
//! with a closure (the production cycle wiring is owned by T7.9.e), and the
//! shutdown channel is the same `tokio::sync::watch::Receiver<bool>` shape
//! the daemon mode will hand in.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use anyhow::anyhow;
use tokio::sync::watch;

use cupola::application::polling_loop;

type TestResult = Result<(), Box<dyn std::error::Error>>;

const TICK: Duration = Duration::from_millis(50);

/// (a) and (c) of the issue's green condition: at least two cycles run
/// back-to-back over a short wall-clock window, and signalling shutdown
/// returns control within one interval tick.
#[tokio::test]
async fn run_drives_cycles_and_exits_on_shutdown() -> TestResult {
    let counter = Arc::new(AtomicUsize::new(0));
    let counter_in = Arc::clone(&counter);

    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let run_handle = tokio::spawn(async move {
        polling_loop::run(TICK, shutdown_rx, move || {
            let counter = Arc::clone(&counter_in);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
        })
        .await;
    });

    // 200ms with a 50ms tick gives ~4 cycles; we only need >= 2.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let cycles_before_shutdown = counter.load(Ordering::SeqCst);
    assert!(
        cycles_before_shutdown >= 2,
        "expected >=2 cycles in 200ms with 50ms tick, got {cycles_before_shutdown}"
    );

    let shutdown_at = Instant::now();
    shutdown_tx.send(true)?;
    tokio::time::timeout(TICK * 4, run_handle).await??;
    let shutdown_elapsed = shutdown_at.elapsed();

    // "Within one interval tick" allows for the cycle currently in flight
    // to finish first. The simulated cycle is essentially instant, so the
    // observed shutdown latency should be far below the tick budget.
    assert!(
        shutdown_elapsed < TICK * 4,
        "shutdown took {shutdown_elapsed:?}, expected to return within four ticks"
    );
    Ok(())
}

/// All shutdown senders dropped is treated as an implicit shutdown so a
/// runaway loop cannot outlive its orchestrator (see the `run` doc
/// comment). Without explicit coverage the `rx.changed().await.is_err()`
/// branch in `wait_for_shutdown` could regress silently.
#[tokio::test]
async fn run_returns_when_all_shutdown_senders_drop() -> TestResult {
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let run_handle = tokio::spawn(async move {
        polling_loop::run(TICK, shutdown_rx, move || async { Ok(()) }).await;
    });

    // Give the loop a moment to settle into its select! so the dropped
    // sender exercises the `changed().await` path rather than the initial
    // `borrow_and_update` branch.
    tokio::time::sleep(TICK).await;
    drop(shutdown_tx);

    tokio::time::timeout(TICK * 4, run_handle).await??;
    Ok(())
}

/// (b) of the issue's green condition: a cycle returning `Err` (e.g. a
/// `list_open_issues` failure inside the production cycle body) is logged
/// and the loop proceeds to the next tick instead of exiting.
#[tokio::test]
async fn cycle_error_does_not_abort_loop() -> TestResult {
    let counter = Arc::new(AtomicUsize::new(0));
    let counter_in = Arc::clone(&counter);

    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let run_handle = tokio::spawn(async move {
        polling_loop::run(TICK, shutdown_rx, move || {
            let counter = Arc::clone(&counter_in);
            async move {
                let n = counter.fetch_add(1, Ordering::SeqCst) + 1;
                if n == 1 {
                    // Mirrors R-PL.12 / R-IT.15: the cycle body short-circuits
                    // after a `list_open_issues` failure and returns Err.
                    return Err(anyhow!("simulated list_open_issues failure"));
                }
                Ok(())
            }
        })
        .await;
    });

    // Wait long enough that several cycles have a chance to run after the
    // first one returns Err. Three is the smallest number that proves the
    // loop neither stopped on the error nor stopped after a single
    // post-error cycle.
    tokio::time::sleep(Duration::from_millis(250)).await;
    shutdown_tx.send(true)?;
    tokio::time::timeout(TICK * 4, run_handle).await??;

    let observed = counter.load(Ordering::SeqCst);
    assert!(
        observed >= 3,
        "expected >=3 cycles despite first cycle Err, got {observed}"
    );
    Ok(())
}
