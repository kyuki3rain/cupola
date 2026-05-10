//! Adapter tests for `GithubTracker::close_issue`.
//!
//! Per `docs/architecture/tracker.md` (Backend implementations → GitHub
//! adapter), the close path uses REST: `PATCH /repos/{owner}/{repo}/issues/
//! {issue_number}` with `state=closed`. GitHub's REST endpoint already
//! satisfies the idempotency contract — patching state to `closed` on an
//! already-closed issue returns the issue unchanged with a 200, not an
//! error — so the adapter has no special-case branching here. These tests
//! pin the contract from the *adapter caller*'s perspective:
//!
//! 1. close-on-open: a 200 response from GitHub propagates as `Ok(())`,
//!    the body matcher confirms `state=closed` is the only field sent.
//! 2. idempotent re-close: a 200 response that reports `state=closed`
//!    (i.e. GitHub treating the patch on an already-closed issue) also
//!    propagates as `Ok(())` — there is no "already closed" error mode
//!    the adapter has to translate.
//! 3. error propagation: a 5xx from GitHub surfaces as `Err`, so the
//!    persistent `CloseIssue` re-fire path has something to log.
//!
//! These tests use `wiremock` to mock GitHub's REST endpoint and
//! `octocrab` configured against the mock server's base URI, mirroring
//! the shape of `tests/github_tracker_create_pr.rs`.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use cupola::adapter::outbound::github::GithubTracker;
use cupola::application::port::tracker::Tracker;

use octocrab::Octocrab;
use wiremock::matchers::{body_json, method, path};
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const OWNER: &str = "example-org";
const REPO: &str = "example-repo";

const CLOSED_ISSUE_FIXTURE: &str = include_str!("fixtures/github/closed_issue.json");

fn octocrab_for(server: &MockServer) -> Result<Octocrab, octocrab::Error> {
    Octocrab::builder().base_uri(server.uri())?.build()
}

/// Counts how many times an inner `ResponseTemplate` is invoked. Lets
/// each test assert how many PATCHes fired — success-path tests pin the
/// count at exactly 1 (a regression that retried on success or fell
/// through to a second PATCH on idempotent re-close would surface as a
/// non-1 count), and the 5xx test pins `count >= 2` to verify that the
/// failure path actually retries (without coupling to octocrab's
/// specific retry count, which is a library-internal detail).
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

/// Primary verification: closing an open issue PATCHes the GitHub
/// issue endpoint with exactly `{"state": "closed"}` and returns
/// `Ok(())` on a 200 response.
///
/// The body matcher is the load-bearing assertion — if the adapter
/// sends extra fields (which would risk overwriting unrelated issue
/// metadata on retries), `wiremock` will not match and the call
/// surfaces as `Err`.
#[tokio::test]
async fn close_issue_patches_state_closed_and_returns_ok_on_open_issue() -> TestResult {
    let server = MockServer::start().await;
    let issue_number: u64 = 42;

    let patch_calls = Arc::new(AtomicUsize::new(0));
    let closed_body: serde_json::Value = serde_json::from_str(CLOSED_ISSUE_FIXTURE)?;
    Mock::given(method("PATCH"))
        .and(path(format!("/repos/{OWNER}/{REPO}/issues/{issue_number}")))
        .and(body_json(serde_json::json!({ "state": "closed" })))
        .respond_with(CountingResponse {
            count: patch_calls.clone(),
            template: ResponseTemplate::new(200).set_body_json(closed_body),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    tracker.close_issue(issue_number).await?;

    assert_eq!(
        patch_calls.load(Ordering::SeqCst),
        1,
        "exactly one PATCH /issues/{issue_number} state=closed is expected",
    );

    Ok(())
}

/// Idempotency verification: re-closing an already-closed issue
/// returns `Ok(())`. GitHub's REST endpoint treats this as a no-op
/// 200 response (the returned issue still reports `state=closed`),
/// and the adapter must propagate that as success so the persistent
/// `CloseIssue` action in the polling loop can re-fire safely
/// without producing a hard error in `cupola logs`.
///
/// This test mirrors the open-issue test but with a fixture body
/// already at `state=closed` — the adapter's behaviour must be
/// identical: a single PATCH, body matcher confirms the request, and
/// `Ok(())` propagates from the 200.
#[tokio::test]
async fn close_issue_is_idempotent_when_issue_is_already_closed() -> TestResult {
    let server = MockServer::start().await;
    let issue_number: u64 = 42;

    let patch_calls = Arc::new(AtomicUsize::new(0));
    let closed_body: serde_json::Value = serde_json::from_str(CLOSED_ISSUE_FIXTURE)?;
    Mock::given(method("PATCH"))
        .and(path(format!("/repos/{OWNER}/{REPO}/issues/{issue_number}")))
        .and(body_json(serde_json::json!({ "state": "closed" })))
        .respond_with(CountingResponse {
            count: patch_calls.clone(),
            template: ResponseTemplate::new(200).set_body_json(closed_body),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    tracker.close_issue(issue_number).await?;

    assert_eq!(
        patch_calls.load(Ordering::SeqCst),
        1,
        "even on re-close, exactly one PATCH must fire (no client-side dedup short-circuit)",
    );

    Ok(())
}

/// Error-propagation verification: a 5xx from GitHub must surface
/// as `Err`. Per `docs/architecture/tracker.md`'s failure-semantics
/// table, the caller logs and continues — the persistent action
/// re-fires next cycle — but the adapter must not silently swallow
/// the error, or the operator would have nothing to triage when the
/// close keeps failing.
///
/// The error message must include the issue number so a triage
/// reader of `cupola logs` can localise the failure to one issue
/// rather than seeing a generic GitHub error string.
#[tokio::test]
async fn close_issue_propagates_5xx_from_github_with_context() -> TestResult {
    let server = MockServer::start().await;
    let issue_number: u64 = 99;

    let patch_calls = Arc::new(AtomicUsize::new(0));
    Mock::given(method("PATCH"))
        .and(path(format!("/repos/{OWNER}/{REPO}/issues/{issue_number}")))
        .respond_with(CountingResponse {
            count: patch_calls.clone(),
            template: ResponseTemplate::new(503).set_body_json(serde_json::json!({
                "message": "Server is overloaded",
                "documentation_url": "https://docs.github.com/rest/issues/issues#update-an-issue",
                "status": "503"
            })),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let outcome = tracker.close_issue(issue_number).await;

    let err = match outcome {
        Ok(()) => panic!("5xx from GitHub must surface as Err"),
        Err(err) => err,
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains(&issue_number.to_string()),
        "error message must reference the failing issue number for triage; got: {msg}",
    );
    let calls = patch_calls.load(Ordering::SeqCst);
    assert!(
        calls >= 2,
        "on a 5xx, the request stack must retry at least once before surfacing \
         the error — saw {calls} PATCH(es). The exact retry count is owned by \
         `octocrab`'s middleware and intentionally not pinned here, but a \
         regression that disabled retry-on-5xx (e.g. swapping octocrab for a \
         bare reqwest call) would drop the count to 1",
    );

    Ok(())
}
