//! Fixture-based parse test for the widened `observe_pr` (issue #119).
//!
//! `tests/github_tracker_observe_pr.rs` already pins the pagination
//! contract (cursor follow-through, hasNextPage / endCursor anomalies,
//! `pr_number` overflow). This file complements it by pinning the
//! shape of every field issue #119 adds to [`PrObservation`]:
//!
//! - `state`: `OPEN` / `MERGED` / `CLOSED` map onto the
//!   tracker-neutral [`PrState`] variants.
//! - `mergeable`: `MERGEABLE` → true, `CONFLICTING` → false,
//!   anything else (including `UNKNOWN` and a missing field) →
//!   true (the optimistic / safe-no-action default).
//! - `head_sha`: the GraphQL `headRefOid` is required; a missing oid
//!   surfaces as `Err` so a fix prompt cannot act on a stale ref.
//! - `review_threads`: the per-thread `is_resolved` flag and per
//!   comment `(author.login, authorAssociation, body)` are carried
//!   through verbatim.
//! - `ci_status`: the `commits.last(1).statusCheckRollup.state`
//!   aggregate maps onto [`CiStatus`] per the spec — `SUCCESS` →
//!   `Ok`, `FAILURE` / `ERROR` → `Failure`, anything else (including
//!   a null rollup) → `Unknown`.
//!
//! A wiremock server returns one canned response per test; the
//! adapter calls `observe_pr` once and the test asserts against the
//! resulting [`PrObservation`]. Tests deliberately use a single page
//! (`hasNextPage = false`) so the per-page-1 header parse is the
//! only thing under test — the multi-page cursor walk is owned by
//! the existing pagination tests.

use cupola::adapter::outbound::github::GithubTracker;
use cupola::application::port::tracker::Tracker;
use cupola::domain::snapshot::{CiStatus, PrState};

use octocrab::Octocrab;
use serde_json::{Value, json};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const OWNER: &str = "example-org";
const REPO: &str = "example-repo";
const PR_NUMBER: u64 = 42;

fn octocrab_for(server: &MockServer) -> Result<Octocrab, octocrab::Error> {
    Octocrab::builder().base_uri(server.uri())?.build()
}

/// Mount one canned GraphQL response on a fresh wiremock server,
/// returning the adapter wired to its base URI. Used by every
/// single-page parse test below.
async fn server_with_response(
    response: Value,
) -> Result<(MockServer, GithubTracker), Box<dyn std::error::Error>> {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(response))
        .mount(&server)
        .await;
    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO);
    Ok((server, tracker))
}

/// Header values + the comment fixture, bundled into one struct so
/// the response builder stays under clippy's argument cap. Mirrors
/// the dimensions exercised across the parse tests below.
struct PageFixture<'a> {
    state: &'a str,
    mergeable: &'a str,
    head_oid: &'a str,
    rollup_state: Option<&'a str>,
    is_resolved: bool,
    comment_author: &'a str,
    comment_association: &'a str,
    comment_body: &'a str,
}

/// Build a one-page GraphQL response for `pullRequest` with the
/// given fixture values and one review thread containing one
/// comment. `hasNextPage = false` so the adapter terminates after
/// this page.
fn one_page_response(fx: PageFixture<'_>) -> Value {
    let rollup = match fx.rollup_state {
        Some(s) => json!({ "state": s }),
        None => Value::Null,
    };
    json!({
        "data": {
            "repository": {
                "pullRequest": {
                    "state": fx.state,
                    "mergeable": fx.mergeable,
                    "headRefOid": fx.head_oid,
                    "reviewThreads": {
                        "pageInfo": { "hasNextPage": false, "endCursor": null },
                        "nodes": [
                            {
                                "id": "T1",
                                "isResolved": fx.is_resolved,
                                "comments": {
                                    "nodes": [
                                        {
                                            "id": "PRRC_T1_1",
                                            "body": fx.comment_body,
                                            "author": { "login": fx.comment_author },
                                            "authorAssociation": fx.comment_association,
                                            "createdAt": "2026-01-15T12:30:00Z",
                                        }
                                    ]
                                }
                            }
                        ],
                    },
                    "commits": {
                        "nodes": [
                            { "commit": { "statusCheckRollup": rollup } }
                        ]
                    }
                }
            }
        }
    })
}

#[tokio::test]
async fn observe_pr_parses_open_mergeable_success_with_unresolved_comment() -> TestResult {
    // Primary verification: the happiest path. Every header field has
    // a distinguishable value so a regression that swapped them (e.g.
    // CI status read from `mergeable`) is caught by an exact match
    // rather than a generic "field not None".
    let body = one_page_response(PageFixture {
        state: "OPEN",
        mergeable: "MERGEABLE",
        head_oid: "abc123",
        rollup_state: Some("SUCCESS"),
        is_resolved: false,
        comment_author: "alice",
        comment_association: "MEMBER",
        comment_body: "please fix",
    });
    let (_server, tracker) = server_with_response(body).await?;

    let observation = tracker
        .observe_pr(PR_NUMBER)
        .await?
        .ok_or("observe_pr returned None for an existing PR")?;

    assert_eq!(observation.state, PrState::Open);
    assert!(
        observation.mergeable,
        "MERGEABLE must map to mergeable=true",
    );
    assert_eq!(observation.head_sha, "abc123");
    assert_eq!(observation.ci_status, CiStatus::Ok);
    assert_eq!(observation.review_threads.len(), 1);
    let thread = &observation.review_threads[0];
    assert_eq!(thread.id, "T1");
    assert!(!thread.is_resolved, "isResolved=false must round-trip");
    assert_eq!(thread.comments.len(), 1);
    assert_eq!(thread.comments[0].author, "alice");
    assert_eq!(thread.comments[0].association, "MEMBER");
    assert_eq!(thread.comments[0].body, "please fix");
    Ok(())
}

#[tokio::test]
async fn observe_pr_maps_pr_state_variants() -> TestResult {
    // Iterate the three GraphQL `state` values onto the matching
    // [`PrState`] variants. Bundling them into one test keeps the
    // mapping table compact; a regression on any single arm fails
    // here with a precise message.
    for (gh_state, expected) in [
        ("OPEN", PrState::Open),
        ("MERGED", PrState::Merged),
        ("CLOSED", PrState::Closed),
    ] {
        let body = one_page_response(PageFixture {
            state: gh_state,
            mergeable: "MERGEABLE",
            head_oid: "deadbeef",
            rollup_state: Some("SUCCESS"),
            is_resolved: true,
            comment_author: "bot",
            comment_association: "NONE",
            comment_body: "",
        });
        let (_server, tracker) = server_with_response(body).await?;
        let observation = tracker
            .observe_pr(PR_NUMBER)
            .await?
            .ok_or("observe_pr returned None for an existing PR")?;
        assert_eq!(
            observation.state, expected,
            "GraphQL state={gh_state:?} must map to {expected:?}",
        );
    }
    Ok(())
}

#[tokio::test]
async fn observe_pr_maps_mergeable_variants() -> TestResult {
    // CONFLICTING is the only value that should produce
    // mergeable=false. UNKNOWN (and any other value, including a
    // missing field) maps to true so a transient unknown does not
    // start a conflict-fix run.
    for (gh_mergeable, expected_mergeable) in [
        ("MERGEABLE", true),
        ("CONFLICTING", false),
        ("UNKNOWN", true),
    ] {
        let body = one_page_response(PageFixture {
            state: "OPEN",
            mergeable: gh_mergeable,
            head_oid: "deadbeef",
            rollup_state: Some("SUCCESS"),
            is_resolved: true,
            comment_author: "bot",
            comment_association: "NONE",
            comment_body: "",
        });
        let (_server, tracker) = server_with_response(body).await?;
        let observation = tracker
            .observe_pr(PR_NUMBER)
            .await?
            .ok_or("observe_pr returned None for an existing PR")?;
        assert_eq!(
            observation.mergeable, expected_mergeable,
            "GraphQL mergeable={gh_mergeable:?} must map to mergeable={expected_mergeable}",
        );
    }
    Ok(())
}

#[tokio::test]
async fn observe_pr_maps_status_check_rollup_variants() -> TestResult {
    // `SUCCESS` is the all-clear; `FAILURE` and `ERROR` are both hard
    // signals that drive the CI fix row in `decide_impl_review_waiting`;
    // `PENDING` and any other value (or a missing rollup) collapse to
    // `Unknown` so a transient pending does not race a snapshot into
    // reporting CI status it has not observed yet.
    for (rollup, expected) in [
        (Some("SUCCESS"), CiStatus::Ok),
        (Some("FAILURE"), CiStatus::Failure),
        (Some("ERROR"), CiStatus::Failure),
        (Some("PENDING"), CiStatus::Unknown),
        (None, CiStatus::Unknown),
    ] {
        let body = one_page_response(PageFixture {
            state: "OPEN",
            mergeable: "MERGEABLE",
            head_oid: "deadbeef",
            rollup_state: rollup,
            is_resolved: true,
            comment_author: "bot",
            comment_association: "NONE",
            comment_body: "",
        });
        let (_server, tracker) = server_with_response(body).await?;
        let observation = tracker
            .observe_pr(PR_NUMBER)
            .await?
            .ok_or("observe_pr returned None for an existing PR")?;
        assert_eq!(
            observation.ci_status, expected,
            "rollup state={rollup:?} must map to {expected:?}",
        );
    }
    Ok(())
}

#[tokio::test]
async fn observe_pr_errors_when_head_ref_oid_is_missing() -> TestResult {
    // headRefOid is required so a future fix prompt cannot act on a
    // stale ref. A missing oid is treated as a cycle-skip signal —
    // the same severity as the other malformed-response cases the
    // pagination tests already pin.
    let body = json!({
        "data": {
            "repository": {
                "pullRequest": {
                    "state": "OPEN",
                    "mergeable": "MERGEABLE",
                    "reviewThreads": {
                        "pageInfo": { "hasNextPage": false, "endCursor": null },
                        "nodes": [],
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
    let (_server, tracker) = server_with_response(body).await?;
    let result = tracker.observe_pr(PR_NUMBER).await;
    let err = match result {
        Ok(_) => {
            panic!("missing headRefOid must be Err so the adapter does not emit an empty head_sha",)
        }
        Err(e) => e,
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains("headRefOid"),
        "error must name the offending field; got: {msg}",
    );
    Ok(())
}

#[tokio::test]
async fn observe_pr_returns_none_when_pull_request_is_null() -> TestResult {
    // The adapter must report "PR does not exist" as `Ok(None)` so
    // Collect can fall through to the no-PR Decide path. The
    // pagination tests pin the existing-PR success branch; this one
    // pins the missing-PR branch under the widened response shape.
    let body = json!({
        "data": { "repository": { "pullRequest": null } }
    });
    let (_server, tracker) = server_with_response(body).await?;
    let observation = tracker.observe_pr(PR_NUMBER).await?;
    assert!(
        observation.is_none(),
        "null pullRequest must surface as Ok(None), not Err and not Ok(Some(..))",
    );
    Ok(())
}

#[tokio::test]
async fn observe_pr_errors_when_state_is_missing_or_unknown() -> TestResult {
    // PR `state` drives Decide routing (Open vs Merged vs Closed
    // chooses different post-processing rows), so the adapter must
    // refuse to default a malformed response to `Open`. Both a
    // missing field and an unrecognised string surface as `Err` —
    // the same severity as `headRefOid`'s strict handling. Bundling
    // the two cases keeps the regression net tight without
    // duplicating fixture wiring.
    for response in [
        json!({
            "data": {
                "repository": {
                    "pullRequest": {
                        // no "state"
                        "mergeable": "MERGEABLE",
                        "headRefOid": "abc123",
                        "reviewThreads": {
                            "pageInfo": { "hasNextPage": false, "endCursor": null },
                            "nodes": [],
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
        json!({
            "data": {
                "repository": {
                    "pullRequest": {
                        "state": "DRAFT",
                        "mergeable": "MERGEABLE",
                        "headRefOid": "abc123",
                        "reviewThreads": {
                            "pageInfo": { "hasNextPage": false, "endCursor": null },
                            "nodes": [],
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
    ] {
        let (_server, tracker) = server_with_response(response).await?;
        let result = tracker.observe_pr(PR_NUMBER).await;
        let err = match result {
            Ok(_) => {
                panic!(
                    "missing or unrecognised pullRequest.state must be Err so the adapter does \
                     not silently default to Open and route Decide into the wrong branch",
                )
            }
            Err(e) => e,
        };
        let msg = format!("{err:#}");
        assert!(
            msg.contains("state"),
            "error must name the offending field; got: {msg}",
        );
    }
    Ok(())
}

#[tokio::test]
async fn observe_pr_skips_review_comments_with_missing_required_fields() -> TestResult {
    // Per `ReviewComment`'s "carried through verbatim" contract, a
    // comment whose `author.login`, `authorAssociation`, or `body` is
    // missing in the GraphQL response must NOT surface as a stub
    // with empty strings. Empty strings would let
    // `trusted_reviewers = [""]` (a misconfigured allow-list)
    // accidentally match a deleted-user comment, fabricating a
    // `has_review_comments=true` verdict from a corrupted response.
    // The adapter drops such comments entirely; well-formed
    // siblings on the same thread survive.
    let body = json!({
        "data": {
            "repository": {
                "pullRequest": {
                    "state": "OPEN",
                    "mergeable": "MERGEABLE",
                    "headRefOid": "abc123",
                    "reviewThreads": {
                        "pageInfo": { "hasNextPage": false, "endCursor": null },
                        "nodes": [
                            {
                                "id": "T1",
                                "isResolved": false,
                                "comments": {
                                    "nodes": [
                                        // deleted-user comment: null author
                                        {
                                            "id": "PRRC_GHOST",
                                            "body": "ghosted",
                                            "author": null,
                                            "authorAssociation": "NONE",
                                            "createdAt": "2026-01-15T12:30:00Z",
                                        },
                                        // malformed: missing authorAssociation
                                        {
                                            "id": "PRRC_NOASSOC",
                                            "body": "no association",
                                            "author": { "login": "carol" },
                                            "createdAt": "2026-01-15T12:30:00Z",
                                        },
                                        // malformed: missing body
                                        {
                                            "id": "PRRC_NOBODY",
                                            "author": { "login": "dave" },
                                            "authorAssociation": "MEMBER",
                                            "createdAt": "2026-01-15T12:30:00Z",
                                        },
                                        // malformed: missing id (required by snapshot key)
                                        {
                                            "body": "no id",
                                            "author": { "login": "erin" },
                                            "authorAssociation": "MEMBER",
                                            "createdAt": "2026-01-15T12:30:00Z",
                                        },
                                        // malformed: missing createdAt
                                        {
                                            "id": "PRRC_NOTIME",
                                            "body": "no time",
                                            "author": { "login": "frank" },
                                            "authorAssociation": "MEMBER",
                                        },
                                        // well-formed sibling: must survive
                                        {
                                            "id": "PRRC_OK",
                                            "body": "please address",
                                            "author": { "login": "alice" },
                                            "authorAssociation": "MEMBER",
                                            "createdAt": "2026-01-15T12:30:00Z",
                                        },
                                    ]
                                }
                            }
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
    let (_server, tracker) = server_with_response(body).await?;
    let observation = tracker
        .observe_pr(PR_NUMBER)
        .await?
        .ok_or("observe_pr returned None for an existing PR")?;
    assert_eq!(observation.review_threads.len(), 1);
    let thread = &observation.review_threads[0];
    assert_eq!(
        thread.comments.len(),
        1,
        "exactly the well-formed comment must survive; the three malformed entries must be dropped",
    );
    assert_eq!(thread.comments[0].author, "alice");
    assert_eq!(thread.comments[0].association, "MEMBER");
    assert_eq!(thread.comments[0].body, "please address");
    Ok(())
}
