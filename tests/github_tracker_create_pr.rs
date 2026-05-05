//! Adapter tests for `GithubTracker::create_or_find_pr` (T6.2 + T6.3).
//!
//! Per `docs/architecture/tracker.md`:
//!
//! 1. search for open PRs on `req.head`
//! 2. if found, return the existing PR number
//! 3. otherwise create and return the new PR
//! 4. if create races and the backend returns an "already exists" 422,
//!    re-query the open PR on `req.head` and return that PR number
//!
//! T6.2 pins (1)+(2) on the existing-PR side and (1)+(3) on the create
//! side. T6.3 pins (4): a duplicate-create race must recover the racing
//! PR's number via re-query rather than failing the post-processing chain
//! (`docs/architecture/decision.md` guarantees `CreatePr` may re-fire after
//! a crash before persistence and must stay idempotent on head branch).
//!
//! These tests use `wiremock` to mock GitHub's REST endpoints and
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
const DUPLICATE_PR_422_FIXTURE: &str = include_str!("fixtures/github/duplicate_pr_422.json");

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

/// T6.3 primary verification: another caller raced ahead between our
/// initial empty list and our create POST, so GitHub responds 422 with the
/// duplicate-PR error shape. The adapter must re-query the open PR on
/// `req.head` and return that racing PR's number rather than failing.
///
/// Without this branch, `CreatePr` re-firing after a crash before the
/// `pr_number` persistence step (the case `docs/architecture/decision.md`
/// explicitly admits) would surface as a hard 422 and break the
/// post-processing chain.
///
/// The mock server registers two GET responders for the same head-filter
/// query. Wiremock breaks priority ties by insertion order — the
/// first-mounted mock wins — so the empty-array responder is mounted
/// first with `up_to_n_times(1)` to satisfy the initial pre-create
/// lookup, and the duplicate-returning responder is mounted second to
/// take over for the post-422 re-query once the empty mock exhausts.
#[tokio::test]
async fn create_or_find_pr_requeries_when_create_returns_duplicate_422_race() -> TestResult {
    let server = MockServer::start().await;
    let head = "cupola/issue-7/design";
    let title = "feat(T6.3): create design PR";
    let body = "Body goes here.";

    // Registered first (highest tie-break priority): the initial
    // pre-create empty lookup. Bounded to one match so subsequent calls
    // fall through to the duplicate-returning mock below.
    let initial_list_calls = Arc::new(AtomicUsize::new(0));
    Mock::given(method("GET"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls")))
        .and(query_param("state", "open"))
        .and(query_param("head", format!("{OWNER}:{head}")))
        .respond_with(CountingResponse {
            count: initial_list_calls.clone(),
            template: ResponseTemplate::new(200).set_body_json(serde_json::json!([])),
        })
        .up_to_n_times(1)
        .mount(&server)
        .await;

    // Registered second (lower tie-break priority): the post-422
    // re-query response. Only matched once the empty mock above has
    // exhausted its `up_to_n_times`.
    let requery_calls = Arc::new(AtomicUsize::new(0));
    let list_existing_body: serde_json::Value = serde_json::from_str(LIST_PULLS_EXISTING_FIXTURE)?;
    Mock::given(method("GET"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls")))
        .and(query_param("state", "open"))
        .and(query_param("head", format!("{OWNER}:{head}")))
        .respond_with(CountingResponse {
            count: requery_calls.clone(),
            template: ResponseTemplate::new(200).set_body_json(list_existing_body),
        })
        .mount(&server)
        .await;

    let create_calls = Arc::new(AtomicUsize::new(0));
    let duplicate_body: serde_json::Value = serde_json::from_str(DUPLICATE_PR_422_FIXTURE)?;
    Mock::given(method("POST"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls")))
        .respond_with(CountingResponse {
            count: create_calls.clone(),
            template: ResponseTemplate::new(422).set_body_json(duplicate_body),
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

    assert_eq!(
        pr_number, 77,
        "duplicate-create race must recover the racing PR number via re-query"
    );
    assert_eq!(
        initial_list_calls.load(Ordering::SeqCst),
        1,
        "the pre-create list-by-head must run exactly once",
    );
    assert_eq!(
        create_calls.load(Ordering::SeqCst),
        1,
        "create must be attempted exactly once before the race recovery kicks in",
    );
    assert_eq!(
        requery_calls.load(Ordering::SeqCst),
        1,
        "after the 422, the adapter must re-query open PRs on head exactly once",
    );

    Ok(())
}

/// S3 spike: anomalous re-query path. The duplicate-422 branch is
/// idempotent on the assumption that the racing PR is still open by the
/// time the adapter re-queries open PRs on `req.head`. If GitHub returns
/// 422 "already exists" but the follow-up list returns no open PR
/// (the racing PR was already closed in the milliseconds between, or
/// GitHub is in an inconsistent state), the adapter must surface `Err`
/// with a message that names the head branch — silently returning a
/// stale or forged PR number would corrupt `process_runs.pr_number`.
///
/// Without this test the empty-re-query `ok_or_else` arm of
/// `create_or_find_pr` is unreachable from the existing happy / race /
/// non-duplicate suite, so a refactor that broke the message or
/// downgraded the failure into a silent `Ok` would not be caught.
#[tokio::test]
async fn create_or_find_pr_errors_when_duplicate_422_is_followed_by_empty_requery() -> TestResult {
    let server = MockServer::start().await;
    let head = "cupola/issue-7/design";

    // Both the pre-create lookup and the post-422 re-query return
    // empty arrays. wiremock matches any GET on this path so a single
    // mount handles both list calls.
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
    let duplicate_body: serde_json::Value = serde_json::from_str(DUPLICATE_PR_422_FIXTURE)?;
    Mock::given(method("POST"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls")))
        .respond_with(CountingResponse {
            count: create_calls.clone(),
            template: ResponseTemplate::new(422).set_body_json(duplicate_body),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let outcome = tracker
        .create_or_find_pr(CreatePrRequest {
            head: head.to_string(),
            base: "main".to_string(),
            title: "feat(S3): create design PR".to_string(),
            body: "Body goes here.".to_string(),
            strip_close_keywords: false,
        })
        .await;

    let err = match outcome {
        Ok(n) => {
            return Err(
                format!("expected Err on duplicate-422 + empty re-query, got Ok({n})").into(),
            );
        }
        Err(err) => err,
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains(head),
        "error message must name the head branch for operator triage; got: {msg}",
    );
    assert!(
        msg.to_ascii_lowercase().contains("duplicate") || msg.to_ascii_lowercase().contains("422"),
        "error message must reference the duplicate-422 origin so the failure \
         mode is unambiguous; got: {msg}",
    );
    assert_eq!(
        list_calls.load(Ordering::SeqCst),
        2,
        "exactly two list-by-head calls expected: one pre-create, one post-422 re-query",
    );
    assert_eq!(
        create_calls.load(Ordering::SeqCst),
        1,
        "create must be attempted exactly once before the empty re-query surfaces Err",
    );

    Ok(())
}

/// Negative companion to the T6.3 race test: a non-duplicate 422 (for
/// example, an invalid base ref) must surface as `Err`. The duplicate
/// branch is the only safe place to swallow a 422 response — generic
/// validation failures must keep failing the post-processing chain so
/// they show up in logs instead of silently returning a stale PR number.
#[tokio::test]
async fn create_or_find_pr_propagates_non_duplicate_422_errors() -> TestResult {
    let server = MockServer::start().await;
    let head = "cupola/issue-7/design";

    Mock::given(method("GET"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls")))
        .and(query_param("state", "open"))
        .and(query_param("head", format!("{OWNER}:{head}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!([])))
        .mount(&server)
        .await;

    Mock::given(method("POST"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls")))
        .respond_with(ResponseTemplate::new(422).set_body_json(serde_json::json!({
            "message": "Validation Failed",
            "errors": [
                {
                    "resource": "PullRequest",
                    "code": "invalid",
                    "field": "base",
                    "message": "Base branch is invalid"
                }
            ],
            "documentation_url": "https://docs.github.com/rest/pulls/pulls#create-a-pull-request",
            "status": "422"
        })))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let outcome = tracker
        .create_or_find_pr(CreatePrRequest {
            head: head.to_string(),
            base: "main".to_string(),
            title: "feat(T6.3): create design PR".to_string(),
            body: "Body goes here.".to_string(),
            strip_close_keywords: false,
        })
        .await;

    assert!(
        outcome.is_err(),
        "non-duplicate 422 must surface as Err so post-processing fails fast",
    );

    Ok(())
}
