//! Adapter test for `GithubTracker::reply_and_resolve_thread` (T7.4).
//!
//! Per `docs/architecture/tracker.md`, `reply_and_resolve_thread` posts a
//! reply to one review thread and, when `resolved` is true, marks the
//! thread resolved. The adapter test below mocks GitHub's `/graphql`
//! endpoint and dispatches on the mutation name embedded in the GraphQL
//! `query` field, so both halves of the call surface as observable
//! behaviour:
//!
//! 1. an `addPullRequestReviewThreadReply` mutation is posted with the
//!    `threadId` and `body` variables the caller supplied
//! 2. when `resolved=true`, a follow-up `resolveReviewThread` mutation
//!    is posted with the same `threadId`
//! 3. when `resolved=false`, the resolve mutation MUST NOT fire — sending
//!    it anyway would make the PR look "addressed" to reviewers when the
//!    fixing run only delivered a reply, exactly the regression the
//!    reply/resolve split is here to prevent
//!
//! Wiremock dispatches on body content (not mount order), so this test
//! is robust to reply/resolve ordering changes inside the adapter as
//! long as both calls actually fire.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use cupola::adapter::outbound::github::GithubTracker;
use cupola::application::port::tracker::Tracker;

use octocrab::Octocrab;
use serde_json::{Value, json};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const OWNER: &str = "example-org";
const REPO: &str = "example-repo";
const PR_NUMBER: u64 = 42;
const THREAD_ID: &str = "PRT_kwDOABCDEF";
const REPLY_BODY: &str = "Addressed in the latest fix run.";

fn octocrab_for(server: &MockServer) -> Result<Octocrab, octocrab::Error> {
    Octocrab::builder().base_uri(server.uri())?.build()
}

/// Mutation-aware GraphQL responder. Looks at the GraphQL `query`
/// string posted to `/graphql` and routes to the matching response
/// (`addPullRequestReviewThreadReply` for the reply mutation,
/// `resolveReviewThread` for the resolve mutation), counting hits per
/// mutation so the test can assert "the reply fired exactly once" or
/// "the resolve fired exactly zero times" rather than just "the last
/// response survived".
struct MutationResponder {
    reply_count: Arc<AtomicUsize>,
    resolve_count: Arc<AtomicUsize>,
    last_reply_variables: Arc<std::sync::Mutex<Option<Value>>>,
    last_resolve_variables: Arc<std::sync::Mutex<Option<Value>>>,
}

impl Respond for MutationResponder {
    fn respond(&self, req: &Request) -> ResponseTemplate {
        let body: Value = match serde_json::from_slice(&req.body) {
            Ok(v) => v,
            Err(_) => {
                return ResponseTemplate::new(400)
                    .set_body_string("test responder: malformed JSON request body");
            }
        };
        let query = body["query"].as_str().unwrap_or("");
        if query.contains("addPullRequestReviewThreadReply") {
            self.reply_count.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut guard) = self.last_reply_variables.lock() {
                *guard = Some(body["variables"].clone());
            }
            return ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "addPullRequestReviewThreadReply": {
                        "comment": { "id": "IC_kwDOREPLY" }
                    }
                }
            }));
        }
        if query.contains("resolveReviewThread") {
            self.resolve_count.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut guard) = self.last_resolve_variables.lock() {
                *guard = Some(body["variables"].clone());
            }
            return ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "resolveReviewThread": {
                        "thread": { "id": THREAD_ID, "isResolved": true }
                    }
                }
            }));
        }
        ResponseTemplate::new(500).set_body_string(format!(
            "test responder: unrecognised GraphQL query: {query}"
        ))
    }
}

/// Snapshot the variables a captured mutation was last invoked with.
/// Returns `Err` if the test mutex has been poisoned (which would
/// indicate an earlier panic inside `respond`); the test then fails
/// with a clear message rather than tripping the project's
/// `expect_used` lint at the call site.
fn captured_variables(slot: &std::sync::Mutex<Option<Value>>) -> Result<Value, String> {
    let guard = slot
        .lock()
        .map_err(|_| "captured-variables mutex poisoned".to_string())?;
    guard
        .clone()
        .ok_or_else(|| "mutation variables were not captured".to_string())
}

fn fresh_responder() -> MutationResponder {
    MutationResponder {
        reply_count: Arc::new(AtomicUsize::new(0)),
        resolve_count: Arc::new(AtomicUsize::new(0)),
        last_reply_variables: Arc::new(std::sync::Mutex::new(None)),
        last_resolve_variables: Arc::new(std::sync::Mutex::new(None)),
    }
}

/// Primary verification: with `resolved=true`, the adapter posts both
/// the reply mutation and the resolve mutation, each carrying the
/// caller-supplied `threadId` (and the reply mutation also carrying the
/// reply `body`). Asserting on the GraphQL variables — not just the call
/// counts — catches a regression that fired the right number of
/// mutations but with the wrong identifiers.
#[tokio::test]
async fn reply_and_resolve_thread_posts_reply_and_resolve_when_resolved_is_true() -> TestResult {
    let server = MockServer::start().await;
    let responder = fresh_responder();
    let reply_count = responder.reply_count.clone();
    let resolve_count = responder.resolve_count.clone();
    let last_reply_variables = responder.last_reply_variables.clone();
    let last_resolve_variables = responder.last_resolve_variables.clone();

    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(responder)
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);
    tracker
        .reply_and_resolve_thread(PR_NUMBER, THREAD_ID, REPLY_BODY, true)
        .await?;

    assert_eq!(
        reply_count.load(Ordering::SeqCst),
        1,
        "reply mutation must fire exactly once",
    );
    assert_eq!(
        resolve_count.load(Ordering::SeqCst),
        1,
        "resolve mutation must fire exactly once when resolved=true",
    );

    let reply_vars = captured_variables(&last_reply_variables)?;
    assert_eq!(reply_vars["threadId"].as_str(), Some(THREAD_ID));
    assert_eq!(reply_vars["body"].as_str(), Some(REPLY_BODY));

    let resolve_vars = captured_variables(&last_resolve_variables)?;
    assert_eq!(resolve_vars["threadId"].as_str(), Some(THREAD_ID));

    Ok(())
}

/// When `resolved=false`, the reply still fires but the resolve
/// mutation MUST NOT be sent. Otherwise reviewers would see threads
/// auto-marked resolved on a fixing run that only delivered a reply
/// — silencing further review without the agent having committed to
/// "this is fully addressed".
#[tokio::test]
async fn reply_and_resolve_thread_skips_resolve_when_resolved_is_false() -> TestResult {
    let server = MockServer::start().await;
    let responder = fresh_responder();
    let reply_count = responder.reply_count.clone();
    let resolve_count = responder.resolve_count.clone();

    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(responder)
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);
    tracker
        .reply_and_resolve_thread(PR_NUMBER, THREAD_ID, REPLY_BODY, false)
        .await?;

    assert_eq!(
        reply_count.load(Ordering::SeqCst),
        1,
        "reply mutation must fire exactly once when resolved=false",
    );
    assert_eq!(
        resolve_count.load(Ordering::SeqCst),
        0,
        "resolve mutation MUST NOT fire when resolved=false; \
         sending it anyway would silently mark the thread addressed \
         without an agent commitment",
    );

    Ok(())
}

/// A GraphQL `errors` response on the reply mutation must surface as
/// `Err`, not be silently treated as success. Per the failure-semantics
/// table in `docs/architecture/tracker.md`, a failed reply leaves only
/// that thread pending — but we must still propagate the error so the
/// caller can decide whether to log-and-continue or short-circuit the
/// chain. Returning `Ok(())` here would corrupt that contract.
#[tokio::test]
async fn reply_and_resolve_thread_errors_on_graphql_errors_response() -> TestResult {
    let server = MockServer::start().await;
    let body = json!({
        "errors": [
            { "message": "Could not resolve to a node with the global id of 'PRT_bogus'." }
        ]
    });
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(body))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);
    let result = tracker
        .reply_and_resolve_thread(PR_NUMBER, THREAD_ID, REPLY_BODY, true)
        .await;

    let err = match result {
        Ok(()) => panic!(
            "GraphQL errors on the reply mutation must surface as Err so the \
             caller does not record a forged successful reply"
        ),
        Err(e) => e,
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains("Could not resolve to a node"),
        "error must carry the GraphQL message so the operator can diagnose it; \
         got: {msg}",
    );

    Ok(())
}
