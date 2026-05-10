//! Port-level mock tracker test for `Tracker::close_issue`.
//!
//! `close_issue` is the persistent `Completed`-state action Decide will emit
//! when `tracker.close_issue_on_completed = true` and the tracker still
//! reports the issue as open (R-DE.12, R-IT.8). Per
//! `docs/architecture/tracker.md`, the contract is idempotent and an `Err`
//! degrades to log-and-continue so the persistent action re-fires next cycle.
//!
//! The `TrackerAction::CloseIssue` variant + the `execute_tracker_actions`
//! dispatch arm are owned by the future Completed-state slice (per the
//! comment in `src/domain/decision.rs`), so this slice cannot exercise
//! `close_issue` end-to-end through Execute yet. Instead, this test pins the
//! port surface directly: a mock `Tracker` records the call, and the test
//! asserts the trait method dispatched to the implementation with the
//! expected `issue_number`. When the Completed-state slice lands and wires
//! `CloseIssue` through Execute, the dispatcher acquires its own
//! `RecordingTracker`-style integration test; this test stays in place to
//! guard the port-level contract on its own (idempotent shape, error
//! propagation, no-cross-talk with `close_pr`).

use std::sync::Mutex;

use anyhow::{Result, anyhow};
use async_trait::async_trait;

use cupola::application::port::tracker::Tracker;
use cupola::domain::tracker::{CreatePrRequest, LabelActorCtx, OpenIssueRecord, TrustOutcome};

type TestResult = Result<(), Box<dyn std::error::Error>>;

/// `Tracker` mock recording every `close_issue` call and optionally
/// failing for one specific issue number. The other trait methods panic
/// loudly so a regression that routes a call to (e.g.) `close_pr` from
/// the close-issue dispatcher surfaces here as a test failure rather
/// than a silently swallowed default.
struct RecordingTracker {
    closed: Mutex<Vec<u64>>,
    fail_on_issue: Option<u64>,
}

impl RecordingTracker {
    fn new() -> Self {
        Self {
            closed: Mutex::new(Vec::new()),
            fail_on_issue: None,
        }
    }

    fn failing_on(issue_number: u64) -> Self {
        Self {
            closed: Mutex::new(Vec::new()),
            fail_on_issue: Some(issue_number),
        }
    }

    fn closed_issues(&self) -> Result<Vec<u64>, Box<dyn std::error::Error>> {
        let guard = self
            .closed
            .lock()
            .map_err(|_| "RecordingTracker mutex poisoned")?;
        Ok(guard.clone())
    }
}

#[async_trait]
impl Tracker for RecordingTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        panic!("RecordingTracker::list_open_issues must not be called from close_issue tests");
    }
    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        panic!("RecordingTracker::check_label_actor must not be called from close_issue tests");
    }
    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("RecordingTracker::create_or_find_pr must not be called from close_issue tests");
    }
    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        panic!("RecordingTracker::remove_label must not be called from close_issue tests");
    }
    async fn close_pr(&self, _pr_number: u64) -> Result<()> {
        // Explicit panic: `close_pr` and `close_issue` share a verb but not
        // a contract (close_pr aborts hard-reset on Err; close_issue
        // re-fires next cycle on Err). A test that accidentally calls
        // close_pr instead of close_issue must surface here, not as a
        // silently swallowed `Ok(())`.
        panic!("RecordingTracker::close_pr must not be called from close_issue tests");
    }
    async fn close_issue(&self, issue_number: u64) -> Result<()> {
        if Some(issue_number) == self.fail_on_issue {
            return Err(anyhow!(
                "simulated close_issue failure for issue #{issue_number}"
            ));
        }
        self.closed
            .lock()
            .map_err(|_| anyhow!("RecordingTracker mutex poisoned"))?
            .push(issue_number);
        Ok(())
    }
}

/// Primary verification: a successful `close_issue` invocation records
/// the issue number on the mock and returns `Ok`. This pins the
/// happy-path trait dispatch — the future Decide / Execute slice that
/// wires `TrackerAction::CloseIssue` will rely on this exact shape.
#[tokio::test]
async fn close_issue_records_issue_number_when_invoked() -> TestResult {
    let tracker = RecordingTracker::new();

    tracker.close_issue(42).await?;

    assert_eq!(
        tracker.closed_issues()?,
        vec![42],
        "the mock must record exactly the issue number passed to close_issue",
    );

    Ok(())
}

/// Idempotency contract at the port surface: a repeated close on the
/// same issue number must succeed and remain observable as two separate
/// invocations. The contract in `docs/architecture/tracker.md` allows
/// the persistent `CloseIssue` action to re-fire each cycle until the
/// DB confirms it has been observed; the trait surface must not
/// short-circuit a second call.
#[tokio::test]
async fn close_issue_invocations_are_independent_across_repeats() -> TestResult {
    let tracker = RecordingTracker::new();

    tracker.close_issue(42).await?;
    tracker.close_issue(42).await?;

    assert_eq!(
        tracker.closed_issues()?,
        vec![42, 42],
        "both invocations must dispatch through the implementation; \
         a port surface that swallowed the second call would mask a \
         broken adapter that errored on idempotent re-close",
    );

    Ok(())
}

/// Failure-semantics contract: an `Err` from `close_issue` must
/// propagate. Per the `docs/architecture/tracker.md` failure-semantics
/// table, the caller (a future Execute slice) logs and continues; the
/// trait surface must surface the original error so that logging path
/// can include the underlying cause for operator triage.
#[tokio::test]
async fn close_issue_propagates_error_from_implementation() {
    let tracker = RecordingTracker::failing_on(42);

    let outcome = tracker.close_issue(42).await;

    let err = match outcome {
        Ok(()) => panic!("close_issue must surface Err when the impl fails"),
        Err(err) => err,
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains("42"),
        "error message must reference the failing issue number for triage; got: {msg}",
    );
}

/// Default-impl contract: a `Tracker` adapter that does NOT override
/// `close_issue` must surface `Err` so a caller that wires the
/// adapter in before the real implementation lands receives the
/// documented log-and-retry signal — never a silent `Ok(())` that
/// would let Decide stop re-emitting `CloseIssue` under a false
/// premise.
#[tokio::test]
async fn close_issue_default_impl_returns_err() {
    struct StubTracker;

    #[async_trait]
    impl Tracker for StubTracker {
        async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
            unreachable!("StubTracker only exercises the close_issue default impl");
        }
        async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
            unreachable!();
        }
        async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
            unreachable!();
        }
        async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
            unreachable!();
        }
        // No `close_issue` override: rely on the trait default.
    }

    let tracker = StubTracker;
    let outcome = tracker.close_issue(42).await;

    assert!(
        outcome.is_err(),
        "default impl must surface Err; otherwise a real adapter rolling out \
         in stages could silently report success and let Decide stop \
         re-emitting the persistent CloseIssue action",
    );
}
