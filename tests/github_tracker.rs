//! Adapter tests for `GithubTracker::list_open_issues`.
//!
//! Mocks GitHub's `GET /repos/{owner}/{repo}/issues` with `wiremock` and asserts
//! that the adapter:
//!
//! - filters out items that carry a `pull_request` link (GitHub's REST API
//!   returns PRs from the issues endpoint, so this is the load-bearing
//!   behaviour for T2.2)
//! - maps remaining issues into tracker-neutral `OpenIssueRecord`s, including
//!   the `weight:*` and `agent:ready` labels the rest of the polling loop
//!   relies on.

use cupola::adapter::outbound::github::GithubTracker;
use cupola::application::port::tracker::Tracker;
use cupola::domain::task_weight::TaskWeight;

use octocrab::Octocrab;
use wiremock::matchers::{method, path, query_param};
use wiremock::{Mock, MockServer, ResponseTemplate};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const OWNER: &str = "example-org";
const REPO: &str = "example-repo";

const MIXED_ISSUES_FIXTURE: &str = include_str!("fixtures/github/list_open_issues_mixed.json");

async fn setup_list_open_issues_mock(server: &MockServer, body: &str) -> TestResult {
    let json: serde_json::Value = serde_json::from_str(body)?;
    Mock::given(method("GET"))
        .and(path(format!("/repos/{OWNER}/{REPO}/issues")))
        .and(query_param("state", "open"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json))
        .mount(server)
        .await;
    Ok(())
}

fn octocrab_for(server: &MockServer) -> Result<Octocrab, octocrab::Error> {
    Octocrab::builder().base_uri(server.uri())?.build()
}

#[tokio::test]
async fn list_open_issues_filters_pull_requests_and_maps_labels() -> TestResult {
    let server = MockServer::start().await;
    setup_list_open_issues_mock(&server, MIXED_ISSUES_FIXTURE).await?;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let issues = tracker.list_open_issues().await?;

    let numbers: Vec<u64> = issues.iter().map(|i| i.issue_number).collect();
    assert_eq!(
        numbers,
        vec![42, 44],
        "PR #43 must be filtered out; only the two issues should remain",
    );

    let ready = issues
        .iter()
        .find(|i| i.issue_number == 42)
        .ok_or("issue 42 missing")?;
    assert_eq!(ready.title, "T2.2 GitHub list_open_issues adapter");
    assert!(
        ready.has_ready_label,
        "issue 42 carries `agent:ready`, so has_ready_label must be true",
    );
    assert_eq!(ready.weight, Some(TaskWeight::Medium));
    assert!(ready.labels.iter().any(|l| l == "agent:ready"));
    assert!(ready.labels.iter().any(|l| l == "weight:medium"));

    let heavy = issues
        .iter()
        .find(|i| i.issue_number == 44)
        .ok_or("issue 44 missing")?;
    assert!(
        !heavy.has_ready_label,
        "issue 44 has no `agent:ready` label; has_ready_label must be false",
    );
    assert_eq!(heavy.weight, Some(TaskWeight::Heavy));
    assert_eq!(heavy.body, "");

    Ok(())
}
