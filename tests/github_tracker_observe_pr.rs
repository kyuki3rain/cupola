//! Adapter test for `GithubTracker::observe_pr` review-thread pagination (T7.2).
//!
//! Per `docs/architecture/tracker.md`, the GitHub adapter fetches review
//! threads via cursor-based GraphQL pagination and must keep paging until
//! `pageInfo.hasNextPage` reports false. Per
//! `docs/architecture/world-snapshot.md`, the per-cycle observation
//! budget assumes `observe_pr` is the batched unit for trust-sensitive
//! PR-side data, so unresolved threads must be returned in full rather
//! than truncated to one page — otherwise `decide_design_review_waiting`
//! and `decide_impl_review_waiting` would silently miss review comments
//! that landed on later pages.
//!
//! This test mocks GitHub's `/graphql` endpoint with three sequential
//! review-thread pages and asserts that the adapter:
//!
//! 1. follows the `endCursor` from page 1 → page 2 → page 3
//! 2. stops paging when `hasNextPage` is false
//! 3. accumulates every returned thread into a single
//!    [`PrObservation::review_threads`] vector preserving page order
//!
//! Wiremock dispatches based on the `variables.threadAfter` field in the
//! POST body, so the request → response correspondence is content-driven
//! rather than mount-order-dependent. That keeps the test robust if the
//! adapter ever needs to retry a single page (e.g. transient backend
//! error) without rewriting the cursor sequence.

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

fn octocrab_for(server: &MockServer) -> Result<Octocrab, octocrab::Error> {
    Octocrab::builder().base_uri(server.uri())?.build()
}

/// Page-aware GraphQL responder: looks at the `variables.threadAfter`
/// field on the incoming POST and returns the matching pre-built page,
/// counting per-page hits so the test can assert "exactly three pages
/// were fetched" rather than just "the final page survived".
struct PaginatedThreadsResponder {
    pages: Arc<Vec<(Option<String>, Value)>>,
    counts: Arc<Vec<AtomicUsize>>,
}

impl Respond for PaginatedThreadsResponder {
    fn respond(&self, req: &Request) -> ResponseTemplate {
        let body: Value = match serde_json::from_slice(&req.body) {
            Ok(v) => v,
            Err(_) => {
                return ResponseTemplate::new(400)
                    .set_body_string("test responder: malformed JSON request body");
            }
        };
        let cursor = match &body["variables"]["threadAfter"] {
            Value::String(s) => Some(s.clone()),
            _ => None,
        };
        for (idx, (expected, response)) in self.pages.iter().enumerate() {
            if expected == &cursor {
                self.counts[idx].fetch_add(1, Ordering::SeqCst);
                return ResponseTemplate::new(200).set_body_json(response.clone());
            }
        }
        ResponseTemplate::new(500).set_body_string(format!(
            "test responder: unexpected threadAfter cursor {cursor:?}",
        ))
    }
}

/// Primary verification: three review-thread pages with cursors must be
/// followed to completion and every thread accumulated in page order.
#[tokio::test]
async fn observe_pr_paginates_review_threads_to_completion() -> TestResult {
    let server = MockServer::start().await;
    let pr_number: u64 = 42;

    // Page 1 → has more (cursor_2). Page 2 → has more (cursor_3).
    // Page 3 → done. Each page intentionally returns a different number
    // of threads so a single-page truncation regression would shrink the
    // accumulated vector visibly rather than just reordering it.
    // Each page returns the same per-PR header fields (state /
    // mergeable / headRefOid / commits.statusCheckRollup) — issue #119
    // widened the adapter to parse these on page 1 and reuse them
    // across pagination, so a realistic mock must serve them. The
    // pagination test continues to focus on the thread accumulation
    // contract; the header values are arbitrary-but-valid placeholders
    // that the parse-fields fixture test
    // (`tests/observe_pr_full.rs`) pins separately.
    let pages = Arc::new(vec![
        (
            None,
            json!({
                "data": {
                    "repository": {
                        "pullRequest": {
                            "state": "OPEN",
                            "mergeable": "MERGEABLE",
                            "headRefOid": "deadbeef",
                            "reviewThreads": {
                                "pageInfo": {
                                    "hasNextPage": true,
                                    "endCursor": "cursor_2",
                                },
                                "nodes": [
                                    { "id": "T1" },
                                    { "id": "T2" },
                                ],
                            },
                            "commits": {
                                "nodes": [
                                    { "commit": { "statusCheckRollup": { "state": "SUCCESS" } } }
                                ]
                            }
                        }
                    }
                }
            }),
        ),
        (
            Some("cursor_2".to_string()),
            json!({
                "data": {
                    "repository": {
                        "pullRequest": {
                            "state": "OPEN",
                            "mergeable": "MERGEABLE",
                            "headRefOid": "deadbeef",
                            "reviewThreads": {
                                "pageInfo": {
                                    "hasNextPage": true,
                                    "endCursor": "cursor_3",
                                },
                                "nodes": [
                                    { "id": "T3" },
                                    { "id": "T4" },
                                ],
                            },
                            "commits": {
                                "nodes": [
                                    { "commit": { "statusCheckRollup": { "state": "SUCCESS" } } }
                                ]
                            }
                        }
                    }
                }
            }),
        ),
        (
            Some("cursor_3".to_string()),
            json!({
                "data": {
                    "repository": {
                        "pullRequest": {
                            "state": "OPEN",
                            "mergeable": "MERGEABLE",
                            "headRefOid": "deadbeef",
                            "reviewThreads": {
                                "pageInfo": {
                                    "hasNextPage": false,
                                    "endCursor": null,
                                },
                                "nodes": [
                                    { "id": "T5" },
                                ],
                            },
                            "commits": {
                                "nodes": [
                                    { "commit": { "statusCheckRollup": { "state": "SUCCESS" } } }
                                ]
                            }
                        }
                    }
                }
            }),
        ),
    ]);
    let counts: Arc<Vec<AtomicUsize>> = Arc::new(
        (0..pages.len())
            .map(|_| AtomicUsize::new(0))
            .collect::<Vec<_>>(),
    );

    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(PaginatedThreadsResponder {
            pages: pages.clone(),
            counts: counts.clone(),
        })
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let observation = tracker
        .observe_pr(pr_number)
        .await?
        .ok_or("observe_pr returned None for an existing PR mock")?;

    let ids: Vec<&str> = observation
        .review_threads
        .iter()
        .map(|t| t.id.as_str())
        .collect();
    assert_eq!(
        ids,
        vec!["T1", "T2", "T3", "T4", "T5"],
        "review threads from every cursor page must be accumulated in page order",
    );

    for (idx, hit) in counts.iter().enumerate() {
        assert_eq!(
            hit.load(Ordering::SeqCst),
            1,
            "page {idx} must be fetched exactly once (no missing or duplicate page)",
        );
    }

    Ok(())
}

/// `hasNextPage=true` with a null `endCursor` is a backend anomaly that
/// would otherwise leave the loop with no cursor to advance. Returning
/// `Ok(Some(..))` would silently truncate the thread list — exactly the
/// failure mode T7.2 exists to eliminate. The adapter must surface
/// `Err` so Collect skips this PR for the cycle and retries on the
/// next, matching the cycle-skip semantics in
/// `docs/architecture/tracker.md`.
#[tokio::test]
async fn observe_pr_errors_when_has_next_page_but_end_cursor_is_null() -> TestResult {
    let server = MockServer::start().await;
    let pr_number: u64 = 42;

    let body = json!({
        "data": {
            "repository": {
                "pullRequest": {
                    "state": "OPEN",
                    "mergeable": "MERGEABLE",
                    "headRefOid": "deadbeef",
                    "reviewThreads": {
                        "pageInfo": {
                            "hasNextPage": true,
                            "endCursor": null,
                        },
                        "nodes": [
                            { "id": "T1" },
                        ],
                    },
                    "commits": {
                        "nodes": [
                            { "commit": { "statusCheckRollup": { "state": "SUCCESS" } } }
                        ]
                    }
                }
            }
        }
    });
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(body))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);
    let result = tracker.observe_pr(pr_number).await;

    let err = match result {
        Ok(_) => panic!(
            "hasNextPage=true with null endCursor must be Err so Collect cycle-skips this PR \
             instead of acting on a truncated review-thread list"
        ),
        Err(e) => e,
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains("hasNextPage=true") && msg.contains("null endCursor"),
        "error must explain the backend anomaly so the operator can diagnose it; got: {msg}",
    );

    Ok(())
}

/// A malformed or missing `pageInfo.hasNextPage` (anything that is not
/// a JSON boolean) must surface `Err`, not silently terminate the loop
/// with `unwrap_or(false)`. Otherwise a backend that accidentally
/// returned a non-bool `hasNextPage` could be interpreted as "no more
/// pages" and the adapter would return a truncated thread list — the
/// exact regression T7.2's correctness contract forbids.
#[tokio::test]
async fn observe_pr_errors_when_has_next_page_is_missing_or_non_bool() -> TestResult {
    let server = MockServer::start().await;
    let pr_number: u64 = 42;

    // `hasNextPage` is a string here instead of a boolean. Any non-bool
    // value is sufficient to exercise the error path; a missing key
    // would also reach the same branch.
    let body = json!({
        "data": {
            "repository": {
                "pullRequest": {
                    "state": "OPEN",
                    "mergeable": "MERGEABLE",
                    "headRefOid": "deadbeef",
                    "reviewThreads": {
                        "pageInfo": {
                            "hasNextPage": "yes",
                            "endCursor": "cursor_2",
                        },
                        "nodes": [
                            { "id": "T1" },
                        ],
                    },
                    "commits": {
                        "nodes": [
                            { "commit": { "statusCheckRollup": { "state": "SUCCESS" } } }
                        ]
                    }
                }
            }
        }
    });
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(body))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);
    let result = tracker.observe_pr(pr_number).await;

    let err = match result {
        Ok(_) => panic!(
            "non-bool hasNextPage must be Err so the adapter does not silently truncate to \
             page 1 on a malformed GraphQL response"
        ),
        Err(e) => e,
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains("hasNextPage"),
        "error must name the offending field; got: {msg}",
    );

    Ok(())
}

/// GitHub GraphQL `Int` is a signed 32-bit integer. A `pr_number` that
/// exceeds `i32::MAX` cannot be encoded into the `$pr: Int!` variable
/// without lossy / silently-wrapping conversion, and would otherwise
/// surface as an opaque GraphQL type error mid-cycle. The adapter
/// rejects the request up-front so the failure mode is clear and
/// localised; PR numbers that large are not realistic, but the
/// boundary check is cheap and the alternative would be a runtime
/// schema mismatch.
#[tokio::test]
async fn observe_pr_errors_when_pr_number_exceeds_i32_max() -> TestResult {
    // No mock server needed — the conversion check happens before any
    // network request, and asserting "no request was made" is implied
    // by the absence of a mounted mock that would otherwise fail loudly.
    let server = MockServer::start().await;
    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);

    let too_big = u64::from(u32::MAX); // i32::MAX + many billion
    let result = tracker.observe_pr(too_big).await;

    let err = match result {
        Ok(_) => panic!(
            "pr_number > i32::MAX must be Err so the adapter does not send a $pr value \
             GitHub will reject as an Int overflow"
        ),
        Err(e) => e,
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains("does not fit") || msg.contains("Int"),
        "error must explain why the conversion failed; got: {msg}",
    );

    Ok(())
}
