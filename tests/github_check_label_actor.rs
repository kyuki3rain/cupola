//! Adapter test for `GithubTracker::check_label_actor` (issue #155).
//!
//! Replaces the T3.2 stub with a real GraphQL + REST implementation per
//! `docs/architecture/tracker.md`. The adapter:
//!
//! 1. issues one GraphQL query (paginated by `pageInfo.hasNextPage`)
//!    against the issue's `LABELED_EVENT` timeline projection,
//! 2. short-circuits to `Untrusted` when the issue is `CLOSED`
//!    (R-IT.13),
//! 3. picks the latest matching `LabeledEvent` actor login,
//! 4. consults the per-author allow-list (`trusted_reviewers`)
//!    before any REST call, then
//! 5. falls back to
//!    `GET /repos/{owner}/{repo}/collaborators/{login}/permission`
//!    and maps the permission level to a GitHub `authorAssociation`
//!    tag that is matched (case-insensitively) against the
//!    `trusted_associations` allow-list.
//!
//! Each test mounts a small wiremock surface that exercises one
//! invariant in isolation: the closed-issue short-circuit, the
//! trusted/untrusted verdicts, the missing-LABELED_EVENT cycle-skip,
//! and the latest-event tie-breaking when the same label was applied
//! by two different actors.

use cupola::adapter::outbound::github::GithubTracker;
use cupola::application::port::tracker::Tracker;
use cupola::domain::tracker::{LabelActorCtx, READY_LABEL, TrustOutcome};

use octocrab::Octocrab;
use serde_json::{Value, json};
use wiremock::matchers::{method, path, path_regex};
use wiremock::{Mock, MockServer, ResponseTemplate};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const OWNER: &str = "example-org";
const REPO: &str = "example-repo";

fn octocrab_for(server: &MockServer) -> Result<Octocrab, octocrab::Error> {
    Octocrab::builder().base_uri(server.uri())?.build()
}

/// One-page timeline response carrying `state` and a list of
/// `LabeledEvent` nodes. The variadic `(actor, label, created_at)`
/// tuples keep individual tests readable rather than burying every
/// nodes-array literal under copies of the same JSON skeleton.
fn timeline_response(state: &str, events: &[(&str, &str, &str)]) -> Value {
    let nodes: Vec<Value> = events
        .iter()
        .map(|(actor, label, created_at)| {
            json!({
                "actor": { "login": actor },
                "label": { "name": label },
                "createdAt": created_at,
            })
        })
        .collect();
    json!({
        "data": {
            "repository": {
                "issue": {
                    "state": state,
                    "timelineItems": {
                        "pageInfo": { "hasNextPage": false, "endCursor": null },
                        "nodes": nodes,
                    }
                }
            }
        }
    })
}

/// Mount a permission stub for `username` on `server`. Mirrors the
/// shape of GitHub's
/// `GET /repos/{owner}/{repo}/collaborators/{username}/permission`
/// response. Tests use it whenever the adapter is expected to fall
/// through past the `trusted_reviewers` short-circuit into the REST
/// permission lookup.
async fn mount_permission(server: &MockServer, username: &str, permission: &str) {
    Mock::given(method("GET"))
        .and(path(format!(
            "/repos/{OWNER}/{REPO}/collaborators/{username}/permission"
        )))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "permission": permission })))
        .mount(server)
        .await;
}

/// R-IT.13: closed issues short-circuit to `Untrusted` regardless of
/// policy. No REST permission lookup must fire, because there is
/// nothing to grant trust for; mounting only the GraphQL stub (no
/// permission stub) is sufficient to assert the short-circuit — a
/// regression that called the permission endpoint would fail the
/// wiremock "no matching mock" path.
#[tokio::test]
async fn check_label_actor_closed_issue_short_circuits_to_untrusted() -> TestResult {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(timeline_response(
            "CLOSED",
            &[("alice", READY_LABEL, "2026-05-12T10:00:00Z")],
        )))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO).with_trust_config(
        vec!["Owner".into(), "Member".into(), "Collaborator".into()],
        vec![],
    );
    let outcome = tracker
        .check_label_actor(LabelActorCtx {
            issue_number: 7,
            label: READY_LABEL.to_string(),
        })
        .await?;
    assert_eq!(
        outcome,
        TrustOutcome::Untrusted,
        "closed issues must short-circuit to Untrusted per R-IT.13",
    );
    Ok(())
}

/// A trusted association (`COLLABORATOR` here, via `write` permission)
/// produces `Trusted` after the REST permission lookup resolves the
/// actor's role.
#[tokio::test]
async fn check_label_actor_trusted_association_returns_trusted() -> TestResult {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(timeline_response(
            "OPEN",
            &[("alice", READY_LABEL, "2026-05-12T10:00:00Z")],
        )))
        .mount(&server)
        .await;
    mount_permission(&server, "alice", "write").await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO)
        .with_trust_config(vec!["Collaborator".into()], vec![]);
    let outcome = tracker
        .check_label_actor(LabelActorCtx {
            issue_number: 7,
            label: READY_LABEL.to_string(),
        })
        .await?;
    assert_eq!(outcome, TrustOutcome::Trusted);
    Ok(())
}

/// An external actor without any matching association maps to `NONE`
/// (via `read` permission) and produces `Untrusted` when the policy
/// excludes `NONE`.
#[tokio::test]
async fn check_label_actor_external_actor_returns_untrusted() -> TestResult {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(timeline_response(
            "OPEN",
            &[("drive-by", READY_LABEL, "2026-05-12T10:00:00Z")],
        )))
        .mount(&server)
        .await;
    mount_permission(&server, "drive-by", "read").await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO).with_trust_config(
        vec!["Owner".into(), "Member".into(), "Collaborator".into()],
        vec![],
    );
    let outcome = tracker
        .check_label_actor(LabelActorCtx {
            issue_number: 7,
            label: READY_LABEL.to_string(),
        })
        .await?;
    assert_eq!(outcome, TrustOutcome::Untrusted);
    Ok(())
}

/// A 404 from the permission endpoint is the GitHub signal that the
/// actor is not a collaborator. The adapter maps that to the `read`
/// tier (→ association `NONE`), which the default trust policy treats
/// as `Untrusted`. The permission lookup MUST NOT surface this as a
/// hard error — otherwise a perfectly valid "external user" case
/// would cycle-skip the issue instead of producing an explicit
/// untrusted verdict.
#[tokio::test]
async fn check_label_actor_permission_404_treated_as_external_user() -> TestResult {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(timeline_response(
            "OPEN",
            &[("nobody", READY_LABEL, "2026-05-12T10:00:00Z")],
        )))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(
            r"^/repos/example-org/example-repo/collaborators/nobody/permission$",
        ))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({ "message": "Not Found" })))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO).with_trust_config(
        vec!["Owner".into(), "Member".into(), "Collaborator".into()],
        vec![],
    );
    let outcome = tracker
        .check_label_actor(LabelActorCtx {
            issue_number: 7,
            label: READY_LABEL.to_string(),
        })
        .await?;
    assert_eq!(
        outcome,
        TrustOutcome::Untrusted,
        "permission 404 must map to a clean Untrusted (NONE association), not a cycle-skip Err",
    );
    Ok(())
}

/// `trusted_reviewers` (per-author allow-list) short-circuits the
/// trust check BEFORE the REST permission lookup. The bot-reviewer
/// path is the canonical case: a Copilot-style bot has no
/// collaborator permission, so falling through to the permission
/// endpoint would always return `Untrusted` and the per-author axis
/// would never apply.
///
/// To prove the short-circuit, this test mounts NO permission stub.
/// If the adapter were to call the permission endpoint anyway,
/// wiremock would return a 404-style "no matching mock" and the
/// REST request would surface as a transport error, which would
/// either flip the outcome to `Err` or to the `NONE`-association
/// branch — both of which fail the assertion below.
#[tokio::test]
async fn check_label_actor_trusted_reviewer_short_circuits_before_permission_lookup() -> TestResult
{
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(timeline_response(
            "OPEN",
            &[(
                "copilot-pull-request-reviewer",
                READY_LABEL,
                "2026-05-12T10:00:00Z",
            )],
        )))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO).with_trust_config(
        vec![], // empty association allow-list to be sure the per-author axis is what matched
        vec!["copilot-pull-request-reviewer".into()],
    );
    let outcome = tracker
        .check_label_actor(LabelActorCtx {
            issue_number: 7,
            label: READY_LABEL.to_string(),
        })
        .await?;
    assert_eq!(outcome, TrustOutcome::Trusted);
    Ok(())
}

/// Per `docs/architecture/tracker.md`'s failure-semantics table, a
/// timeline that carries no matching `LABELED_EVENT` for the
/// requested label is a tracker-side anomaly: the label is observed
/// present on the issue (Collect already gated this call), but no
/// event in the timeline explains who put it there. The adapter
/// surfaces `Err` so Collect cycle-skips this issue rather than
/// forging an `Untrusted` verdict.
#[tokio::test]
async fn check_label_actor_missing_labeled_event_is_err_for_cycle_skip() -> TestResult {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(timeline_response("OPEN", &[])))
        .mount(&server)
        .await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO)
        .with_trust_config(vec!["Owner".into()], vec![]);
    let result = tracker
        .check_label_actor(LabelActorCtx {
            issue_number: 7,
            label: READY_LABEL.to_string(),
        })
        .await;
    let err = match result {
        Ok(outcome) => panic!(
            "missing LABELED_EVENT must surface Err (cycle-skip), not a forged verdict; got {outcome:?}"
        ),
        Err(e) => e,
    };
    let msg = format!("{err:#}");
    assert!(
        msg.contains("no LABELED_EVENT"),
        "error must name the missing-event anomaly so the operator can diagnose it; got: {msg}",
    );
    Ok(())
}

/// When the same label was applied by two different actors at
/// different times, the most recent labelling event is what
/// determines current trust. A re-application by an untrusted actor
/// after a trusted actor's earlier application MUST flip the verdict
/// to `Untrusted` — silently keeping the older "trusted" record
/// would let an unauthorised re-label trigger
/// `LocalAction::InitializeWorkspace` against the latest re-applier's
/// intent.
#[tokio::test]
async fn check_label_actor_uses_latest_matching_event_when_relabelled() -> TestResult {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(timeline_response(
            "OPEN",
            &[
                // Earlier: trusted actor (would map to Collaborator).
                ("alice", READY_LABEL, "2026-05-12T09:00:00Z"),
                // Later: external actor — current applier.
                ("drive-by", READY_LABEL, "2026-05-12T11:00:00Z"),
            ],
        )))
        .mount(&server)
        .await;
    mount_permission(&server, "drive-by", "read").await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO).with_trust_config(
        vec!["Owner".into(), "Member".into(), "Collaborator".into()],
        vec![],
    );
    let outcome = tracker
        .check_label_actor(LabelActorCtx {
            issue_number: 7,
            label: READY_LABEL.to_string(),
        })
        .await?;
    assert_eq!(
        outcome,
        TrustOutcome::Untrusted,
        "latest matching LabeledEvent must determine the current applier's trust verdict",
    );
    Ok(())
}

/// Sibling test to the latest-event tie-break: when the latest
/// re-applier IS trusted (later application by a `write`-permission
/// actor after an earlier application by an external user), the
/// adapter must return `Trusted`. Together with the previous test
/// this pins both directions of the "latest event wins" rule, so a
/// future refactor that accidentally picks the first event surfaces
/// as a regression in one direction or the other.
#[tokio::test]
async fn check_label_actor_uses_latest_matching_event_when_promoted() -> TestResult {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(ResponseTemplate::new(200).set_body_json(timeline_response(
            "OPEN",
            &[
                ("drive-by", READY_LABEL, "2026-05-12T09:00:00Z"),
                ("alice", READY_LABEL, "2026-05-12T11:00:00Z"),
            ],
        )))
        .mount(&server)
        .await;
    mount_permission(&server, "alice", "write").await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO).with_trust_config(
        vec!["Owner".into(), "Member".into(), "Collaborator".into()],
        vec![],
    );
    let outcome = tracker
        .check_label_actor(LabelActorCtx {
            issue_number: 7,
            label: READY_LABEL.to_string(),
        })
        .await?;
    assert_eq!(outcome, TrustOutcome::Trusted);
    Ok(())
}

/// Timeline pagination must accumulate every page before deciding
/// trust — a late re-application on page 2 must not be missed.
/// Mirrors the pattern in `tests/github_tracker_observe_pr.rs`: a
/// page-aware responder dispatches on the `variables.after` cursor
/// so the request-vs-response correspondence is content-driven.
#[tokio::test]
async fn check_label_actor_paginates_timeline_to_completion() -> TestResult {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use wiremock::{Request, Respond};

    let server = MockServer::start().await;

    let pages: Arc<Vec<(Option<String>, Value)>> = Arc::new(vec![
        (
            None,
            json!({
                "data": {
                    "repository": {
                        "issue": {
                            "state": "OPEN",
                            "timelineItems": {
                                "pageInfo": { "hasNextPage": true, "endCursor": "cursor_2" },
                                "nodes": [
                                    {
                                        "actor": { "login": "alice" },
                                        "label": { "name": READY_LABEL },
                                        "createdAt": "2026-05-12T09:00:00Z",
                                    }
                                ],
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
                        "issue": {
                            "state": "OPEN",
                            "timelineItems": {
                                "pageInfo": { "hasNextPage": false, "endCursor": null },
                                "nodes": [
                                    {
                                        "actor": { "login": "drive-by" },
                                        "label": { "name": READY_LABEL },
                                        "createdAt": "2026-05-12T11:00:00Z",
                                    }
                                ],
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

    struct PaginatedTimelineResponder {
        pages: Arc<Vec<(Option<String>, Value)>>,
        counts: Arc<Vec<AtomicUsize>>,
    }

    impl Respond for PaginatedTimelineResponder {
        fn respond(&self, req: &Request) -> ResponseTemplate {
            let body: Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(_) => {
                    return ResponseTemplate::new(400)
                        .set_body_string("test responder: malformed JSON request body");
                }
            };
            let cursor = match &body["variables"]["after"] {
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
                "test responder: unexpected after cursor {cursor:?}"
            ))
        }
    }

    Mock::given(method("POST"))
        .and(path("/graphql"))
        .respond_with(PaginatedTimelineResponder {
            pages: pages.clone(),
            counts: counts.clone(),
        })
        .mount(&server)
        .await;
    mount_permission(&server, "drive-by", "read").await;

    let tracker = GithubTracker::new(octocrab_for(&server)?, OWNER, REPO).with_trust_config(
        vec!["Owner".into(), "Member".into(), "Collaborator".into()],
        vec![],
    );
    let outcome = tracker
        .check_label_actor(LabelActorCtx {
            issue_number: 7,
            label: READY_LABEL.to_string(),
        })
        .await?;
    assert_eq!(
        outcome,
        TrustOutcome::Untrusted,
        "page 2's later applier must determine the verdict; truncating to page 1 would forge \
         a Trusted outcome from the earlier event",
    );
    for (idx, hit) in counts.iter().enumerate() {
        assert_eq!(
            hit.load(Ordering::SeqCst),
            1,
            "page {idx} must be fetched exactly once",
        );
    }
    Ok(())
}
