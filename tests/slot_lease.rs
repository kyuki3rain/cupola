//! Integration tests for T5.3 — slot lease admission semantics.
//!
//! T5.2 locked the [`AgentRunner`] trait surface and shipped a fake that
//! always admits. T5.3 layers Drop-based capacity-return onto the
//! [`Slot`] type so admission becomes capacity-aware. Per
//! `docs/architecture/agent-runner.md`, the lease has three lifetime
//! ends:
//!
//! 1. dropping an unconsumed [`Slot`] returns capacity immediately
//! 2. once consumed by `spawn`, capacity stays held until the spawned
//!    handle is reaped (handle dropped after `wait()` returns, or
//!    explicitly dropped during forced shutdown)
//! 3. once at capacity, [`AgentRunner::try_acquire_slot`] refuses with
//!    [`RunnerUnavailable::AtConcurrencyLimit`]
//!
//! These are the three observable behaviours the spawn-pool admission
//! path (T5.4) and stall-recovery / shutdown paths (T5.7, daemon
//! lifecycle) rely on. They are pinned here on a focused fake that
//! tracks `active` and `cap` directly — the richer fake in
//! `tests/agent_runner_port.rs` exists to pin trait-surface variants
//! and was deliberately kept capacity-agnostic.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, TimeZone, Utc};

use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal,
    ProbeReport, RunnerUnavailable, SessionMode, SkillName, Slot, SlotRelease, SpawnError,
};

type TestResult = Result<()>;

/// Fake runner with a capacity cap and an `active` counter the lease
/// release callback decrements. The test crate cannot reach inside the
/// adapter's real cooldown / health state, so this fake exists to pin
/// the *capacity* half of `try_acquire_slot`'s admission contract.
struct FakeCappedRunner {
    id: String,
    cap: usize,
    active: Arc<AtomicUsize>,
    started_at: DateTime<Utc>,
    next_pid: AtomicU32,
}

impl FakeCappedRunner {
    fn new(id: &str, cap: usize, started_at: DateTime<Utc>) -> Self {
        Self {
            id: id.to_string(),
            cap,
            active: Arc::new(AtomicUsize::new(0)),
            started_at,
            next_pid: AtomicU32::new(2000),
        }
    }

    fn active(&self) -> usize {
        self.active.load(Ordering::SeqCst)
    }

    /// Build the one-shot release closure handed to [`Slot`]. Captures
    /// an `Arc<AtomicUsize>` clone so the closure stays valid even after
    /// the runner reference goes out of scope (which never happens in
    /// these tests, but mirrors the real adapter's ownership shape).
    fn make_release(&self) -> SlotRelease {
        let active = Arc::clone(&self.active);
        Box::new(move || {
            active.fetch_sub(1, Ordering::SeqCst);
        })
    }
}

#[async_trait]
impl AgentRunner for FakeCappedRunner {
    fn id(&self) -> &str {
        &self.id
    }

    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
        // CAS-loop the increment so concurrent acquires cannot both
        // observe a free slot and race past the cap. The runner-pool
        // documentation asserts at-most-cap admission under concurrent
        // Execute work, so this has to hold even on a multithreaded
        // tokio runtime.
        let mut current = self.active.load(Ordering::SeqCst);
        loop {
            if current >= self.cap {
                return Err(RunnerUnavailable::AtConcurrencyLimit);
            }
            match self.active.compare_exchange(
                current,
                current + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => break,
                Err(actual) => current = actual,
            }
        }
        Ok(Slot::for_runner_with_release(self, self.make_release()))
    }

    async fn spawn(
        &self,
        mut slot: Slot,
        _req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
        if slot.runner_id() != self.id {
            return Err(SpawnError::Other(anyhow::anyhow!(
                "fake runner {} got a slot stamped for {}",
                self.id,
                slot.runner_id(),
            )));
        }
        // Transfer the release callback to the handle. After this call
        // `slot` will Drop without returning capacity, because that
        // responsibility now lives on the handle until reap.
        let release = slot.take_release();
        let pid = self.next_pid.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(FakeCappedHandle {
            pid,
            started_at: self.started_at,
            release,
        }))
    }

    async fn probe(&self) -> Result<ProbeReport> {
        Ok(ProbeReport {
            runner_id: self.id.clone(),
            ok: true,
            message: None,
        })
    }
}

struct FakeCappedHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    release: Option<SlotRelease>,
}

impl Drop for FakeCappedHandle {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            release();
        }
    }
}

#[async_trait]
impl AgentHandle for FakeCappedHandle {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn started_at(&self) -> DateTime<Utc> {
        self.started_at
    }

    async fn request_kill(&mut self, _signal: KillSignal) -> Result<()> {
        Ok(())
    }

    async fn wait(self: Box<Self>) -> Result<AgentExit> {
        // Note: capacity returns when the `Box<Self>` returned to the
        // caller is dropped, *not* on `wait()` exit itself. The
        // architecture frames reap as the lease end, and the caller
        // observes reap by getting the `AgentExit` and then dropping
        // the boxed handle.
        Ok(AgentExit {
            exit_status: AgentExitStatus::Code(0),
            final_session_id: None,
            rate_limit: None,
            parsed_output: None,
        })
    }
}

fn fixed_started_at() -> DateTime<Utc> {
    match Utc.with_ymd_and_hms(2026, 1, 2, 3, 4, 5) {
        chrono::offset::LocalResult::Single(ts) => ts,
        _ => panic!("static fixed_started_at must round-trip"),
    }
}

fn sample_request() -> AgentRequest {
    let mut files = BTreeMap::new();
    files.insert(PathBuf::from("issue.md"), b"# issue".to_vec());
    AgentRequest {
        skill: SkillName::Design,
        worktree: PathBuf::from("/tmp/worktree-fake"),
        inputs: InputBundle { files },
        model: Some("claude-sonnet-4-6".to_string()),
        session: SessionMode::New,
        language: "en".to_string(),
    }
}

/// Primary verification for T5.3: capacity admission and Drop-based
/// release on an unconsumed `Slot`. Keeping these two assertions in one
/// test makes regression intent obvious — either property without the
/// other defeats the lease design.
#[tokio::test]
async fn unconsumed_slot_returns_capacity_on_drop_and_cap_blocks_admission() -> TestResult {
    let runner = FakeCappedRunner::new("claude-code", 2, fixed_started_at());

    let slot1 = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("first acquire failed: {u}"))?;
    let slot2 = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("second acquire failed: {u}"))?;
    assert_eq!(runner.active(), 2);

    // Cap reached — third acquire must refuse synchronously.
    match runner.try_acquire_slot() {
        Err(RunnerUnavailable::AtConcurrencyLimit) => (),
        other => {
            return Err(anyhow::anyhow!(
                "expected AtConcurrencyLimit, got {other:?}"
            ));
        }
    }

    // Drop one unconsumed slot: capacity must return immediately, not
    // on some later flush. The pool relies on this to reconsider the
    // same spawn next cycle without leaking permanent capacity.
    drop(slot1);
    assert_eq!(runner.active(), 1, "drop of unconsumed slot must release");

    let slot3 = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("third acquire failed: {u}"))?;
    assert_eq!(runner.active(), 2);
    drop(slot2);
    drop(slot3);
    assert_eq!(runner.active(), 0);
    Ok(())
}

/// Once `spawn` consumes the lease, capacity must stay held until the
/// handle is reaped — even if `try_acquire_slot` is called many times
/// in between. Without this, a second admit could fire while the first
/// process is still running and over-admit the runner.
#[tokio::test]
async fn spawn_consumes_lease_and_holds_capacity_until_reap() -> TestResult {
    let runner = FakeCappedRunner::new("claude-code", 1, fixed_started_at());

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u}"))?;
    assert_eq!(runner.active(), 1);

    let handle = runner
        .spawn(slot, sample_request())
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;

    assert_eq!(
        runner.active(),
        1,
        "consumed lease must keep capacity held until handle is reaped"
    );
    assert!(matches!(
        runner.try_acquire_slot(),
        Err(RunnerUnavailable::AtConcurrencyLimit)
    ));

    let exit = handle.wait().await?;
    assert!(matches!(exit.exit_status, AgentExitStatus::Code(0)));
    assert_eq!(runner.active(), 0, "reap must release the consumed lease");
    let _reacquired = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("reacquire after reap failed: {u}"))?;
    Ok(())
}

/// Stall recovery / graceful shutdown can drop the handle without
/// awaiting `wait()` on every entry. The lease must still release so
/// the runner does not lose capacity permanently across a daemon
/// lifetime.
#[tokio::test]
async fn dropping_handle_without_reap_returns_capacity() -> TestResult {
    let runner = FakeCappedRunner::new("claude-code", 1, fixed_started_at());

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u}"))?;
    let handle = runner
        .spawn(slot, sample_request())
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;
    assert_eq!(runner.active(), 1);

    drop(handle);
    assert_eq!(
        runner.active(),
        0,
        "dropping the boxed handle must release the lease"
    );
    Ok(())
}

/// Foreign-slot rejection still has to pay back capacity that the
/// originating runner reserved. Without this, a slot stamped by runner
/// A and offered to runner B would leak A's capacity if B refused it
/// and the slot never made it back to A's spawn path. The Drop on
/// `slot_for_a` after the failed `runner_b.spawn` is what closes that
/// gap, and this test pins the behaviour.
#[tokio::test]
async fn foreign_slot_refused_by_other_runner_still_releases_origin_capacity() -> TestResult {
    let runner_a = FakeCappedRunner::new("runner-a", 1, fixed_started_at());
    let runner_b = FakeCappedRunner::new("runner-b", 1, fixed_started_at());

    let slot_for_a = runner_a
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire on a failed: {u}"))?;
    assert_eq!(runner_a.active(), 1);

    match runner_b.spawn(slot_for_a, sample_request()).await {
        Ok(_) => return Err(anyhow::anyhow!("runner-b accepted a foreign slot")),
        Err(SpawnError::Other(_)) => {}
        Err(other) => {
            return Err(anyhow::anyhow!(
                "expected SpawnError::Other for foreign slot, got {other}"
            ));
        }
    }

    assert_eq!(
        runner_a.active(),
        0,
        "Drop of the rejected slot must hand A's capacity back"
    );
    Ok(())
}
