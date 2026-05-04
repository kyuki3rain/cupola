//! Adapter tests for `GithubTracker::create_or_find_pr` (T6.2).
//!
//! Primary verification per `docs/tasks.md`:
//!
//! - T6.2 (`Adapter` test with mocked tracker transport): the tracker creates
//!   a PR when no open PR exists on `req.head`, and returns the existing PR
//!   number when one does. The duplicate-create race (`T6.3`) is intentionally
//!   out of scope here.
//!
//! Per `docs/architecture/tracker.md`:
//!
//! 1. search for open PRs on `req.head`
//! 2. if found, return the existing PR number
//! 3. otherwise create and return the new PR
//!
//! These tests pin (1)+(2) on the existing-PR side and (1)+(3) on the
//! create side. They use `wiremock` to mock GitHub's REST endpoints and
//! `octocrab` configured against the mock server's base URI, mirroring the
//! shape of `tests/github_tracker.rs`.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use cupola::adapter::outbound::github::GithubTracker;
use cupola::application::port::tracker::Tracker;
use cupola::domain::tracker::CreatePrRequest;

use octocrab::Octocrab;
use wiremock::matchers::{body_json, method, path, query_param};
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const OWNER: &str = "example-org";
const REPO: &str = "example-repo";

const LIST_PULLS_EXISTING_FIXTURE: &str = include_str!("fixtures/github/list_pulls_existing.json");
const CREATED_PR_FIXTURE: &str = include_str!("fixtures/github/created_pr.json");

fn octocrab_for(server: &MockServer) -> Result<Octocrab, octocrab::Error> {
    Octocrab::builder().base_uri(server.uri())?.build()
}

/// Counts how many times an inner `ResponseTemplate` is invoked. Lets the
/// create-path test assert that the POST happened exactly once after the
/// list returned empty, and that the existing-PR test never posts at all
/// (the latter is enforced by the absence of a POST mount, but counting the
/// list response keeps the assertion symmetric).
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

/// Idempotency primary path: an open PR already exists on `req.head`, so
/// `create_or_find_pr` returns its number without hitting the create endpoint.
///
/// The mock server has no `POST /repos/.../pulls` mount installed; if the
/// adapter ever falls through to a create call after the list returns a
/// non-empty page, `wiremock` returns a 404 from the unmatched route and the
/// adapter call surfaces as `Err`, failing the assertion below.
#[tokio::test]
async fn create_or_find_pr_returns_existing_open_pr_number_for_head_branch() -> TestResult {
    let server = MockServer::start().await;
    let head = "cupola/issue-7/design";

    let list_calls = Arc::new(AtomicUsize::new(0));
    let list_body: serde_json::Value = serde_json::from_str(LIST_PULLS_EXISTING_FIXTURE)?;
    Mock::given(method("GET"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls")))
        .and(query_param("state", "open"))
        .and(query_param("head", format!("{OWNER}:{head}")))
        .respond_with(CountingResponse {
            count: list_calls.clone(),
            template: ResponseTemplate::new(200).set_body_json(list_body),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let pr_number = tracker
        .create_or_find_pr(CreatePrRequest {
            head: head.to_string(),
            base: "main".to_string(),
            title: "should-be-ignored title".to_string(),
            body: "should-be-ignored body".to_string(),
            strip_close_keywords: false,
        })
        .await?;

    assert_eq!(
        pr_number, 77,
        "existing open PR on head must be returned as-is (no second create call)"
    );
    assert_eq!(
        list_calls.load(Ordering::SeqCst),
        1,
        "exactly one list-by-head call is expected"
    );

    Ok(())
}

/// Create-path primary verification: no open PR exists on `req.head`, so the
/// adapter posts a create request and returns the new PR number. The list
/// response is mocked as an empty array so the search-then-create branch
/// fires.
#[tokio::test]
async fn create_or_find_pr_posts_create_when_no_open_pr_exists() -> TestResult {
    let server = MockServer::start().await;
    let head = "cupola/issue-9/design";
    let title = "feat(T6.2): create design PR";
    let body = "Body goes here.";

    let list_calls = Arc::new(AtomicUsize::new(0));
    Mock::given(method("GET"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls")))
        .and(query_param("state", "open"))
        .and(query_param("head", format!("{OWNER}:{head}")))
        .respond_with(CountingResponse {
            count: list_calls.clone(),
            template: ResponseTemplate::new(200).set_body_json(serde_json::json!([])),
        })
        .mount(&server)
        .await;

    let create_calls = Arc::new(AtomicUsize::new(0));
    let created_body: serde_json::Value = serde_json::from_str(CREATED_PR_FIXTURE)?;
    Mock::given(method("POST"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls")))
        .and(body_json(serde_json::json!({
            "title": title,
            "head": head,
            "base": "main",
            "body": body,
        })))
        .respond_with(CountingResponse {
            count: create_calls.clone(),
            template: ResponseTemplate::new(201).set_body_json(created_body),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let pr_number = tracker
        .create_or_find_pr(CreatePrRequest {
            head: head.to_string(),
            base: "main".to_string(),
            title: title.to_string(),
            body: body.to_string(),
            strip_close_keywords: false,
        })
        .await?;

    assert_eq!(pr_number, 91, "create must return the new PR number");
    assert_eq!(
        list_calls.load(Ordering::SeqCst),
        1,
        "list-by-head must be called once before deciding to create"
    );
    assert_eq!(
        create_calls.load(Ordering::SeqCst),
        1,
        "create must be called exactly once when list returns empty"
    );

    Ok(())
}

/// `strip_close_keywords = true` must remove GitHub auto-close references
/// (e.g. `Closes #42`) from the body posted to the create endpoint. This is
/// the design-PR ownership rule from `docs/architecture/tracker.md`: merging
/// a design PR must not auto-close the parent issue, because the issue
/// lifecycle is owned by cupola, not by the design PR merge.
#[tokio::test]
async fn create_or_find_pr_strips_close_keywords_from_body_when_flag_is_set() -> TestResult {
    let server = MockServer::start().await;
    let head = "cupola/issue-9/design";
    let title = "feat(T6.2): create design PR";

    Mock::given(method("GET"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls")))
        .and(query_param("state", "open"))
        .and(query_param("head", format!("{OWNER}:{head}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!([])))
        .mount(&server)
        .await;

    // The body matcher is the load-bearing assertion: if the adapter posts a
    // body that still carries the `Closes #42` reference, this mock will not
    // match and `wiremock` will respond with a 404, causing
    // `create_or_find_pr` to return `Err` and fail the test.
    let create_calls = Arc::new(AtomicUsize::new(0));
    let created_body: serde_json::Value = serde_json::from_str(CREATED_PR_FIXTURE)?;
    Mock::given(method("POST"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls")))
        .and(body_json(serde_json::json!({
            "title": title,
            "head": head,
            "base": "main",
            "body": "Design overview.\n\n\n\nDetails follow.",
        })))
        .respond_with(CountingResponse {
            count: create_calls.clone(),
            template: ResponseTemplate::new(201).set_body_json(created_body),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let pr_number = tracker
        .create_or_find_pr(CreatePrRequest {
            head: head.to_string(),
            base: "main".to_string(),
            title: title.to_string(),
            body: "Design overview.\n\nCloses #42\n\nDetails follow.".to_string(),
            strip_close_keywords: true,
        })
        .await?;

    assert_eq!(pr_number, 91);
    assert_eq!(
        create_calls.load(Ordering::SeqCst),
        1,
        "create must be called once with the stripped body"
    );

    Ok(())
}
