//! Adapter tests for `GithubTracker::close_pr` (issue #156).
//!
//! Per `docs/architecture/tracker.md`, `close_pr` is the precondition
//! `cupola reset --hard` (T7.8) builds on: a hard reset must restore a
//! clean tracker slate before clearing local PR references and
//! resetting state. The trait docstring at
//! `src/application/port/tracker.rs` documents the idempotency
//! contract:
//!
//! - PR currently open  -> close it.
//! - PR already closed  -> success (no-op).
//! - PR already merged  -> success (no-op).
//!
//! Per the failure-semantics table in `tracker.md`, an `Err` is the
//! signal that hard-reset cleanup has failed and the caller must
//! abort before clearing DB / state-reset rows.
//!
//! These tests pin the contract from the adapter caller's
//! perspective:
//!
//! 1. open PR -> 200 -> Ok, exactly one PATCH with `state=closed`.
//! 2. already-closed PR -> 200 -> Ok (no client-side dedup).
//! 3. merged PR -> 200 -> Ok (GitHub treats `state: closed` on a
//!    merged PR as a no-op 200).
//! 4. 404 (PR deleted) -> Ok. Per the issue spec, hard-reset is a
//!    cleanup operation; a missing PR is the desired end state.
//! 5. 5xx -> Err with adapter-flavoured context so triage can
//!    localise the failing PR number.
//!
//! The body matcher pins `state=closed` only (via `body_partial_json`)
//! because `octocrab`'s [`UpdatePullRequestBuilder`] also serialises
//! `pull_number` into the JSON body — an implementation detail of the
//! crate that GitHub ignores. A regression that dropped `state` would
//! still fail the matcher and surface as `Err`.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use cupola::adapter::outbound::github::GithubTracker;
use cupola::application::port::tracker::Tracker;

use octocrab::Octocrab;
use wiremock::matchers::{body_partial_json, method, path};
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const OWNER: &str = "example-org";
const REPO: &str = "example-repo";

const OPEN_PR_FIXTURE: &str = include_str!("fixtures/github/created_pr.json");
const CLOSED_PR_FIXTURE: &str = include_str!("fixtures/github/closed_pr.json");
const MERGED_PR_FIXTURE: &str = include_str!("fixtures/github/merged_pr.json");

fn octocrab_for(server: &MockServer) -> Result<Octocrab, octocrab::Error> {
    Octocrab::builder().base_uri(server.uri())?.build()
}

/// Counts how many times an inner `ResponseTemplate` is invoked. Lets
/// each test assert how many PATCHes fired — success-path tests pin
/// the count at exactly 1 (a regression that retried on a 200 would
/// surface as a non-1 count), and the 5xx test pins `count >= 2` to
/// verify that the failure path actually retries (without coupling to
/// octocrab's specific retry count, which is a library-internal
/// detail). The 404 idempotency test also pins exactly 1: octocrab
/// does not retry 4xx, so a regression that started retrying 404 or
/// turned the 404 path into a 5xx-style retry storm would surface
/// here.
struct CountingResponse {
    count: Arc<AtomicUsize>,
    template: ResponseTemplate,
}

impl Respond for CountingResponse {
    fn respond(&self, _: &Request) -> ResponseTemplate {
        self.count.fetch_add(1, Ordering::SeqCst);
        self.template.clone()
    }
}

/// Primary verification: closing an open PR PATCHes the GitHub
/// pulls endpoint with `state=closed` and returns `Ok(())` on a 200.
///
/// The `body_partial_json` matcher is the load-bearing assertion:
/// `state` must be `"closed"`. Other fields (like `pull_number`,
/// which `octocrab` always serialises) are tolerated as
/// implementation noise GitHub ignores. A regression that dropped
/// the `state` field would not match and surface the call as `Err`.
#[tokio::test]
async fn close_pr_patches_state_closed_and_returns_ok_on_open_pr() -> TestResult {
    let server = MockServer::start().await;
    let pr_number: u64 = 91;

    let patch_calls = Arc::new(AtomicUsize::new(0));
    let open_body: serde_json::Value = serde_json::from_str(OPEN_PR_FIXTURE)?;
    Mock::given(method("PATCH"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls/{pr_number}")))
        .and(body_partial_json(serde_json::json!({ "state": "closed" })))
        .respond_with(CountingResponse {
            count: patch_calls.clone(),
            template: ResponseTemplate::new(200).set_body_json(open_body),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    tracker.close_pr(pr_number).await?;

    assert_eq!(
        patch_calls.load(Ordering::SeqCst),
        1,
        "exactly one PATCH /pulls/{pr_number} state=closed is expected",
    );

    Ok(())
}

/// Idempotency verification: re-closing an already-closed PR returns
/// `Ok(())`. GitHub's REST endpoint treats this as a no-op 200 (the
/// returned PR still reports `state=closed`), and the adapter must
/// propagate that as success so `reset --hard` can re-run after a
/// partial cleanup without producing a hard error.
#[tokio::test]
async fn close_pr_is_idempotent_when_pr_is_already_closed() -> TestResult {
    let server = MockServer::start().await;
    let pr_number: u64 = 91;

    let patch_calls = Arc::new(AtomicUsize::new(0));
    let closed_body: serde_json::Value = serde_json::from_str(CLOSED_PR_FIXTURE)?;
    Mock::given(method("PATCH"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls/{pr_number}")))
        .and(body_partial_json(serde_json::json!({ "state": "closed" })))
        .respond_with(CountingResponse {
            count: patch_calls.clone(),
            template: ResponseTemplate::new(200).set_body_json(closed_body),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    tracker.close_pr(pr_number).await?;

    assert_eq!(
        patch_calls.load(Ordering::SeqCst),
        1,
        "even on re-close, exactly one PATCH must fire (no client-side dedup short-circuit)",
    );

    Ok(())
}

/// Idempotency verification: closing a merged PR returns `Ok(())`.
/// GitHub accepts `PATCH state=closed` on a merged PR and responds
/// 200 with the merged PR body (the PR's `merged` flag is true and
/// `state` is `closed`). The adapter must propagate that as success
/// — refusing to close a merged PR would block hard-reset for any
/// issue whose impl PR was merged before the operator ran
/// `reset --hard`.
#[tokio::test]
async fn close_pr_is_idempotent_when_pr_is_merged() -> TestResult {
    let server = MockServer::start().await;
    let pr_number: u64 = 91;

    let patch_calls = Arc::new(AtomicUsize::new(0));
    let merged_body: serde_json::Value = serde_json::from_str(MERGED_PR_FIXTURE)?;
    Mock::given(method("PATCH"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls/{pr_number}")))
        .and(body_partial_json(serde_json::json!({ "state": "closed" })))
        .respond_with(CountingResponse {
            count: patch_calls.clone(),
            template: ResponseTemplate::new(200).set_body_json(merged_body),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    tracker.close_pr(pr_number).await?;

    assert_eq!(
        patch_calls.load(Ordering::SeqCst),
        1,
        "merged PRs are closed by GitHub in one PATCH; the adapter must not retry on the 200",
    );

    Ok(())
}

/// 404 idempotency verification: a missing PR (deleted, never
/// created, or wrong number) surfaces as `Ok(())` because
/// `reset --hard` is fundamentally a cleanup operation and a PR
/// that does not exist *is* the desired end state. The strict-
/// ordering contract requires every `close_pr` to succeed before
/// the DB-clear step; without this 404 short-circuit, a single
/// stale `process_runs.pr_number` referencing a deleted PR would
/// permanently wedge the hard reset.
///
/// Octocrab does not retry 4xx, so the exact-1 PATCH count guards
/// against a regression that started looping on the 404 (e.g. a
/// misclassification that re-tried the cleanup as a 5xx).
///
/// The `body_partial_json({"state":"closed"})` matcher is the same
/// load-bearing assertion the success-path tests use: a regression
/// that dropped the `state` field on the failure path would also
/// fail to match here, the `CountingResponse` counter would stay at
/// 0, and the `assert_eq!(.. , 1, ..)` check below would surface the
/// regression — keeping the adapter contract pinned across both
/// success and failure paths.
#[tokio::test]
async fn close_pr_is_idempotent_when_pr_is_not_found() -> TestResult {
    let server = MockServer::start().await;
    let pr_number: u64 = 999;

    let patch_calls = Arc::new(AtomicUsize::new(0));
    Mock::given(method("PATCH"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls/{pr_number}")))
        .and(body_partial_json(serde_json::json!({ "state": "closed" })))
        .respond_with(CountingResponse {
            count: patch_calls.clone(),
            template: ResponseTemplate::new(404).set_body_json(serde_json::json!({
                "message": "Not Found",
                "documentation_url": "https://docs.github.com/rest/pulls/pulls#update-a-pull-request",
                "status": "404"
            })),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let outcome = tracker.close_pr(pr_number).await;
    assert!(
        outcome.is_ok(),
        "404 from GitHub must surface as Ok for hard-reset cleanup; got: {:?}",
        outcome.err(),
    );

    assert_eq!(
        patch_calls.load(Ordering::SeqCst),
        1,
        "404 must not be retried (octocrab does not retry 4xx); saw {} PATCH(es)",
        patch_calls.load(Ordering::SeqCst),
    );

    Ok(())
}

/// Error-propagation verification: a 5xx from GitHub must surface
/// as `Err` with adapter-flavoured context, so an operator reading
/// `cupola logs` can localise the failing PR number rather than
/// seeing a generic GitHub error string. Per the failure-semantics
/// table in `tracker.md`, the strict-ordering contract aborts the
/// hard-reset for that issue here.
///
/// This test intentionally matches method + path only (no
/// `body_partial_json` like the success-path and 404 tests). The
/// `reqwest_middleware` retry layer underneath `octocrab` does not
/// preserve the serialised request body when it replays the request
/// on a 5xx, so a body matcher would match the first PATCH but
/// silently miss the retries and collapse `patch_calls` to 1 — which
/// would let a real regression in retry behaviour slip past the
/// `>= 2` assertion below. The body shape is already pinned three
/// times in the success-path tests; here the load-bearing assertion
/// is "the retry layer actually retries on 5xx". The same matcher
/// shape is used by `tests/github_tracker_close_issue.rs`'s 5xx
/// test for the same reason.
#[tokio::test]
async fn close_pr_propagates_5xx_from_github_with_context() -> TestResult {
    let server = MockServer::start().await;
    let pr_number: u64 = 91;

    let patch_calls = Arc::new(AtomicUsize::new(0));
    Mock::given(method("PATCH"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls/{pr_number}")))
        .respond_with(CountingResponse {
            count: patch_calls.clone(),
            template: ResponseTemplate::new(503).set_body_json(serde_json::json!({
                "message": "Server is overloaded",
                "documentation_url": "https://docs.github.com/rest/pulls/pulls#update-a-pull-request",
                "status": "503"
            })),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let outcome = tracker.close_pr(pr_number).await;

    let err = match outcome {
        Ok(()) => panic!("5xx from GitHub must surface as Err"),
        Err(err) => err,
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains(&pr_number.to_string()),
        "error message must reference the failing PR number for triage; got: {msg}",
    );
    let calls = patch_calls.load(Ordering::SeqCst);
    assert!(
        calls >= 2,
        "on a 5xx, the request stack must retry at least once before surfacing \
         the error — saw {calls} PATCH(es). The exact retry count is owned by \
         `octocrab`'s middleware and intentionally not pinned here, but a \
         regression that disabled retry-on-5xx would drop the count to 1",
    );

    Ok(())
}
