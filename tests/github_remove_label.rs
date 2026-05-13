//! Adapter tests for `GithubTracker::remove_label` (issue #158).
//!
//! Per `docs/architecture/decision.md`, `remove_label` is the write
//! half of [`TrackerAction::RejectUntrustedReadyIssue`]: once H1
//! (#155, `check_label_actor`) flags an untrusted `agent:ready`
//! actor, Execute peels the label off so the next cycle does not
//! re-fire the same reject action. The trait docstring at
//! `src/application/port/tracker.rs` documents the idempotency
//! contract:
//!
//! - label present -> remove it.
//! - label already absent (404) -> success (no-op).
//!
//! Per the failure-semantics table in `tracker.md`,
//! `tracker_actions` are best-effort: an `Err` here is logged by
//! Execute and the next cycle re-tries, so the load-bearing property
//! for these tests is that the success / 404 / 5xx classifications
//! are correct.
//!
//! These tests pin the contract from the adapter caller's
//! perspective:
//!
//! 1. label present -> 200 -> Ok, exactly one DELETE to the
//!    percent-encoded label path.
//! 2. label already absent -> 404 -> Ok, exactly one DELETE (no
//!    client-side retry on 4xx).
//! 3. 5xx -> Err with adapter-flavoured context so triage can
//!    localise the failing issue + label, plus retries fire so the
//!    request stack's retry-on-5xx behaviour stays pinned.
//!
//! The label fixture is `agent:ready` because that is the
//! production label `RejectUntrustedReadyIssue` operates on. The
//! path matcher accepts either the percent-encoded form
//! (`agent%3Aready`, produced by `octocrab`'s current
//! `utf8_percent_encode(label, NON_ALPHANUMERIC)`) or the decoded
//! form (`agent:ready`, valid in a URL path segment per RFC 3986
//! and accepted by GitHub) — `:` is not a reserved character in
//! path segments, so a refactor that switches `octocrab` to a
//! looser encoding (e.g. `PATH_SEGMENT`) is harmless and must not
//! flag here. What the tests do pin is that the call lands on the
//! right `issues/{n}/labels/{label}` path with the production
//! label name in some valid form; an encoding regression that
//! dropped the `agent` prefix or hit the wrong issue would still
//! fail to match and surface as `Err`.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use cupola::adapter::outbound::github::GithubTracker;
use cupola::application::port::tracker::Tracker;

use octocrab::Octocrab;
use wiremock::matchers::{method, path_regex};
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const OWNER: &str = "example-org";
const REPO: &str = "example-repo";
const LABEL: &str = "agent:ready";

/// Build a `path_regex` matcher that accepts both percent-encoded
/// (`agent%3Aready`) and decoded (`agent:ready`) forms of [`LABEL`]
/// in the URL path. `:` is allowed unencoded in a URL path segment
/// (RFC 3986), so pinning one form would make the test brittle to
/// harmless `octocrab` URL-encoding changes without buying any real
/// regression coverage. What stays load-bearing is the rest of the
/// path: a regression that hit the wrong issue, dropped the `labels/`
/// segment, or mangled the `agent` prefix would still fail to match
/// and surface as `Err`.
fn delete_label_path_regex(issue_number: u64) -> String {
    format!(r"^/repos/{OWNER}/{REPO}/issues/{issue_number}/labels/agent(:|%3A)ready$")
}

fn octocrab_for(server: &MockServer) -> Result<Octocrab, octocrab::Error> {
    Octocrab::builder().base_uri(server.uri())?.build()
}

/// Counts how many times an inner `ResponseTemplate` is invoked. Lets
/// each test assert how many DELETEs fired — success-path and 404
/// tests pin the count at exactly 1 (octocrab does not retry 2xx or
/// 4xx, so any regression that started retrying on a 200 or 404 would
/// surface as a non-1 count), and the 5xx test pins `count >= 2` to
/// verify that the failure path actually retries (without coupling to
/// octocrab's specific retry count, which is a library-internal
/// detail). Mirrors the helper in `tests/github_close_pr.rs`.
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

/// Body GitHub returns on a successful label removal: a JSON array
/// of the issue's remaining labels. The adapter discards the body —
/// callers only need the success signal — but the mock has to return
/// a shape `octocrab` can deserialise into `Vec<Label>`, otherwise
/// the call would surface as `Err` even though the HTTP status was
/// 200 and mask a genuine regression.
fn remaining_labels_body() -> serde_json::Value {
    serde_json::json!([
        {
            "id": 1,
            "node_id": "MDU6TGFiZWwx",
            "url": "https://api.github.com/repos/example-org/example-repo/labels/kind:bug",
            "name": "kind:bug",
            "color": "d73a4a",
            "default": false,
            "description": null
        }
    ])
}

/// Primary verification: removing a present label DELETEs the
/// GitHub labels endpoint at the right path and returns `Ok(())` on
/// a 200.
///
/// The `path_regex` match is the load-bearing assertion: it accepts
/// `agent:ready` in either encoded or decoded form (see
/// [`delete_label_path_regex`]'s doc) but pins the rest of the
/// path, so a regression that hit the wrong issue or dropped the
/// `labels/` segment would still fail. The success body is a
/// real-shape `Vec<Label>` JSON so `octocrab`'s deserialiser does
/// not produce a deserialisation `Err` and mask the success path.
#[tokio::test]
async fn remove_label_deletes_label_and_returns_ok_on_200() -> TestResult {
    let server = MockServer::start().await;
    let issue_number: u64 = 7;

    let delete_calls = Arc::new(AtomicUsize::new(0));
    Mock::given(method("DELETE"))
        .and(path_regex(delete_label_path_regex(issue_number)))
        .respond_with(CountingResponse {
            count: delete_calls.clone(),
            template: ResponseTemplate::new(200).set_body_json(remaining_labels_body()),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    tracker.remove_label(issue_number, LABEL).await?;

    assert_eq!(
        delete_calls.load(Ordering::SeqCst),
        1,
        "exactly one DELETE on the issue's label path is expected on success",
    );

    Ok(())
}

/// 404 idempotency verification: a missing label surfaces as
/// `Ok(())` because the trait docstring requires `remove_label` to
/// be idempotent ("Adapters should treat 'label not present' as
/// success"). The 404 covers two harmless cases — a prior cycle
/// already removed the label, or the issue never had that label.
/// Returning `Err` would re-fire `RejectUntrustedReadyIssue`'s
/// best-effort warning every cycle indefinitely for the same issue,
/// which is precisely the H2 gap this implementation closes.
///
/// Octocrab does not retry 4xx, so the exact-1 DELETE count guards
/// against a regression that started looping on the 404 (the same
/// guard shape `tests/github_close_pr.rs` applies to its 404 test).
#[tokio::test]
async fn remove_label_is_idempotent_when_label_is_already_absent() -> TestResult {
    let server = MockServer::start().await;
    let issue_number: u64 = 7;

    let delete_calls = Arc::new(AtomicUsize::new(0));
    Mock::given(method("DELETE"))
        .and(path_regex(delete_label_path_regex(issue_number)))
        .respond_with(CountingResponse {
            count: delete_calls.clone(),
            template: ResponseTemplate::new(404).set_body_json(serde_json::json!({
                "message": "Label does not exist",
                "documentation_url":
                    "https://docs.github.com/rest/issues/labels#remove-a-label-from-an-issue",
                "status": "404"
            })),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let outcome = tracker.remove_label(issue_number, LABEL).await;
    assert!(
        outcome.is_ok(),
        "404 from GitHub must surface as Ok per the idempotent-removal contract; got: {:?}",
        outcome.err(),
    );

    assert_eq!(
        delete_calls.load(Ordering::SeqCst),
        1,
        "404 must not be retried (octocrab does not retry 4xx); saw {} DELETE(s)",
        delete_calls.load(Ordering::SeqCst),
    );

    Ok(())
}

/// Error-propagation verification: a 5xx from GitHub must surface
/// as `Err` with adapter-flavoured context, so an operator reading
/// `cupola logs` can localise the failing issue + label rather than
/// seeing a generic GitHub error string. Per the failure-semantics
/// table in `tracker.md`, `tracker_actions` are best-effort, so the
/// caller (Execute) logs the failure and the next cycle re-tries —
/// but the `Err` itself must carry enough context for triage.
///
/// The `>= 2` retry assertion intentionally avoids coupling to
/// `octocrab`'s middleware retry count (a library-internal detail).
/// A regression that disabled retry-on-5xx altogether would drop
/// the count to 1 and surface here. `tests/github_close_pr.rs` uses
/// the same shape for the same reason.
#[tokio::test]
async fn remove_label_propagates_5xx_from_github_with_context() -> TestResult {
    let server = MockServer::start().await;
    let issue_number: u64 = 7;

    let delete_calls = Arc::new(AtomicUsize::new(0));
    Mock::given(method("DELETE"))
        .and(path_regex(delete_label_path_regex(issue_number)))
        .respond_with(CountingResponse {
            count: delete_calls.clone(),
            template: ResponseTemplate::new(503).set_body_json(serde_json::json!({
                "message": "Server is overloaded",
                "documentation_url":
                    "https://docs.github.com/rest/issues/labels#remove-a-label-from-an-issue",
                "status": "503"
            })),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let outcome = tracker.remove_label(issue_number, LABEL).await;

    let err = match outcome {
        Ok(()) => panic!("5xx from GitHub must surface as Err"),
        Err(err) => err,
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains(&issue_number.to_string()),
        "error message must reference the failing issue number for triage; got: {msg}",
    );
    assert!(
        msg.contains(LABEL),
        "error message must reference the failing label for triage; got: {msg}",
    );
    let calls = delete_calls.load(Ordering::SeqCst);
    assert!(
        calls >= 2,
        "on a 5xx, the request stack must retry at least once before surfacing \
         the error — saw {calls} DELETE(s). The exact retry count is owned by \
         `octocrab`'s middleware and intentionally not pinned here, but a \
         regression that disabled retry-on-5xx would drop the count to 1",
    );

    Ok(())
}
