//! Integration test for T5.2 `AgentRunner trait and fake runner`.
//!
//! T5.2 locks the runner port surface and ships a configurable test
//! double that downstream slices reuse:
//!
//! - T5.3 (slot lease admission) — exercises `try_acquire_slot` /
//!   `Slot` consumption under contention.
//! - T5.4 (spawn pool admission) — drives `spawn` against a real DB.
//! - T5.5 / T5.6 / T5.7 (resolve paths, stale guard) — drive `wait()`
//!   to deliver success, parse-failure, and rate-limit `AgentExit`s.
//!
//! Because every later slice depends on this trait shape, the test pins
//! the *entire* trait surface in a single happy-path round-trip and
//! pins each named failure variant the trait exposes. A change that
//! quietly drops `AgentExit.rate_limit` or renames a `RunnerUnavailable`
//! variant must break this file before it can leak into a downstream
//! slice.
//!
//! The fake runner is intentionally inlined here, not lifted to
//! `tests/common/`. T5.2's only consumer of the fake is this file;
//! later slices that need it can extract the inline definition in the
//! slice that first reuses it, when the reuse shape is concrete rather
//! than speculative.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, TimeZone, Utc};

use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal,
    ProbeReport, RateLimitHit, RateLimitKind, RunnerUnavailable, SessionMode, SkillName, Slot,
    SpawnError,
};

type TestResult = Result<()>;

/// Shared inner state for [`FakeRunner`] and the [`FakeHandle`] it
/// hands out. The handle holds an `Arc<FakeRunnerInner>` so that
/// `wait()` and `request_kill()` write through to the same place a
/// test asserts against.
///
/// One-shot fields (`spawn_outcome`, `exit`) are taken on use so the
/// test sees a "configure once, observe once" semantics. T5.2 only
/// drives each method once per fake; later slices that need
/// many-call behaviour can grow this into a queue without changing
/// the trait shape locked here.
struct FakeRunnerInner {
    id: String,
    acquire_outcome: Mutex<Option<RunnerUnavailable>>,
    spawn_outcome: Mutex<Option<SpawnError>>,
    handle_started_at: DateTime<Utc>,
    next_pid: AtomicU32,
    exit: Mutex<Option<AgentExit>>,
    probe: Mutex<Option<ProbeReport>>,
    last_request: Mutex<Option<AgentRequest>>,
    kill_signals: Mutex<Vec<KillSignal>>,
}

struct FakeRunner(Arc<FakeRunnerInner>);

impl FakeRunner {
    /// Build a fake configured for the canonical happy path: a slot is
    /// always available, `spawn` succeeds, the produced handle exits
    /// successfully (`AgentExitStatus::Code(0)`), and `probe()` reports
    /// healthy. Tests use the `with_*` helpers to override one branch
    /// at a time, keeping the failing-test diffs small.
    fn ok(id: &str, started_at: DateTime<Utc>) -> Self {
        let exit = AgentExit {
            exit_status: AgentExitStatus::Code(0),
            final_session_id: Some("session-ok".to_string()),
            rate_limit: None,
            parsed_output: None,
        };
        let probe = ProbeReport {
            runner_id: id.to_string(),
            ok: true,
            message: None,
        };
        Self(Arc::new(FakeRunnerInner {
            id: id.to_string(),
            acquire_outcome: Mutex::new(None),
            spawn_outcome: Mutex::new(None),
            handle_started_at: started_at,
            next_pid: AtomicU32::new(4242),
            exit: Mutex::new(Some(exit)),
            probe: Mutex::new(Some(probe)),
            last_request: Mutex::new(None),
            kill_signals: Mutex::new(Vec::new()),
        }))
    }

    fn deny_acquire(self, u: RunnerUnavailable) -> Result<Self> {
        *self.lock_acquire()? = Some(u);
        Ok(self)
    }

    fn deny_spawn(self, e: SpawnError) -> Result<Self> {
        *self.lock_spawn()? = Some(e);
        Ok(self)
    }

    fn with_exit(self, exit: AgentExit) -> Result<Self> {
        *self.lock_exit()? = Some(exit);
        Ok(self)
    }

    fn last_request(&self) -> Result<Option<AgentRequest>> {
        Ok(self
            .0
            .last_request
            .lock()
            .map_err(|_| anyhow::anyhow!("fake last_request mutex poisoned"))?
            .clone())
    }

    fn kill_signals(&self) -> Result<Vec<KillSignal>> {
        Ok(self
            .0
            .kill_signals
            .lock()
            .map_err(|_| anyhow::anyhow!("fake kill_signals mutex poisoned"))?
            .clone())
    }

    fn lock_acquire(&self) -> Result<std::sync::MutexGuard<'_, Option<RunnerUnavailable>>> {
        self.0
            .acquire_outcome
            .lock()
            .map_err(|_| anyhow::anyhow!("fake acquire_outcome mutex poisoned"))
    }

    fn lock_spawn(&self) -> Result<std::sync::MutexGuard<'_, Option<SpawnError>>> {
        self.0
            .spawn_outcome
            .lock()
            .map_err(|_| anyhow::anyhow!("fake spawn_outcome mutex poisoned"))
    }

    fn lock_exit(&self) -> Result<std::sync::MutexGuard<'_, Option<AgentExit>>> {
        self.0
            .exit
            .lock()
            .map_err(|_| anyhow::anyhow!("fake exit mutex poisoned"))
    }
}

#[async_trait]
impl AgentRunner for FakeRunner {
    fn id(&self) -> &str {
        &self.0.id
    }

    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
        let mut guard =
            self.0
                .acquire_outcome
                .lock()
                .map_err(|_| RunnerUnavailable::Unhealthy {
                    reason: "fake acquire_outcome mutex poisoned".to_string(),
                })?;
        match guard.take() {
            Some(u) => Err(u),
            None => Ok(Slot::for_runner(self)),
        }
    }

    async fn spawn(
        &self,
        slot: Slot,
        req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
        // Slot must be runner-owned; refuse a foreign lease loudly so
        // T5.2 also pins this admission rule even though T5.3 owns the
        // capacity-accounting half of the lease contract.
        if slot.runner_id() != self.0.id {
            return Err(SpawnError::Other(anyhow::anyhow!(
                "fake runner {} got a slot stamped for {}",
                self.0.id,
                slot.runner_id(),
            )));
        }

        let outcome = {
            let mut guard = self.0.spawn_outcome.lock().map_err(|_| {
                SpawnError::Other(anyhow::anyhow!("fake spawn_outcome mutex poisoned"))
            })?;
            guard.take()
        };
        if let Some(err) = outcome {
            return Err(err);
        }

        {
            let mut guard = self.0.last_request.lock().map_err(|_| {
                SpawnError::Other(anyhow::anyhow!("fake last_request mutex poisoned"))
            })?;
            *guard = Some(req);
        }

        let pid = self.0.next_pid.fetch_add(1, Ordering::SeqCst);
        let handle = FakeHandle {
            pid,
            started_at: self.0.handle_started_at,
            inner: Arc::clone(&self.0),
        };
        Ok(Box::new(handle))
    }

    async fn probe(&self) -> Result<ProbeReport> {
        let mut guard = self
            .0
            .probe
            .lock()
            .map_err(|_| anyhow::anyhow!("fake probe mutex poisoned"))?;
        guard
            .take()
            .ok_or_else(|| anyhow::anyhow!("fake probe outcome consumed"))
    }
}

struct FakeHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    inner: Arc<FakeRunnerInner>,
}

#[async_trait]
impl AgentHandle for FakeHandle {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn started_at(&self) -> DateTime<Utc> {
        self.started_at
    }

    fn try_wait(&mut self) -> Result<bool> {
        // Test fakes never block on `wait()`, so signalling "exited" is
        // the right answer for any pool consumer that polls this handle.
        Ok(true)
    }

    async fn request_kill(&mut self, signal: KillSignal) -> Result<()> {
        self.inner
            .kill_signals
            .lock()
            .map_err(|_| anyhow::anyhow!("fake kill_signals mutex poisoned"))?
            .push(signal);
        Ok(())
    }

    async fn wait(self: Box<Self>) -> Result<AgentExit> {
        let mut guard = self
            .inner
            .exit
            .lock()
            .map_err(|_| anyhow::anyhow!("fake exit mutex poisoned"))?;
        guard
            .take()
            .ok_or_else(|| anyhow::anyhow!("fake exit not configured"))
    }
}

fn fixed_started_at() -> DateTime<Utc> {
    // Deterministic timestamp so `started_at()` assertions don't depend
    // on wall-clock drift.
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
        feature_name: None,
    }
}

/// Primary verification: one happy-path round-trip pinning every
/// load-bearing trait method together. A regression in any of the
/// trait methods (id / try_acquire_slot / spawn / probe / handle.pid /
/// handle.started_at / handle.wait) surfaces here, not in a slice
/// downstream.
#[tokio::test]
async fn happy_path_round_trip_pins_every_trait_method() -> TestResult {
    let started_at = fixed_started_at();
    let runner = FakeRunner::ok("claude-code", started_at);

    assert_eq!(runner.id(), "claude-code");

    let probe = runner.probe().await?;
    assert!(probe.ok, "probe should be healthy on a fresh fake runner");
    assert_eq!(probe.runner_id, "claude-code");

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;
    assert_eq!(slot.runner_id(), "claude-code");

    let request = sample_request();
    let handle = runner
        .spawn(slot, request.clone())
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e:?}"))?;

    assert_eq!(handle.pid(), 4242);
    assert_eq!(handle.started_at(), started_at);

    let exit = handle.wait().await?;
    assert!(matches!(exit.exit_status, AgentExitStatus::Code(0)));
    assert_eq!(exit.final_session_id.as_deref(), Some("session-ok"));
    assert!(exit.rate_limit.is_none());

    let recorded = runner
        .last_request()?
        .ok_or_else(|| anyhow::anyhow!("fake runner never recorded the request"))?;
    assert_eq!(recorded.skill, request.skill);
    assert_eq!(recorded.worktree, request.worktree);
    assert_eq!(recorded.inputs.files, request.inputs.files);
    Ok(())
}

#[tokio::test]
async fn try_acquire_slot_surfaces_runner_unavailable_variants() -> TestResult {
    let started_at = fixed_started_at();

    let at_limit =
        FakeRunner::ok("a", started_at).deny_acquire(RunnerUnavailable::AtConcurrencyLimit)?;
    assert!(matches!(
        at_limit.try_acquire_slot(),
        Err(RunnerUnavailable::AtConcurrencyLimit)
    ));

    let until = Utc.with_ymd_and_hms(2026, 5, 4, 0, 0, 0).single();
    let rate_limited =
        FakeRunner::ok("b", started_at).deny_acquire(RunnerUnavailable::RateLimited {
            until,
            kind: RateLimitKind::FiveHourWindow,
        })?;
    match rate_limited.try_acquire_slot() {
        Err(RunnerUnavailable::RateLimited {
            until: u,
            kind: RateLimitKind::FiveHourWindow,
        }) => assert_eq!(u, until),
        other => return Err(anyhow::anyhow!("unexpected acquire outcome: {other:?}")),
    }

    let unhealthy = FakeRunner::ok("c", started_at).deny_acquire(RunnerUnavailable::Unhealthy {
        reason: "claude --version: command not found".to_string(),
    })?;
    match unhealthy.try_acquire_slot() {
        Err(RunnerUnavailable::Unhealthy { reason }) => {
            assert!(reason.contains("claude --version"));
        }
        other => return Err(anyhow::anyhow!("unexpected acquire outcome: {other:?}")),
    }
    Ok(())
}

#[tokio::test]
async fn spawn_surfaces_rate_limited_at_spawn() -> TestResult {
    let started_at = fixed_started_at();
    let until = Utc.with_ymd_and_hms(2026, 5, 4, 1, 0, 0).single();
    let runner =
        FakeRunner::ok("claude-code", started_at).deny_spawn(SpawnError::RateLimitedAtSpawn {
            until,
            kind: RateLimitKind::WeeklyQuota,
        })?;

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;

    match runner.spawn(slot, sample_request()).await {
        Err(SpawnError::RateLimitedAtSpawn {
            until: u,
            kind: RateLimitKind::WeeklyQuota,
        }) => assert_eq!(u, until),
        Err(other) => return Err(anyhow::anyhow!("unexpected spawn error: {other}")),
        Ok(_) => return Err(anyhow::anyhow!("spawn unexpectedly succeeded")),
    }
    Ok(())
}

#[tokio::test]
async fn agent_exit_carries_post_spawn_rate_limit_hit() -> TestResult {
    let started_at = fixed_started_at();
    let until = Utc.with_ymd_and_hms(2026, 5, 4, 2, 0, 0).single();
    let exit = AgentExit {
        exit_status: AgentExitStatus::Code(1),
        final_session_id: None,
        rate_limit: Some(RateLimitHit {
            kind: RateLimitKind::TokenQuota,
            until,
        }),
        parsed_output: None,
    };
    let runner = FakeRunner::ok("claude-code", started_at).with_exit(exit)?;

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;
    let handle = runner
        .spawn(slot, sample_request())
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e:?}"))?;
    let result = handle.wait().await?;

    assert!(matches!(result.exit_status, AgentExitStatus::Code(1)));
    let hit = result
        .rate_limit
        .ok_or_else(|| anyhow::anyhow!("expected rate_limit on exit"))?;
    assert!(matches!(hit.kind, RateLimitKind::TokenQuota));
    assert_eq!(hit.until, until);
    Ok(())
}

#[tokio::test]
async fn spawn_rejects_a_slot_minted_for_a_different_runner() -> TestResult {
    // The spawn-side admission rule the fake encodes is meaningful only
    // if a foreign slot actually surfaces an error. Without this test
    // the rule could silently regress under refactor while still
    // letting the happy-path round-trip pass.
    let started_at = fixed_started_at();
    let runner_a = FakeRunner::ok("runner-a", started_at);
    let runner_b = FakeRunner::ok("runner-b", started_at);

    let slot_for_a = runner_a
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u}"))?;

    match runner_b.spawn(slot_for_a, sample_request()).await {
        Ok(_) => Err(anyhow::anyhow!(
            "runner-b accepted a slot minted by runner-a"
        )),
        Err(SpawnError::Other(e)) => {
            let msg = e.to_string();
            assert!(
                msg.contains("runner-b") && msg.contains("runner-a"),
                "expected the rejection to name both runners, got: {msg}"
            );
            Ok(())
        }
        Err(other) => Err(anyhow::anyhow!(
            "expected SpawnError::Other for foreign slot, got: {other}"
        )),
    }
}

#[tokio::test]
async fn request_kill_records_signals_through_handle() -> TestResult {
    let started_at = fixed_started_at();
    let runner = FakeRunner::ok("claude-code", started_at);

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;
    let mut handle = runner
        .spawn(slot, sample_request())
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e:?}"))?;

    handle.request_kill(KillSignal::Terminate).await?;
    handle.request_kill(KillSignal::Kill).await?;

    let signals = runner.kill_signals()?;
    assert!(matches!(
        signals.as_slice(),
        [KillSignal::Terminate, KillSignal::Kill]
    ));
    Ok(())
}
