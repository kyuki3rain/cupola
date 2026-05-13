//! Adapter tests for `GithubTracker::fetch_ci_failure_details`
//! (issue #160 / gap analysis A-AR.2).
//!
//! Per the trait docstring at `src/application/port/tracker.rs`,
//! `fetch_ci_failure_details` is the live-data half of the `*Fix`
//! skill's input contract: when a fix spawn carries
//! `FixingCause::CiFailure`, the cycle dispatcher invokes this method
//! to populate `ci_errors.txt` with the failing check runs on the
//! PR's head commit. The two load-bearing properties this file pins:
//!
//! 1. **Conclusion filter** — only `failure`, `timed_out`, `cancelled`,
//!    `action_required` conclusions surface; `success` / `neutral` /
//!    `skipped` runs and runs still in progress (`conclusion: null`)
//!    must not leak into the output. A regression that surfaced
//!    successful runs would put the agent into the position of
//!    "fixing" a CI step that already passed.
//!
//! 2. **Output payload propagation** — `name`, `conclusion`,
//!    `output.summary`, `output.text` from the GitHub response all
//!    flow into the returned [`CiErrorEntry`]. Empty / missing
//!    `output.summary` and `output.text` map to `None` so the writer
//!    can skip those section headers (per the per-skill format).

use cupola::adapter::outbound::github::GithubTracker;
use cupola::application::port::tracker::Tracker;

use octocrab::Octocrab;
use serde_json::json;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const OWNER: &str = "example-org";
const REPO: &str = "example-repo";
const PR_NUMBER: u64 = 91;
const HEAD_SHA: &str = "headsha000000000000000000000000000000091";

fn octocrab_for(server: &MockServer) -> Result<Octocrab, octocrab::Error> {
    Octocrab::builder().base_uri(server.uri())?.build()
}

/// Minimal PR-get response carrying just enough to populate
/// `octocrab::models::pulls::PullRequest::head.sha`. The adapter
/// only reads the head SHA from this response; every other field is
/// noise the deserialiser still has to accept.
fn pr_get_body() -> serde_json::Value {
    json!({
        "url": format!("https://api.github.com/repos/{OWNER}/{REPO}/pulls/{PR_NUMBER}"),
        "id": 70091,
        "node_id": "PR_kw91",
        "html_url": format!("https://github.com/{OWNER}/{REPO}/pull/{PR_NUMBER}"),
        "diff_url": format!("https://github.com/{OWNER}/{REPO}/pull/{PR_NUMBER}.diff"),
        "patch_url": format!("https://github.com/{OWNER}/{REPO}/pull/{PR_NUMBER}.patch"),
        "issue_url": format!("https://api.github.com/repos/{OWNER}/{REPO}/issues/{PR_NUMBER}"),
        "number": PR_NUMBER,
        "state": "open",
        "locked": false,
        "maintainer_can_modify": false,
        "title": "feat: x",
        "user": null,
        "body": null,
        "labels": [],
        "milestone": null,
        "active_lock_reason": null,
        "created_at": "2026-05-04T12:00:00Z",
        "updated_at": "2026-05-04T12:00:00Z",
        "closed_at": null,
        "mergeable": null,
        "mergeable_state": null,
        "merged": false,
        "merged_at": null,
        "merged_by": null,
        "merge_commit_sha": null,
        "assignee": null,
        "assignees": [],
        "requested_reviewers": [],
        "requested_teams": [],
        "head": {
            "label": format!("{OWNER}:feature"),
            "ref": "feature",
            "sha": HEAD_SHA,
            "user": null,
            "repo": null
        },
        "base": {
            "label": format!("{OWNER}:main"),
            "ref": "main",
            "sha": "basesha000000000000000000000000000000091",
            "user": null,
            "repo": null
        },
        "_links": null,
        "author_association": "OWNER",
        "draft": false
    })
}

/// One fake check-run row as the GitHub REST API would shape it.
/// Newtyped so `check_runs_body`'s parameter type stays readable and
/// clippy's `type-complexity` lint stays happy.
struct CheckRunFixture {
    name: &'static str,
    conclusion: Option<&'static str>,
    summary: Option<&'static str>,
    text: Option<&'static str>,
}

/// Build a `check_runs` body. `total_count` matches the array length
/// so the response shape mirrors what GitHub actually returns.
fn check_runs_body(entries: &[CheckRunFixture]) -> serde_json::Value {
    let runs: Vec<serde_json::Value> = entries
        .iter()
        .map(|e| {
            json!({
                "id": 1,
                "name": e.name,
                "status": if e.conclusion.is_some() { "completed" } else { "in_progress" },
                "conclusion": e.conclusion,
                "head_sha": HEAD_SHA,
                "output": {
                    "title": null,
                    "summary": e.summary,
                    "text": e.text,
                },
            })
        })
        .collect();
    json!({
        "total_count": runs.len(),
        "check_runs": runs,
    })
}

/// Primary verification: the conclusion filter drops `success` and
/// in-progress runs and surfaces only the failing conclusions per the
/// trait docstring. The output `summary` / `text` round-trip into the
/// returned [`CiErrorEntry`] verbatim.
#[tokio::test]
async fn fetch_ci_failure_details_filters_and_maps_failing_check_runs() -> TestResult {
    let server = MockServer::start().await;

    Mock::given(method("GET"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls/{PR_NUMBER}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(pr_get_body()))
        .mount(&server)
        .await;

    Mock::given(method("GET"))
        .and(path(format!(
            "/repos/{OWNER}/{REPO}/commits/{HEAD_SHA}/check-runs"
        )))
        .respond_with(ResponseTemplate::new(200).set_body_json(check_runs_body(&[
            CheckRunFixture {
                name: "ci/lint",
                conclusion: Some("failure"),
                summary: Some("clippy: 2 errors"),
                text: Some("error: unused variable\nerror: unreachable code"),
            },
            CheckRunFixture {
                name: "ci/test",
                conclusion: Some("success"),
                summary: Some("all tests pass"),
                text: None,
            },
            CheckRunFixture {
                name: "ci/build",
                conclusion: Some("timed_out"),
                summary: None,
                text: None,
            },
            CheckRunFixture {
                name: "ci/inprogress",
                conclusion: None,
                summary: None,
                text: None,
            },
        ])))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let entries = tracker.fetch_ci_failure_details(PR_NUMBER).await?;

    assert_eq!(
        entries.len(),
        2,
        "only `failure` and `timed_out` rows must surface; `success` and \
         in-progress (`conclusion: null`) runs were filtered out (got: {entries:?})",
    );

    let lint = entries
        .iter()
        .find(|e| e.check_run_name == "ci/lint")
        .ok_or("ci/lint must be present in the filtered output")?;
    assert_eq!(lint.conclusion, "failure");
    assert_eq!(lint.output_summary.as_deref(), Some("clippy: 2 errors"));
    assert_eq!(
        lint.output_text.as_deref(),
        Some("error: unused variable\nerror: unreachable code"),
    );

    let build = entries
        .iter()
        .find(|e| e.check_run_name == "ci/build")
        .ok_or("ci/build must be present in the filtered output")?;
    assert_eq!(build.conclusion, "timed_out");
    assert!(
        build.output_summary.is_none(),
        "missing summary maps to None so the writer can skip the Summary section",
    );
    assert!(build.output_text.is_none());

    Ok(())
}

/// All-passing check-runs (or a completely empty response) must
/// produce an empty `Vec`, not `Err`. The cycle wiring still emits
/// `ci_errors.txt` in that case — the writer renders just the bare
/// `# CI Failure Report\n` header — so the contract here is
/// "return no entries, not no file".
#[tokio::test]
async fn fetch_ci_failure_details_returns_empty_when_no_failing_runs() -> TestResult {
    let server = MockServer::start().await;

    Mock::given(method("GET"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls/{PR_NUMBER}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(pr_get_body()))
        .mount(&server)
        .await;

    Mock::given(method("GET"))
        .and(path(format!(
            "/repos/{OWNER}/{REPO}/commits/{HEAD_SHA}/check-runs"
        )))
        .respond_with(ResponseTemplate::new(200).set_body_json(check_runs_body(&[
            CheckRunFixture {
                name: "ci/lint",
                conclusion: Some("success"),
                summary: None,
                text: None,
            },
            CheckRunFixture {
                name: "ci/test",
                conclusion: Some("neutral"),
                summary: None,
                text: None,
            },
        ])))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let entries = tracker.fetch_ci_failure_details(PR_NUMBER).await?;

    assert!(
        entries.is_empty(),
        "all-passing check-runs must produce an empty Vec, got {entries:?}",
    );

    Ok(())
}

/// A 5xx on the check-runs fetch surfaces as `Err`. Per the trait
/// docstring, this is the cycle-skip signal the cycle dispatcher
/// honours; the next cycle re-fires the fix-spawn path. Pinning the
/// path-and-method matcher confirms the error is from the
/// check-runs hop, not from a stray retry against the PR get.
#[tokio::test]
async fn fetch_ci_failure_details_returns_err_on_check_runs_5xx() -> TestResult {
    let server = MockServer::start().await;

    Mock::given(method("GET"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls/{PR_NUMBER}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(pr_get_body()))
        .mount(&server)
        .await;

    Mock::given(method("GET"))
        .and(path(format!(
            "/repos/{OWNER}/{REPO}/commits/{HEAD_SHA}/check-runs"
        )))
        .respond_with(ResponseTemplate::new(500))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let result = tracker.fetch_ci_failure_details(PR_NUMBER).await;
    let err = match result {
        Err(e) => e,
        Ok(entries) => {
            return Err(format!(
                "5xx on the check-runs hop must surface as Err so the cycle skips \
                 this issue; got Ok({entries:?})",
            )
            .into());
        }
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains("check-runs") || msg.contains("check_runs") || msg.contains("/check-runs"),
        "error context must localise the failure to the check-runs hop; got: {msg}",
    );

    Ok(())
}

/// Per-run resilience: a failing check run whose `name` is missing or
/// empty must be skipped rather than rendered as a malformed `## `
/// markdown header. Sibling failing runs on the same page MUST still
/// surface so a single anomalous response does not cycle-skip the
/// whole fix path. The unwrap-or-default fallback this guards against
/// would have produced `CiErrorEntry { check_run_name: "" }` and a
/// `## \nConclusion: ...` framing the agent cannot localise.
#[tokio::test]
async fn fetch_ci_failure_details_skips_failing_check_run_with_missing_name() -> TestResult {
    let server = MockServer::start().await;

    Mock::given(method("GET"))
        .and(path(format!("/repos/{OWNER}/{REPO}/pulls/{PR_NUMBER}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(pr_get_body()))
        .mount(&server)
        .await;

    // One failing run with a real name + one with an empty name.
    // The empty-name row must be skipped; the named row must still
    // surface, demonstrating per-run isolation.
    let body = serde_json::json!({
        "total_count": 2,
        "check_runs": [
            {
                "id": 1,
                "name": "ci/lint",
                "status": "completed",
                "conclusion": "failure",
                "head_sha": HEAD_SHA,
                "output": { "title": null, "summary": null, "text": null }
            },
            {
                "id": 2,
                "name": "",
                "status": "completed",
                "conclusion": "failure",
                "head_sha": HEAD_SHA,
                "output": { "title": null, "summary": null, "text": null }
            }
        ]
    });

    Mock::given(method("GET"))
        .and(path(format!(
            "/repos/{OWNER}/{REPO}/commits/{HEAD_SHA}/check-runs"
        )))
        .respond_with(ResponseTemplate::new(200).set_body_json(body))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let entries = tracker.fetch_ci_failure_details(PR_NUMBER).await?;

    assert_eq!(
        entries.len(),
        1,
        "exactly one entry must surface: the empty-name failing run must be \
         skipped, but the named sibling must still be returned (got: {entries:?})",
    );
    assert_eq!(entries[0].check_run_name, "ci/lint");
    assert!(
        !entries.iter().any(|e| e.check_run_name.is_empty()),
        "no entry may carry an empty check_run_name; rendering one would produce a \
         malformed `## ` markdown header in ci_errors.txt",
    );

    Ok(())
}
