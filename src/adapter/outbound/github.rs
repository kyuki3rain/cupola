//! GitHub `Tracker` adapter.
//!
//! T2.2 only implements `list_open_issues`. The GitHub REST issues endpoint
//! returns both issues and pull requests in the same response (PRs carry a
//! `pull_request` link), so the adapter is responsible for filtering PRs out
//! before producing tracker-neutral [`OpenIssueRecord`]s.

use anyhow::{Context, Result, anyhow};
use async_trait::async_trait;
use octocrab::Octocrab;
use octocrab::models::issues::Issue;
use octocrab::params::State;
use serde_json::{Value, json};

use crate::application::ci_errors_input::CiErrorEntry;
use crate::application::port::tracker::{EnsureLabelOutcome, Tracker, TrackerProbe};
use crate::domain::snapshot::{CiStatus, PrState};
use crate::domain::task_weight::TaskWeight;
use crate::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, READY_LABEL, ReviewComment,
    ReviewThread, TrustOutcome,
};
use chrono::{DateTime, Utc};

const WEIGHT_LIGHT: &str = "weight:light";
const WEIGHT_MEDIUM: &str = "weight:medium";
const WEIGHT_HEAVY: &str = "weight:heavy";
const PER_PAGE: u8 = 100;
/// Defensive ceiling on the check-runs pagination loop in
/// [`GithubTracker::fetch_ci_failure_details`]. GitHub's REST
/// `total_count` field is authoritative under normal conditions, so the
/// cap exists only to keep a stuck or malformed paging response from
/// wedging a CI-failure fix spawn. 50 pages × 100 check runs/page =
/// 5000 check runs on a single head commit, far above any realistic
/// workflow matrix.
const CHECK_RUNS_PAGE_CAP: u32 = 50;
/// Check-run `conclusion` values that surface as a failing entry in
/// `ci_errors.txt`. Per the GitHub REST checks API, `conclusion` is
/// only meaningful when `status == "completed"`; runs still in
/// progress carry `conclusion: null` and are filtered out by virtue
/// of not matching any element here.
const FAILING_CONCLUSIONS: &[&str] = &["failure", "timed_out", "cancelled", "action_required"];
/// Defensive ceiling on the review-thread pagination loop. GitHub's
/// `pageInfo.hasNextPage` is authoritative, so under normal conditions
/// the loop terminates well before this bound; the cap exists only so a
/// backend bug returning a stuck cursor cannot wedge the polling cycle
/// in an infinite GraphQL loop. 50 pages × 100 threads/page = 5000
/// review threads, far above any realistic PR.
const REVIEW_THREADS_PAGE_CAP: u32 = 50;
/// Defensive ceiling on the `check_label_actor` timeline pagination
/// loop. The shape mirrors [`REVIEW_THREADS_PAGE_CAP`]: GitHub's
/// `pageInfo.hasNextPage` is authoritative under normal conditions, so
/// the cap exists only to keep a stuck-cursor backend bug from wedging
/// the polling cycle. 50 pages × 100 timeline items/page = 5000 label
/// events, far above any realistic issue.
const LABEL_TIMELINE_PAGE_CAP: u32 = 50;
/// GraphQL query for `observe_pr`. The `first: 100` page size is ported
/// from the legacy implementation; per `docs/architecture/world-snapshot.md`, v1
/// starts from those practical fetch caps and only revisits them under
/// measured pressure. Issue #119 widens the selection to every field
/// the tracker-neutral `PrObservation` carries — `state`, `mergeable`,
/// `headRefOid`, the `statusCheckRollup` aggregate, plus per-thread
/// resolved flag and per-comment `(author.login, authorAssociation,
/// body)` so the trust-filter rule from `world-snapshot.md`
/// (`has_review_comments`) is computable from a single round-trip.
///
/// Per-thread comments use a fixed `first: 100` cap matching
/// the legacy implementation's adapter constant. Per `world-snapshot.md`, v1 uses
/// the same practical cap until measurement proves a busier PR needs
/// per-comment cursoring.
const OBSERVE_PR_QUERY: &str = r#"query($owner: String!, $repo: String!, $pr: Int!, $threadAfter: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $pr) {
      state
      mergeable
      headRefOid
      reviewThreads(first: 100, after: $threadAfter) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          comments(first: 100) {
            nodes {
              id
              body
              author { login }
              authorAssociation
              createdAt
            }
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup { state }
          }
        }
      }
    }
  }
}"#;

/// GraphQL mutation posting one reply to a review thread. The thread is
/// addressed by node id, the same id `observe_pr` accumulates from
/// `reviewThreads.nodes.id`. Ported from the legacy implementation's
/// `reply_to_thread` mutation.
const REPLY_THREAD_MUTATION: &str = r#"mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: {
    pullRequestReviewThreadId: $threadId,
    body: $body
  }) {
    comment { id }
  }
}"#;

/// GraphQL mutation marking one review thread resolved. Idempotent on
/// the GitHub side — a thread that is already resolved returns the same
/// node without erroring. Ported from the legacy implementation's `resolve_thread`
/// mutation.
const RESOLVE_THREAD_MUTATION: &str = r#"mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}"#;

/// GraphQL query backing `check_label_actor`. One round-trip per page
/// pulls the issue state (used for the R-IT.13 closed-issue
/// short-circuit) and the `LABELED_EVENT` timeline projection (used to
/// resolve the actor who most recently applied the requested label).
/// `itemTypes: [LABELED_EVENT]` filters server-side so we never fetch
/// timeline noise the trust check would discard, keeping per-call
/// payloads flat even on issues with long discussion histories.
///
/// The `first: 100` page size mirrors `OBSERVE_PR_QUERY` and
/// the legacy implementation's timeline pagination, matching the practical
/// per-cycle observation budget documented in
/// `docs/architecture/world-snapshot.md` until measured pressure
/// proves otherwise.
const CHECK_LABEL_ACTOR_QUERY: &str = r#"query($owner: String!, $repo: String!, $issueNumber: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    issue(number: $issueNumber) {
      state
      timelineItems(first: 100, itemTypes: [LABELED_EVENT], after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ... on LabeledEvent {
            actor { login }
            label { name }
            createdAt
          }
        }
      }
    }
  }
}"#;

pub struct GithubTracker {
    client: Octocrab,
    owner: String,
    repo: String,
    /// Actor associations (`OWNER`, `MEMBER`, `COLLABORATOR`, ...)
    /// considered trusted for the ready-label trust check. Compared
    /// case-insensitively against the resolved label-actor association
    /// so operators can configure `["Owner", "Member"]` regardless of
    /// the GraphQL `authorAssociation` enum's uppercase vocabulary.
    /// Empty by default; the bootstrap layer (`start.rs` / `cli.rs`)
    /// projects the operator's `[tracker]` config in via
    /// [`Self::with_trust_config`].
    trusted_associations: Vec<String>,
    /// Per-author login allow-list considered trusted for the
    /// ready-label trust check. Compared case-sensitively because
    /// GitHub logins are case-sensitive in the API surface and
    /// lower-casing here would let a stray capitalisation in config
    /// silently match the wrong account. Empty by default for the same
    /// reason as [`Self::trusted_associations`].
    trusted_reviewers: Vec<String>,
}

impl GithubTracker {
    pub fn new(client: Octocrab, owner: impl Into<String>, repo: impl Into<String>) -> Self {
        Self {
            client,
            owner: owner.into(),
            repo: repo.into(),
            trusted_associations: Vec::new(),
            trusted_reviewers: Vec::new(),
        }
    }

    /// Inject the operator-configured trust allow-lists used by
    /// [`Tracker::check_label_actor`]. Builder-shaped so existing
    /// `new(...)` call sites under `tests/` (which exercise the
    /// non-trust surface) keep compiling while the bootstrap layer
    /// (`start.rs` / `cli.rs`) wires the real config in.
    ///
    /// Trust judgement at the adapter is the OR of the two allow-lists
    /// per `docs/architecture/tracker.md` (R-IT.11): a label-actor
    /// passes when either its association is in `trusted_associations`
    /// (case-insensitive) or its login is in `trusted_reviewers`
    /// (case-sensitive).
    pub fn with_trust_config(
        mut self,
        trusted_associations: Vec<String>,
        trusted_reviewers: Vec<String>,
    ) -> Self {
        self.trusted_associations = trusted_associations;
        self.trusted_reviewers = trusted_reviewers;
        self
    }

    /// Issue one GraphQL mutation and verify the response carries no
    /// top-level `errors` array, with adapter-flavoured context so
    /// operators can localise failures to the mutation that produced
    /// them. Used by `reply_and_resolve_thread` for the reply / resolve
    /// pair, where every leg shares the same "post + check errors"
    /// shape.
    async fn run_graphql_mutation(
        &self,
        query: &str,
        variables: Value,
        mutation_label: &str,
        thread_id: &str,
    ) -> Result<()> {
        let payload = json!({
            "query": query,
            "variables": variables,
        });
        let response: Value = self.client.graphql(&payload).await.with_context(|| {
            format!(
                "POST /graphql for {mutation_label}(thread_id={thread_id:?}) on {}/{} failed",
                self.owner, self.repo,
            )
        })?;
        if let Some(errors) = response.get("errors").and_then(Value::as_array)
            && !errors.is_empty()
        {
            let messages: Vec<&str> = errors
                .iter()
                .filter_map(|e| e.get("message").and_then(Value::as_str))
                .collect();
            return Err(anyhow!(
                "GraphQL errors on {mutation_label}(thread_id={thread_id:?}) on {}/{}: {}",
                self.owner,
                self.repo,
                messages.join("; "),
            ));
        }
        Ok(())
    }

    /// Fetch `username`'s repository permission via
    /// `GET /repos/{owner}/{repo}/collaborators/{username}/permission`.
    /// Used by [`Tracker::check_label_actor`] to resolve the
    /// label-actor's role for the `trusted_associations` check.
    ///
    /// A 404 means the user is not a collaborator on the repo — the
    /// permission API surfaces this as a hard error, but for trust
    /// purposes "non-collaborator" maps cleanly to the `read` level
    /// (which downstream becomes [`AuthorAssociationLevel::None`]).
    /// This mirrors the legacy implementation's `fetch_user_permission`.
    async fn fetch_user_permission(&self, username: &str) -> Result<RepoPermission> {
        let route = format!(
            "/repos/{}/{}/collaborators/{}/permission",
            self.owner, self.repo, username,
        );
        let attempt: octocrab::Result<serde_json::Value> =
            self.client.get(&route, None::<&()>).await;
        let body = match attempt {
            Ok(body) => body,
            Err(octocrab::Error::GitHub { source, .. }) if source.status_code.as_u16() == 404 => {
                return Ok(RepoPermission::Read);
            }
            Err(err) => {
                return Err(err).with_context(|| {
                    format!(
                        "GET {} failed while resolving label-actor permission on {}/{}",
                        route, self.owner, self.repo,
                    )
                });
            }
        };
        Ok(match body["permission"].as_str().unwrap_or("none") {
            "admin" => RepoPermission::Admin,
            "maintain" => RepoPermission::Maintain,
            "write" => RepoPermission::Write,
            "triage" => RepoPermission::Triage,
            _ => RepoPermission::Read,
        })
    }

    /// Look up the first open PR whose head ref matches `full_head`
    /// (the `owner:branch` form GitHub expects on `?head=`). Returns
    /// `Ok(None)` when no open PR matches. Used both for the
    /// pre-create lookup and for the duplicate-422 re-query in
    /// `create_or_find_pr`.
    async fn find_open_pr_number_on_head(&self, full_head: &str) -> Result<Option<u64>> {
        let page = self
            .client
            .pulls(&self.owner, &self.repo)
            .list()
            .state(State::Open)
            .head(full_head.to_string())
            .per_page(1)
            .send()
            .await
            .with_context(|| {
                format!(
                    "GET /repos/{}/{}/pulls?state=open&head={} failed",
                    self.owner, self.repo, full_head,
                )
            })?;
        Ok(page.items.into_iter().next().map(|pr| pr.number))
    }
}

#[async_trait]
impl Tracker for GithubTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        let first = self
            .client
            .issues(&self.owner, &self.repo)
            .list()
            .state(State::Open)
            .per_page(PER_PAGE)
            .send()
            .await
            .with_context(|| {
                format!(
                    "GET /repos/{}/{}/issues?state=open failed",
                    self.owner, self.repo
                )
            })?;

        let issues = self.client.all_pages(first).await.with_context(|| {
            format!(
                "paginating /repos/{}/{}/issues?state=open failed",
                self.owner, self.repo
            )
        })?;

        Ok(issues
            .into_iter()
            .filter(|issue| issue.pull_request.is_none())
            .map(map_issue)
            .collect())
    }

    /// Trust-check the actor who most recently applied `ctx.label` to
    /// `ctx.issue_number`.
    ///
    /// Per `docs/architecture/tracker.md` (Trust judgement) and
    /// `docs/requirements.md` (R-IT.11–14), the verdict is the OR of:
    ///
    /// 1. actor login is in [`Self::trusted_reviewers`] (case-sensitive)
    /// 2. actor association is in [`Self::trusted_associations`]
    ///    (case-insensitive)
    ///
    /// Closed issues short-circuit to `Untrusted` regardless of policy
    /// (R-IT.13) — a closed issue cannot drive Decide into
    /// `InitializeWorkspace`, so refetching the actor's association
    /// would burn the per-issue trust-check budget on a verdict that is
    /// already decided.
    ///
    /// One GraphQL round-trip (paginated) fetches both the issue state
    /// and the `LABELED_EVENT` timeline projection in the same call.
    /// `trusted_reviewers` is consulted before the permission lookup so
    /// the common copilot-bot-as-reviewer path costs zero extra REST
    /// calls. Otherwise a single REST GET against the collaborator
    /// permission endpoint resolves the actor's association.
    ///
    /// Failure semantics (per `docs/architecture/tracker.md`): `Err`
    /// here is a cycle-skip signal, never a forged `Untrusted`. Backend
    /// errors (GraphQL, REST), a missing `LABELED_EVENT` for the
    /// requested label (the label is present but the timeline has no
    /// matching event — a tracker-side anomaly), and a stuck-cursor
    /// timeline all surface as `Err`. The
    /// [`LABEL_TIMELINE_PAGE_CAP`] is a defensive ceiling; in practice
    /// `pageInfo.hasNextPage` terminates the loop well before it.
    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        // GitHub GraphQL `Int` is a signed 32-bit integer. Mirror the
        // up-front guard in `observe_pr` so an unrealistic issue number
        // surfaces a clear failure here, where the cause is local,
        // rather than as an opaque GraphQL type error mid-cycle.
        let issue_number_i32: i32 = i32::try_from(ctx.issue_number).map_err(|_| {
            anyhow!(
                "check_label_actor issue_number {} on {}/{} does not fit GitHub GraphQL Int \
                 (i32); cannot encode as the $issueNumber variable",
                ctx.issue_number,
                self.owner,
                self.repo,
            )
        })?;

        let mut cursor: Option<String> = None;
        let mut issue_state: Option<IssueStateView> = None;
        let mut latest_match: Option<(String, DateTime<Utc>)> = None;

        for page_index in 0..LABEL_TIMELINE_PAGE_CAP {
            let after = match &cursor {
                Some(c) => Value::String(c.clone()),
                None => Value::Null,
            };
            let payload = json!({
                "query": CHECK_LABEL_ACTOR_QUERY,
                "variables": {
                    "owner": self.owner,
                    "repo": self.repo,
                    "issueNumber": issue_number_i32,
                    "after": after,
                },
            });

            let response: Value = self.client.graphql(&payload).await.with_context(|| {
                format!(
                    "POST /graphql for check_label_actor(issue=#{}, label={:?}) on {}/{} page {} failed",
                    ctx.issue_number, ctx.label, self.owner, self.repo, page_index,
                )
            })?;

            if let Some(errors) = response.get("errors").and_then(Value::as_array)
                && !errors.is_empty()
            {
                let messages: Vec<&str> = errors
                    .iter()
                    .filter_map(|e| e.get("message").and_then(Value::as_str))
                    .collect();
                return Err(anyhow!(
                    "GraphQL errors on check_label_actor(issue=#{}, label={:?}) on {}/{}: {}",
                    ctx.issue_number,
                    ctx.label,
                    self.owner,
                    self.repo,
                    messages.join("; "),
                ));
            }

            let issue_node = &response["data"]["repository"]["issue"];
            if issue_node.is_null() {
                // A null `issue` node is the GitHub GraphQL signal that
                // the issue does not exist on the configured repo.
                // Per the failure-semantics table in `tracker.md`,
                // `Err` here cycle-skips this issue rather than
                // forging `Untrusted` — Collect drops the row, Decide
                // never sees it.
                return Err(anyhow!(
                    "check_label_actor(issue=#{}, label={:?}) on {}/{}: GraphQL reports the issue \
                     does not exist; refusing to forge an Untrusted verdict",
                    ctx.issue_number,
                    ctx.label,
                    self.owner,
                    self.repo,
                ));
            }

            // The issue `state` field is identical across every page
            // (issues do not change state mid-pagination), so we parse
            // it once on page 1 and reuse the result. Strict validation
            // (`OPEN` / `CLOSED` only) matches the rule `parse_pr_header`
            // applies to `pullRequest.state`: a missing or unrecognised
            // value would otherwise be treated as "open" and silently
            // bypass the R-IT.13 short-circuit on malformed data.
            //
            // When the state is `CLOSED` we return `Untrusted` here,
            // before continuing to paginate the timeline. The actor
            // identity does not influence the verdict for closed issues,
            // so fetching additional `LABELED_EVENT` pages would just
            // burn per-cycle observation budget on a verdict that is
            // already decided.
            if issue_state.is_none() {
                let state_str = issue_node["state"].as_str().ok_or_else(|| {
                    anyhow!(
                        "check_label_actor(issue=#{}, label={:?}) on {}/{}: GraphQL response is \
                         missing or has non-string issue.state; refusing to default and risk \
                         skipping the closed-issue trust short-circuit",
                        ctx.issue_number,
                        ctx.label,
                        self.owner,
                        self.repo,
                    )
                })?;
                let state = match state_str {
                    "OPEN" => IssueStateView::Open,
                    "CLOSED" => IssueStateView::Closed,
                    other => {
                        return Err(anyhow!(
                            "check_label_actor(issue=#{}, label={:?}) on {}/{}: GraphQL response \
                             has unrecognised issue.state {:?} (expected OPEN | CLOSED); refusing \
                             to forge a verdict on malformed data",
                            ctx.issue_number,
                            ctx.label,
                            self.owner,
                            self.repo,
                            other,
                        ));
                    }
                };
                if state == IssueStateView::Closed {
                    return Ok(TrustOutcome::Untrusted);
                }
                issue_state = Some(state);
            }

            let timeline = &issue_node["timelineItems"];
            if let Some(nodes) = timeline["nodes"].as_array() {
                for node in nodes {
                    if let Some(parsed) = parse_labeled_event(node, &ctx.label) {
                        match &latest_match {
                            Some((_, prev)) if *prev >= parsed.created_at => {}
                            _ => latest_match = Some((parsed.actor_login, parsed.created_at)),
                        }
                    }
                }
            }

            let has_next = timeline["pageInfo"]["hasNextPage"]
                .as_bool()
                .ok_or_else(|| {
                    anyhow!(
                        "check_label_actor(issue=#{}, label={:?}) on {}/{} page {}: GraphQL \
                         response is missing or has non-bool timelineItems.pageInfo.hasNextPage; \
                         refusing to risk a truncated label-event list",
                        ctx.issue_number,
                        ctx.label,
                        self.owner,
                        self.repo,
                        page_index,
                    )
                })?;
            if !has_next {
                // The closed-issue short-circuit fires on page 1 above,
                // so by the time `hasNextPage=false` ends the loop here
                // the issue is guaranteed `OPEN` and we only need the
                // latest-matching-label-event verdict.
                let actor_login = match latest_match {
                    Some((login, _)) => login,
                    None => {
                        return Err(anyhow!(
                            "check_label_actor(issue=#{}, label={:?}) on {}/{}: no LABELED_EVENT \
                             found for the requested label in the timeline; the label is reported \
                             present on the issue but the timeline carries no matching event \
                             (tracker-side anomaly, cycle-skip)",
                            ctx.issue_number,
                            ctx.label,
                            self.owner,
                            self.repo,
                        ));
                    }
                };

                // Per-author allow-list is checked first so the common
                // bot-reviewer path (e.g. `copilot-pull-request-reviewer`)
                // short-circuits without burning the REST permission call.
                if self.trusted_reviewers.iter().any(|r| r == &actor_login) {
                    return Ok(TrustOutcome::Trusted);
                }

                let permission = self.fetch_user_permission(&actor_login).await?;
                let association =
                    permission_to_author_association(permission, &actor_login, &self.owner);
                if self
                    .trusted_associations
                    .iter()
                    .any(|a| a.eq_ignore_ascii_case(&association))
                {
                    return Ok(TrustOutcome::Trusted);
                }
                return Ok(TrustOutcome::Untrusted);
            }
            match timeline["pageInfo"]["endCursor"].as_str() {
                Some(next) => cursor = Some(next.to_string()),
                None => {
                    return Err(anyhow!(
                        "check_label_actor(issue=#{}, label={:?}) on {}/{} page {}: GraphQL \
                         reported hasNextPage=true with a null endCursor; refusing to act on a \
                         truncated label-event list",
                        ctx.issue_number,
                        ctx.label,
                        self.owner,
                        self.repo,
                        page_index,
                    ));
                }
            }
        }

        Err(anyhow!(
            "check_label_actor(issue=#{}, label={:?}) on {}/{} hit the {}-page timeline cap; \
             refusing to loop further on a likely stuck cursor",
            ctx.issue_number,
            ctx.label,
            self.owner,
            self.repo,
            LABEL_TIMELINE_PAGE_CAP,
        ))
    }

    /// Search-then-create idempotency for design / impl PR creation, per
    /// `docs/architecture/tracker.md`:
    ///
    /// 1. ask GitHub for any open PR on `req.head`
    /// 2. if found, return its number unchanged (closed PRs do not count)
    /// 3. otherwise create a new PR and return its number
    /// 4. if the create races and GitHub returns the duplicate-PR variant
    ///    of 422, re-query open PRs on `req.head` and return the racing
    ///    PR's number — this keeps `CreatePr` idempotent under the
    ///    re-fire-after-crash semantics in `docs/architecture/decision.md`
    ///
    /// The design PR ownership rule from the same doc is honoured by
    /// stripping GitHub auto-close keywords from the body when
    /// `req.strip_close_keywords` is set, so a merged design PR does not
    /// auto-close the parent issue (the issue lifecycle is owned by cupola).
    async fn create_or_find_pr(&self, req: CreatePrRequest) -> Result<u64> {
        let full_head = format!("{}:{}", self.owner, req.head);
        if let Some(number) = self.find_open_pr_number_on_head(&full_head).await? {
            return Ok(number);
        }

        let body = if req.strip_close_keywords {
            strip_closing_keywords(&req.body)
        } else {
            req.body.clone()
        };

        let create_attempt = self
            .client
            .pulls(&self.owner, &self.repo)
            .create(&req.title, &req.head, &req.base)
            .body(body)
            .send()
            .await;

        match create_attempt {
            Ok(created) => Ok(created.number),
            Err(err) if is_duplicate_pr_error(&err) => {
                // Another caller (or our own re-fire after a crash before
                // pr_number persisted) won the race between (1) and (3).
                // Re-query the open PR on head and return that number;
                // this branch is the explicit T6.3 idempotency contract.
                self.find_open_pr_number_on_head(&full_head)
                    .await
                    .with_context(|| {
                        format!(
                            "re-query of open PR on head {} after duplicate-422 from POST /repos/{}/{}/pulls failed",
                            full_head, self.owner, self.repo,
                        )
                    })?
                    .ok_or_else(|| {
                        anyhow!(
                            "POST /repos/{}/{}/pulls returned duplicate-PR 422 for head {} but the follow-up list returned no open PR",
                            self.owner, self.repo, full_head,
                        )
                    })
            }
            Err(err) => Err(err).with_context(|| {
                format!(
                    "POST /repos/{}/{}/pulls failed (head {}, base {})",
                    self.owner, self.repo, req.head, req.base,
                )
            }),
        }
    }

    /// Observe one PR via a single GraphQL round-trip per page,
    /// cursor-paginating review threads to completion.
    ///
    /// Per `docs/architecture/tracker.md`, observation is the batched
    /// unit for trust-sensitive PR-side data; the v1 contract requires
    /// every review thread to be returned, not just the first page.
    /// Issue #119 widens the surface from "thread ids only" to every
    /// field the tracker-neutral `PrObservation` carries: `state`,
    /// `mergeable`, `head_sha`, `ci_status`, plus per-thread resolved
    /// flag and per-comment `(author, association, body)` so Collect
    /// can compute `has_review_comments` from one round-trip.
    ///
    /// Per-PR fields (`state`, `mergeable`, `headRefOid`, the
    /// `statusCheckRollup` aggregate) are parsed from the first page
    /// only; subsequent pages contribute additional review-thread
    /// nodes. The page-1-vs-rest split mirrors the legacy pattern
    /// — re-deriving these constants on every page would burn the
    /// observation budget for no behavioural gain.
    ///
    /// Returns `Ok(None)` when GitHub reports the PR does not exist
    /// (the GraphQL `pullRequest` node is null). The
    /// [`REVIEW_THREADS_PAGE_CAP`] is a defensive ceiling against a
    /// stuck-cursor backend bug; in practice `pageInfo.hasNextPage`
    /// terminates the loop well before it.
    async fn observe_pr(&self, pr_number: u64) -> Result<Option<PrObservation>> {
        // GitHub GraphQL's `Int` scalar is a signed 32-bit integer
        // (https://docs.github.com/en/graphql/reference/scalars#int).
        // The schema declares `$pr: Int!`, so a `u64` that exceeds
        // `i32::MAX` would otherwise be serialised into a JSON number
        // GitHub rejects with an opaque GraphQL type error mid-cycle.
        // Convert up-front and surface the cycle-skip signal here, where
        // the failure mode is clear, rather than at the network seam.
        let pr_number_i32: i32 = i32::try_from(pr_number).map_err(|_| {
            anyhow!(
                "observe_pr pr_number {pr_number} on {}/{} does not fit GitHub GraphQL Int (i32); \
                 cannot encode as the $pr variable",
                self.owner,
                self.repo,
            )
        })?;
        let mut threads: Vec<ReviewThread> = Vec::new();
        let mut cursor: Option<String> = None;
        let mut header: Option<PrHeader> = None;

        for page_index in 0..REVIEW_THREADS_PAGE_CAP {
            let after = match &cursor {
                Some(c) => Value::String(c.clone()),
                None => Value::Null,
            };
            let payload = json!({
                "query": OBSERVE_PR_QUERY,
                "variables": {
                    "owner": self.owner,
                    "repo": self.repo,
                    "pr": pr_number_i32,
                    "threadAfter": after,
                },
            });

            let response: Value = self.client.graphql(&payload).await.with_context(|| {
                format!(
                    "POST /graphql for observe_pr(pr={pr_number}) on {}/{} page {} failed",
                    self.owner, self.repo, page_index,
                )
            })?;

            if let Some(errors) = response.get("errors").and_then(Value::as_array)
                && !errors.is_empty()
            {
                let messages: Vec<&str> = errors
                    .iter()
                    .filter_map(|e| e.get("message").and_then(Value::as_str))
                    .collect();
                return Err(anyhow!(
                    "GraphQL errors observing PR #{} on {}/{}: {}",
                    pr_number,
                    self.owner,
                    self.repo,
                    messages.join("; "),
                ));
            }

            let pr_node = &response["data"]["repository"]["pullRequest"];
            if pr_node.is_null() {
                return Ok(None);
            }

            // Header fields land once on page 1. Subsequent pages share
            // the same selection set (so the JSON still carries them)
            // but parsing them again would just re-derive identical
            // values; matching the legacy page-1-only convention
            // keeps the per-page parse cost flat.
            if header.is_none() {
                header = Some(parse_pr_header(
                    pr_node,
                    pr_number,
                    &self.owner,
                    &self.repo,
                )?);
            }

            let review_threads = &pr_node["reviewThreads"];
            if let Some(nodes) = review_threads["nodes"].as_array() {
                for node in nodes {
                    if let Some(thread) = parse_review_thread(node) {
                        threads.push(thread);
                    }
                }
            }

            // The pagination loop's correctness requirement is "fetch
            // to completion", so a missing or non-bool `hasNextPage`
            // cannot be silently treated as `false` — that would
            // truncate the thread list and be exactly the regression
            // this loop is here to prevent. Surface it as `Err`
            // (cycle-skip) instead.
            let has_next = review_threads["pageInfo"]["hasNextPage"]
                .as_bool()
                .ok_or_else(|| {
                    anyhow!(
                        "observe_pr(pr={}) on {}/{} page {}: GraphQL response is missing or has \
                         non-bool reviewThreads.pageInfo.hasNextPage; refusing to risk a truncated \
                         review-thread list",
                        pr_number,
                        self.owner,
                        self.repo,
                        page_index,
                    )
                })?;
            if !has_next {
                // `header` is populated above on the first iteration
                // and never reset, so by the time `hasNextPage=false`
                // breaks the loop it is always `Some`. The match is a
                // belt-and-braces guard that avoids `expect()` (banned
                // by clippy) while keeping the success branch the
                // common case.
                return match header {
                    Some(h) => Ok(Some(PrObservation::new(
                        h.state,
                        h.mergeable,
                        h.head_sha,
                        threads,
                        h.ci_status,
                    ))),
                    None => Err(anyhow!(
                        "observe_pr(pr={}) on {}/{} page {}: header was not parsed before \
                         hasNextPage=false; this is a logic bug in the pagination loop",
                        pr_number,
                        self.owner,
                        self.repo,
                        page_index,
                    )),
                };
            }
            match review_threads["pageInfo"]["endCursor"].as_str() {
                Some(next) => cursor = Some(next.to_string()),
                None => {
                    // `hasNextPage=true` with a null `endCursor` is a
                    // backend anomaly: there are more threads but no
                    // cursor to fetch them. Returning `Ok(Some(..))`
                    // here would silently truncate the thread list,
                    // which is precisely the regression this loop
                    // exists to prevent. Surface `Err` so Collect skips
                    // this PR for the cycle and retries on the next.
                    return Err(anyhow!(
                        "observe_pr(pr={}) on {}/{} page {}: GraphQL reported hasNextPage=true \
                         with a null endCursor; refusing to return a truncated review-thread list",
                        pr_number,
                        self.owner,
                        self.repo,
                        page_index,
                    ));
                }
            }
        }

        Err(anyhow!(
            "observe_pr(pr={}) on {}/{} hit the {}-page review-thread cap; \
             refusing to loop further on a likely stuck cursor",
            pr_number,
            self.owner,
            self.repo,
            REVIEW_THREADS_PAGE_CAP,
        ))
    }

    /// Idempotent close of an issue via
    /// `PATCH /repos/{owner}/{repo}/issues/{issue_number}` with
    /// `state=closed`.
    ///
    /// Per `docs/architecture/tracker.md` (Backend implementations →
    /// GitHub adapter → "REST for `list_open_issues`, label/close
    /// operations"), the close path uses REST rather than GraphQL: it is
    /// a single-shot state mutation that does not benefit from GraphQL's
    /// batching, and GitHub's REST `update issue` endpoint already
    /// satisfies the idempotency contract — patching state to `closed`
    /// on an already-closed issue returns the issue unchanged with a 200,
    /// not an error.
    ///
    /// `octocrab`'s `issues.update(n).state(Closed)` wraps that endpoint;
    /// errors here are wrapped with adapter-flavoured context so an
    /// operator reading `cupola logs` can localise a `Completed`-state
    /// retry that is not landing.
    async fn close_issue(&self, issue_number: u64) -> Result<()> {
        self.client
            .issues(&self.owner, &self.repo)
            .update(issue_number)
            .state(octocrab::models::IssueState::Closed)
            .send()
            .await
            .with_context(|| {
                format!(
                    "PATCH /repos/{}/{}/issues/{} state=closed failed",
                    self.owner, self.repo, issue_number,
                )
            })?;
        Ok(())
    }

    /// Idempotent close of a pull request via
    /// `PATCH /repos/{owner}/{repo}/pulls/{pr_number}` with
    /// `state=closed`.
    ///
    /// Per `docs/architecture/tracker.md`, this is the precondition
    /// `cupola reset --hard` (T7.8) builds on: a hard reset must close
    /// every recorded Design / Impl PR before clearing local PR
    /// references, so the next attempt sees a clean tracker slate. The
    /// trait docstring at `src/application/port/tracker.rs` documents
    /// the idempotency contract:
    ///
    /// - open PR  -> close it.
    /// - already closed PR -> success (GitHub returns 200 with the PR
    ///   unchanged on `state: closed`).
    /// - already merged PR -> success (GitHub returns 200; the merged
    ///   flag stays true while `state` is already `closed`).
    /// - PR not found (404) -> success with a `tracing::warn!`. Hard
    ///   reset is fundamentally a cleanup operation and a PR that does
    ///   not exist *is* the desired end state; surfacing 404 as `Err`
    ///   would permanently wedge `reset --hard` for any issue whose
    ///   `process_runs.pr_number` references a deleted PR.
    ///
    /// Every other backend failure (including 5xx) surfaces as `Err`
    /// with adapter-flavoured context so the strict-ordering rule in
    /// `reset.md` aborts the hard-reset for that issue before any
    /// DB-clear writes, and the operator reading `cupola logs` can
    /// localise the failing PR number.
    async fn close_pr(&self, pr_number: u64) -> Result<()> {
        match self
            .client
            .pulls(&self.owner, &self.repo)
            .update(pr_number)
            .state(octocrab::params::pulls::State::Closed)
            .send()
            .await
        {
            Ok(_) => Ok(()),
            Err(octocrab::Error::GitHub { source, .. }) if source.status_code.as_u16() == 404 => {
                tracing::warn!(
                    pr_number,
                    owner = %self.owner,
                    repo = %self.repo,
                    "close_pr: GitHub returned 404; the PR is already gone, treating as the \
                     cleanup-completed end state",
                );
                Ok(())
            }
            Err(err) => Err(err).with_context(|| {
                format!(
                    "PATCH /repos/{}/{}/pulls/{} state=closed failed",
                    self.owner, self.repo, pr_number,
                )
            }),
        }
    }

    /// Remove `label` from issue `issue_number` via GitHub REST
    /// `DELETE /repos/:owner/:repo/issues/:issue_number/labels/:label`.
    ///
    /// Per the trait docstring at `src/application/port/tracker.rs`,
    /// `remove_label` is the write half of
    /// [`crate::domain::decision::TrackerAction::RejectUntrustedReadyIssue`]:
    /// once an untrusted actor's `agent:ready` is detected (H1
    /// `check_label_actor`, #155), Execute peels the label off so the
    /// next cycle does not re-fire the same reject action. The H2 stub
    /// previously returned `Err` here so the action's best-effort
    /// warning path stayed honest while the real adapter was pending;
    /// this implementation closes that gap (H2 / A-T.2 / P-T.2 in the
    /// 2026-05-12 gap analysis).
    ///
    /// Failure semantics from `docs/architecture/tracker.md` and the
    /// trait docstring:
    ///
    /// - 200 -> `Ok(())`. GitHub returns the issue's remaining labels;
    ///   the adapter discards the body because the caller only needs
    ///   the success signal.
    /// - 404 -> `Ok(())`. Per the trait docstring, "Adapters should
    ///   treat 'label not present' as success (idempotent removal) so
    ///   a redundant cycle does not error." The 404 covers two
    ///   harmless cases: the label was already removed in a prior
    ///   cycle, and the issue itself has no labels of that name.
    ///   Returning `Err` here would re-fire the reject action's
    ///   warning every cycle for a label that is already absent.
    /// - other -> `Err` with adapter-flavoured context (issue number
    ///   + label + repo coords) so an operator reading `cupola logs`
    ///   can localise the failing call. `tracker_actions` are
    ///   best-effort per `docs/architecture/decision.md`, so the
    ///   caller (Execute) logs the failure and keeps going on other
    ///   actions for the same issue; the next cycle re-tries.
    ///
    /// Label percent-encoding for the URL path is delegated to
    /// `octocrab::issues::IssueHandler::remove_label`, which uses
    /// `utf8_percent_encode(label, NON_ALPHANUMERIC)` — so labels
    /// containing `:` (the production `agent:ready` separator) reach
    /// GitHub as `agent%3Aready` without the adapter having to encode
    /// them itself.
    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        match self
            .client
            .issues(&self.owner, &self.repo)
            .remove_label(issue_number, label)
            .await
        {
            Ok(_) => Ok(()),
            Err(octocrab::Error::GitHub { source, .. }) if source.status_code.as_u16() == 404 => {
                // GitHub returns 404 for both "label is not currently
                // applied to this issue" and "the issue itself does
                // not exist". The trait docstring's idempotency
                // contract covers both: a missing-issue 404 surfacing
                // as Err would re-fire the reject action's warning
                // every cycle for an issue that already cannot be
                // reached, which is the same hot-loop the
                // missing-label case guards against.
                tracing::debug!(
                    issue_number,
                    label,
                    owner = %self.owner,
                    repo = %self.repo,
                    "remove_label: GitHub returned 404 (issue or label not found); treating as \
                     idempotent success per the trait docstring",
                );
                Ok(())
            }
            Err(err) => Err(err).with_context(|| {
                format!(
                    "DELETE /repos/{}/{}/issues/{}/labels/{} failed",
                    self.owner, self.repo, issue_number, label,
                )
            }),
        }
    }

    /// Reply to one review thread and optionally resolve it via two
    /// GraphQL mutations.
    ///
    /// Per `docs/architecture/tracker.md`, this is the write half of
    /// the review-fixing loop. The reply mutation
    /// (`addPullRequestReviewThreadReply`) always fires; the resolve
    /// mutation (`resolveReviewThread`) only fires when `resolved` is
    /// true. If the reply leg fails the resolve leg is not attempted —
    /// resolving a thread without successfully posting the reply would
    /// silence further reviewer attention without leaving any record
    /// of what was supposedly addressed.
    ///
    /// `pr_number` is unused on the GitHub side (the thread node id
    /// alone is enough to address the mutation target) but stays in
    /// the trait surface for adapter portability — see the trait
    /// docstring.
    async fn reply_and_resolve_thread(
        &self,
        pr_number: u64,
        thread_id: &str,
        body: &str,
        resolved: bool,
    ) -> Result<()> {
        let _ = pr_number;
        self.run_graphql_mutation(
            REPLY_THREAD_MUTATION,
            json!({ "threadId": thread_id, "body": body }),
            "addPullRequestReviewThreadReply",
            thread_id,
        )
        .await?;

        if resolved {
            self.run_graphql_mutation(
                RESOLVE_THREAD_MUTATION,
                json!({ "threadId": thread_id }),
                "resolveReviewThread",
                thread_id,
            )
            .await?;
        }

        Ok(())
    }

    /// Drive the `cupola doctor` `tracker token` row by hitting
    /// `GET /user`. Surfaces the authenticated login so the row can
    /// render `authenticated as <login>`. Per
    /// `docs/commands/doctor.md`, this verifies basic authentication
    /// only — write-scope coverage is intentionally out of scope.
    async fn probe(&self) -> Result<TrackerProbe> {
        let user = self
            .client
            .current()
            .user()
            .await
            .with_context(|| format!("GET /user failed for {}/{}", self.owner, self.repo))?;
        Ok(TrackerProbe {
            identity: Some(user.login),
        })
    }

    /// Fetch failing check runs on the PR's current head commit and
    /// project them into [`CiErrorEntry`] rows the writer can
    /// materialise into `ci_errors.txt`. Implements A-AR.2 (gap
    /// analysis 2026-05-12).
    ///
    /// Two REST calls per invocation:
    ///
    /// 1. `GET /repos/{owner}/{repo}/pulls/{pr_number}` — resolve the
    ///    PR's head SHA. The cycle dispatcher already has a
    ///    `PrSnapshot` in hand, but `pr_observation.head_sha` is not
    ///    plumbed through to `build_inputs_for_spawn` yet (it lands
    ///    with the slice that needs it for branch-state checks). A
    ///    second REST hop is cheap and keeps this method
    ///    self-contained.
    /// 2. `GET /repos/{owner}/{repo}/commits/{sha}/check-runs` —
    ///    paginated, filtered server-side by `filter=latest` so
    ///    re-runs surface only the most recent attempt per check
    ///    name. `failing` would be ideal, but `filter=latest` plus
    ///    a client-side conclusion filter is the contract the GitHub
    ///    REST API guarantees across check-run providers (some
    ///    third-party apps do not honour `status=failure`-style
    ///    filters even when documented).
    ///
    /// Conclusion filter:
    ///
    /// Only check runs whose `conclusion` is in
    /// [`FAILING_CONCLUSIONS`] flow into the returned vector. Runs
    /// still in progress (`conclusion: null`) and successful runs
    /// (`conclusion: "success"` / `"neutral"` / `"skipped"`) are
    /// dropped so `ci_errors.txt` only surfaces what the agent can
    /// act on, matching the trait docstring's filtering contract.
    ///
    /// Failure semantics:
    ///
    /// Per `docs/architecture/tracker.md` and the trait docstring,
    /// an `Err` here is a cycle-skip signal. Backend errors at
    /// either REST hop, and a stuck-cursor pagination response,
    /// surface as `Err`; the next cycle re-fires the fix-spawn
    /// path. A 404 on the PR head fetch is propagated as `Err` as
    /// well — a fix spawn against a non-existent PR is a precondition
    /// violation Decide should never produce, but if it does the
    /// cycle dispatcher logging the cause is more useful than
    /// silently materialising an empty `ci_errors.txt`.
    async fn fetch_ci_failure_details(&self, pr_number: u64) -> Result<Vec<CiErrorEntry>> {
        let pr = self
            .client
            .pulls(&self.owner, &self.repo)
            .get(pr_number)
            .await
            .with_context(|| {
                format!(
                    "GET /repos/{}/{}/pulls/{} failed while resolving head SHA for \
                     fetch_ci_failure_details",
                    self.owner, self.repo, pr_number,
                )
            })?;
        let head_sha = pr.head.sha;

        let mut entries: Vec<CiErrorEntry> = Vec::new();
        let mut page: u32 = 1;
        loop {
            if page > CHECK_RUNS_PAGE_CAP {
                return Err(anyhow!(
                    "fetch_ci_failure_details(pr={}) on {}/{}: check-runs pagination exceeded {} \
                     pages; refusing to loop further on a likely stuck cursor",
                    pr_number,
                    self.owner,
                    self.repo,
                    CHECK_RUNS_PAGE_CAP,
                ));
            }
            let route = format!(
                "/repos/{}/{}/commits/{}/check-runs?per_page={}&page={}&filter=latest",
                self.owner, self.repo, head_sha, PER_PAGE, page,
            );
            let body: Value = self
                .client
                .get(&route, None::<&()>)
                .await
                .with_context(|| {
                    format!(
                        "GET {} failed while fetching CI failure details for PR #{} on {}/{}",
                        route, pr_number, self.owner, self.repo,
                    )
                })?;

            let runs = body["check_runs"].as_array().ok_or_else(|| {
                anyhow!(
                    "fetch_ci_failure_details(pr={}) on {}/{}: response is missing or has \
                     non-array check_runs; refusing to fall back to an empty result that would \
                     hide a backend anomaly",
                    pr_number,
                    self.owner,
                    self.repo,
                )
            })?;
            let page_len = runs.len();
            for run in runs {
                let conclusion = match run["conclusion"].as_str() {
                    Some(c) => c,
                    None => continue,
                };
                if !FAILING_CONCLUSIONS.contains(&conclusion) {
                    continue;
                }
                // A missing or empty `name` on a failing check run is
                // a backend anomaly: rendering it would produce a
                // malformed `## ` markdown header in `ci_errors.txt`
                // that hides the underlying problem. Skip the run
                // with a WARN that carries PR + route + page + the
                // run's `id` so an operator can find the offending
                // response in the tracker; sibling runs on the same
                // page still surface, so this does not cycle-skip
                // the whole fix.
                let name = match run["name"].as_str() {
                    Some(s) if !s.is_empty() => s.to_string(),
                    _ => {
                        tracing::warn!(
                            pr_number,
                            owner = %self.owner,
                            repo = %self.repo,
                            route = %route,
                            page,
                            run_id = ?run["id"],
                            "fetch_ci_failure_details: failing check run has missing or empty \
                             `name`; skipping to avoid emitting a malformed markdown header",
                        );
                        continue;
                    }
                };
                let output_summary = run["output"]["summary"]
                    .as_str()
                    .map(|s| s.to_string())
                    .filter(|s| !s.is_empty());
                let output_text = run["output"]["text"]
                    .as_str()
                    .map(|s| s.to_string())
                    .filter(|s| !s.is_empty());
                entries.push(CiErrorEntry {
                    check_run_name: name,
                    conclusion: conclusion.to_string(),
                    output_summary,
                    output_text,
                });
            }

            // GitHub's check-runs API returns the total in `total_count`
            // but does not expose a `Link` header through octocrab's
            // generic `get`. Drive pagination by page size: a short
            // page (or an empty one) terminates the loop. Both forms
            // are valid GitHub responses for "no more results"; the
            // `total_count` cross-check would just duplicate the
            // termination condition we already get for free here.
            if page_len < usize::from(PER_PAGE) {
                break;
            }
            page += 1;
        }

        Ok(entries)
    }

    /// Drive the `cupola doctor` operational-readiness label rows by
    /// paginating `GET /repos/:owner/:repo/labels` to completion.
    /// Returns label names only — the only consumers in this slice are
    /// `contains` checks against literal names per the trait docstring.
    async fn list_labels(&self) -> Result<Vec<String>> {
        let first = self
            .client
            .issues(&self.owner, &self.repo)
            .list_labels_for_repo()
            .per_page(PER_PAGE)
            .send()
            .await
            .with_context(|| format!("GET /repos/{}/{}/labels failed", self.owner, self.repo,))?;
        let labels = self.client.all_pages(first).await.with_context(|| {
            format!(
                "paginating /repos/{}/{}/labels failed",
                self.owner, self.repo,
            )
        })?;
        Ok(labels.into_iter().map(|l| l.name).collect())
    }

    async fn ensure_label(
        &self,
        name: &str,
        color: &str,
        description: &str,
    ) -> Result<EnsureLabelOutcome> {
        // GitHub's `POST /repos/{owner}/{repo}/labels` returns 422
        // with a `code: "already_exists"` body when the label is
        // already present on the repository. That's the idempotent
        // success path — collapse to `Existed` rather than bubbling
        // the error. Any other failure (auth, rate-limit, malformed
        // color) propagates verbatim so the use case can render the
        // documented `failed (see logs)` row.
        //
        // Using the low-level `post` rather than octocrab's typed
        // label builder because the builder does not surface the
        // 422 body cleanly enough to classify.
        let path = format!("/repos/{}/{}/labels", self.owner, self.repo);
        let body = json!({
            "name": name,
            "color": color,
            "description": description,
        });
        let result: Result<Value, _> = self.client.post(&path, Some(&body)).await;
        match result {
            Ok(_) => Ok(EnsureLabelOutcome::Created),
            Err(err) => {
                if is_label_already_exists(&err) {
                    Ok(EnsureLabelOutcome::Existed)
                } else {
                    Err(anyhow::Error::new(err).context(format!(
                        "POST /repos/{}/{}/labels {{name: {name:?}}} failed",
                        self.owner, self.repo
                    )))
                }
            }
        }
    }
}

/// Classify an `octocrab::Error` from `POST /labels` as the benign
/// "label already exists" case GitHub returns as HTTP 422 with a
/// `code: "already_exists"` body.
///
/// Issue #238: keeping the classification adapter-side rather than
/// in the use case means the port's idempotency contract is a
/// guarantee, not a "callers must remember to absorb this string"
/// suggestion. A future GitHub wording shift surfaces here as a
/// regression test rather than as a silent failed-row everywhere.
fn is_label_already_exists(err: &octocrab::Error) -> bool {
    use octocrab::Error;
    match err {
        Error::GitHub { source, .. } => {
            // octocrab parses the response body into `source.errors`
            // (a `Vec<Value>`). GitHub's response shape for a
            // duplicate label is:
            //   {"errors":[{"resource":"Label","code":"already_exists",...}]}
            // The `errors` field is `Option<Vec<Value>>` on older
            // octocrab builds; treat absent as "no match" rather
            // than panicking.
            source
                .errors
                .as_ref()
                .map(|errs| {
                    errs.iter().any(|e| {
                        e.get("code")
                            .and_then(|c| c.as_str())
                            .is_some_and(|c| c == "already_exists")
                    })
                })
                .unwrap_or(false)
        }
        _ => false,
    }
}

fn map_issue(issue: Issue) -> OpenIssueRecord {
    let labels: Vec<String> = issue.labels.into_iter().map(|l| l.name).collect();
    let weight = parse_weight(&labels);
    let has_ready_label = labels.iter().any(|name| name == READY_LABEL);

    OpenIssueRecord {
        issue_number: issue.number,
        title: issue.title,
        body: issue.body.unwrap_or_default(),
        labels,
        weight,
        has_ready_label,
    }
}

/// Remove GitHub auto-close keyword references (e.g. `Closes #42`,
/// `Fixes owner/repo#5`) from a PR body.
///
/// Used for design PRs only — per `docs/architecture/tracker.md`, merging a
/// design PR must not auto-close the parent issue, because the issue
/// lifecycle is owned by cupola (an implementation PR merge is the
/// legitimate close trigger). Matches the case-insensitive verbs GitHub
/// recognises (close/closes/closed, fix/fixes/fixed, resolve/resolves/
/// resolved) followed by an issue reference of the form `#N` or
/// `owner/repo#N`. Non-issue sentences like "this closes the gap" are left
/// alone because they lack a `#number`.
///
/// Ported from the legacy implementation's `strip_closing_keywords`.
fn strip_closing_keywords(body: &str) -> String {
    const VERBS: &[&str] = &[
        "closes", "closed", "close", "fixes", "fixed", "fix", "resolves", "resolved", "resolve",
    ];

    let bytes = body.as_bytes();
    let lower: Vec<u8> = bytes.iter().map(u8::to_ascii_lowercase).collect();
    let mut out: Vec<u8> = Vec::with_capacity(body.len());
    let mut i = 0;
    while i < bytes.len() {
        let at_boundary = i == 0 || !lower[i - 1].is_ascii_alphanumeric();
        let mut matched = None;
        if at_boundary {
            for verb in VERBS {
                let vb = verb.as_bytes();
                if i + vb.len() <= lower.len()
                    && lower[i..i + vb.len()] == *vb
                    && (i + vb.len() == lower.len() || !lower[i + vb.len()].is_ascii_alphanumeric())
                {
                    let mut j = i + vb.len();
                    let ws_start = j;
                    while j < lower.len() && (lower[j] == b' ' || lower[j] == b'\t') {
                        j += 1;
                    }
                    if j == ws_start {
                        continue;
                    }
                    let or_start = j;
                    while j < lower.len()
                        && (lower[j].is_ascii_alphanumeric()
                            || matches!(lower[j], b'_' | b'.' | b'-'))
                    {
                        j += 1;
                    }
                    if j > or_start && j < lower.len() && lower[j] == b'/' {
                        j += 1;
                        let repo_start = j;
                        while j < lower.len()
                            && (lower[j].is_ascii_alphanumeric()
                                || matches!(lower[j], b'_' | b'.' | b'-'))
                        {
                            j += 1;
                        }
                        if j == repo_start {
                            continue;
                        }
                    } else {
                        j = or_start;
                    }
                    if j >= lower.len() || lower[j] != b'#' {
                        continue;
                    }
                    j += 1;
                    let num_start = j;
                    while j < lower.len() && lower[j].is_ascii_digit() {
                        j += 1;
                    }
                    if j == num_start {
                        continue;
                    }
                    if j < lower.len() && matches!(lower[j], b',' | b'.' | b';' | b':') {
                        j += 1;
                    }
                    while j < lower.len() && (lower[j] == b' ' || lower[j] == b'\t') {
                        j += 1;
                    }
                    matched = Some(j);
                    break;
                }
            }
        }
        if let Some(end) = matched {
            i = end;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    // We only skip ASCII byte runs (verbs + ASCII separators + `#` + digits)
    // and copy every other byte verbatim, so UTF-8 boundaries are preserved.
    String::from_utf8(out).unwrap_or_else(|_| body.to_string())
}

/// Detect the duplicate-PR variant of GitHub's 422 response on
/// `POST /repos/:owner/:repo/pulls`.
///
/// Per `docs/architecture/tracker.md`, the duplicate-create race is the
/// only 422 we may safely swallow — generic validation failures (invalid
/// base ref, bad head format, etc.) must keep failing the
/// post-processing chain. `octocrab` does not expose a typed signal for
/// this, so we inspect the wrapped [`octocrab::error::GitHubError`]:
/// status 422 plus an "already exists" needle on either the top-level
/// `message` or any of the inner per-field errors. This narrowing is
/// conservative on purpose — false negatives surface as the existing
/// hard-fail behaviour, false positives would silently return a stale PR
/// number which is much worse.
fn is_duplicate_pr_error(err: &octocrab::Error) -> bool {
    let octocrab::Error::GitHub { source, .. } = err else {
        return false;
    };
    if source.status_code.as_u16() != 422 {
        return false;
    }
    const DUPLICATE_NEEDLE: &str = "already exists";
    if source
        .message
        .to_ascii_lowercase()
        .contains(DUPLICATE_NEEDLE)
    {
        return true;
    }
    source
        .errors
        .as_ref()
        .map(|inner| {
            inner.iter().any(|item| {
                item.get("message")
                    .and_then(serde_json::Value::as_str)
                    .map(|s| s.to_ascii_lowercase().contains(DUPLICATE_NEEDLE))
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

/// Per-PR fields that are set once on the first page of `observe_pr`'s
/// pagination loop and re-used after every subsequent page completes.
/// Bundles `(state, mergeable, head_sha, ci_status)` into one carrier so
/// the loop body has one place to thread "page-1-only" data through.
struct PrHeader {
    state: PrState,
    mergeable: bool,
    head_sha: String,
    ci_status: CiStatus,
}

/// Parse the per-PR fields off the GraphQL `pullRequest` node — every
/// field that does not vary across review-thread pagination pages.
///
/// `state` is required and validated strictly: only the documented
/// GitHub `PullRequestState` variants (`OPEN` / `MERGED` / `CLOSED`)
/// are accepted, and a missing or unrecognised value surfaces as
/// `Err` so a malformed response cannot be silently treated as
/// `Open` and drive Decide into the wrong post-processing branch.
/// `headRefOid` follows the same strict rule: a missing oid would
/// force the conflict / CI fix prompts to act on a stale ref.
/// `mergeable` is the only field that defaults optimistically:
/// anything other than the explicit `CONFLICTING` signal is reported
/// as `mergeable = true` so a transient `UNKNOWN` does not trigger
/// a conflict-fix run.
fn parse_pr_header(pr_node: &Value, pr_number: u64, owner: &str, repo: &str) -> Result<PrHeader> {
    let state = match pr_node["state"].as_str() {
        Some("OPEN") => PrState::Open,
        Some("MERGED") => PrState::Merged,
        Some("CLOSED") => PrState::Closed,
        other => {
            return Err(anyhow!(
                "observe_pr(pr={pr_number}) on {owner}/{repo}: GraphQL response is missing or has \
                 unrecognised pullRequest.state {other:?} (expected OPEN | MERGED | CLOSED); \
                 refusing to default to Open and risk routing Decide into the wrong branch",
            ));
        }
    };
    // GitHub reports `MERGEABLE` / `CONFLICTING` / `UNKNOWN`; treat
    // anything other than the explicit conflict signal as "no conflict
    // observed this cycle" so we never start a conflict-fix run from a
    // transient unknown.
    let mergeable = !matches!(pr_node["mergeable"].as_str(), Some("CONFLICTING"));
    let head_sha = pr_node["headRefOid"]
        .as_str()
        .ok_or_else(|| {
            anyhow!(
                "observe_pr(pr={pr_number}) on {owner}/{repo}: GraphQL response is missing \
                 pullRequest.headRefOid; refusing to emit an empty head_sha that would silently \
                 act on a stale PR ref",
            )
        })?
        .to_string();
    let ci_status = parse_ci_status(pr_node);
    Ok(PrHeader {
        state,
        mergeable,
        head_sha,
        ci_status,
    })
}

/// Map the GraphQL `commits(last: 1).nodes[0].commit.statusCheckRollup.state`
/// aggregate onto the tracker-neutral [`CiStatus`].
///
/// The aggregate is the cheapest single GraphQL field that covers
/// `decide_impl_review_waiting`'s CI-failure rows: only `FAILURE` /
/// `ERROR` triggers a fix run; `SUCCESS` is the all-clear; anything
/// else (including a missing rollup, which means "no checks were
/// configured") is treated as `Unknown` so a transient `PENDING`
/// does not race a snapshot into reporting CI status it has not
/// observed yet.
fn parse_ci_status(pr_node: &Value) -> CiStatus {
    let rollup = &pr_node["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"];
    match rollup.as_str() {
        Some("SUCCESS") => CiStatus::Ok,
        Some("FAILURE") | Some("ERROR") => CiStatus::Failure,
        _ => CiStatus::Unknown,
    }
}

/// Parse one `reviewThreads.nodes[*]` entry into a tracker-neutral
/// `ReviewThread`. Returns `None` only when the node is missing the
/// required `id` — a thread without an id cannot be addressed by a
/// later `reply_and_resolve_thread` call, so dropping it is safer
/// than emitting a stub the adapter cannot act on.
///
/// Per-comment fields (`author.login`, `authorAssociation`, `body`)
/// are required for the `ReviewComment` "carried through verbatim"
/// contract. The previous implementation defaulted any of these to
/// `""`, which silently let a deleted-user comment match a
/// misconfigured `trusted_reviewers = [""]` allow-list and
/// fabricated empty associations against the trust filter. Comments
/// with any missing required field are now dropped via `filter_map`
/// — the same pattern the legacy `parse_review_thread` uses for
/// its `author?` short-circuit. A skipped comment cannot drive
/// `has_review_comments` and would have no usable body to freeze
/// even if it did.
fn parse_review_thread(node: &Value) -> Option<ReviewThread> {
    let id = node.get("id").and_then(Value::as_str)?.to_string();
    let is_resolved = node["isResolved"].as_bool().unwrap_or(false);
    let comments: Vec<ReviewComment> = node["comments"]["nodes"]
        .as_array()
        .map(|nodes| {
            nodes
                .iter()
                .filter_map(|c| {
                    let id = c["id"].as_str()?.to_string();
                    let author = c["author"]["login"].as_str()?.to_string();
                    let association = c["authorAssociation"].as_str()?.to_string();
                    let body = c["body"].as_str()?.to_string();
                    let created_at = chrono::DateTime::parse_from_rfc3339(c["createdAt"].as_str()?)
                        .ok()?
                        .with_timezone(&chrono::Utc);
                    Some(ReviewComment {
                        id,
                        author,
                        association,
                        body,
                        created_at,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(ReviewThread {
        id,
        is_resolved,
        comments,
    })
}

/// Strict, adapter-local projection of GitHub's `IssueState` enum.
/// `check_label_actor` parses `repository.issue.state` into this type
/// on page 1 so an unexpected backend value cannot be silently treated
/// as `OPEN` and bypass the R-IT.13 short-circuit. Mirrors the strict
/// `PrState` parse `parse_pr_header` applies to `pullRequest.state`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IssueStateView {
    Open,
    Closed,
}

/// One `LabeledEvent` projection used by `check_label_actor` to pick
/// the most recent labelling event for the requested label name.
/// Held as a tiny carrier so the pagination loop has one place to
/// thread `(actor_login, created_at)` through without re-walking the
/// GraphQL `Value` shape on every comparison.
struct LabeledEventMatch {
    actor_login: String,
    created_at: DateTime<Utc>,
}

/// Parse one `timelineItems.nodes[*]` entry under the
/// `LabeledEvent`-only filter, keeping it iff its label matches
/// `target_label` and every required field is present.
///
/// Returns `None` for non-`LabeledEvent` nodes (which the GraphQL
/// `itemTypes` filter should already exclude, but the inline guard
/// keeps the parse robust against accidental schema noise),
/// label-name mismatches, missing actor / login (deleted actors), or
/// timestamps that fail to round-trip through RFC3339. Dropping a
/// malformed event is safer than fabricating a default actor: the
/// trust check would otherwise compare an empty login against the
/// allow-lists and produce a misleading verdict.
fn parse_labeled_event(node: &Value, target_label: &str) -> Option<LabeledEventMatch> {
    let label_name = node["label"]["name"].as_str()?;
    if label_name != target_label {
        return None;
    }
    let actor_login = node["actor"]["login"].as_str()?.to_string();
    let created_at = DateTime::parse_from_rfc3339(node["createdAt"].as_str()?)
        .ok()?
        .with_timezone(&Utc);
    Some(LabeledEventMatch {
        actor_login,
        created_at,
    })
}

/// Repository permission level reported by
/// `GET /repos/{owner}/{repo}/collaborators/{username}/permission`.
/// One adapter-local enum keeps the JSON-string parse co-located with
/// the trust-check call site, avoiding a domain-level type that would
/// otherwise bleed GitHub vocabulary into shared code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RepoPermission {
    Admin,
    Maintain,
    Write,
    Triage,
    Read,
}

/// Map a repository permission level onto the GitHub
/// `authorAssociation` enum tag the trust filter is configured
/// against (`OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`,
/// `NONE`).
///
/// `Admin` is ambiguous on its own — the repository owner has admin,
/// but so do other admin-tier collaborators — so the mapping
/// promotes to `OWNER` only when the actor login matches the
/// configured repository owner. Otherwise admin/maintain/write all
/// collapse to `COLLABORATOR`, matching the legacy implementation's conservative
/// permission-to-association projection.
///
/// `triage` and `read` map to `NONE`. There is intentionally no
/// `MEMBER` projection in v1: GitHub's REST permission endpoint does
/// not report organisation membership, so an org member without
/// per-repo admin reads as `write` or `read` here and trust must be
/// granted via `trusted_associations: ["Collaborator"]` (or via the
/// per-login `trusted_reviewers` axis) rather than via `Member`.
fn permission_to_author_association(
    permission: RepoPermission,
    actor_login: &str,
    repository_owner: &str,
) -> String {
    match permission {
        RepoPermission::Admin if actor_login == repository_owner => "OWNER".to_string(),
        RepoPermission::Admin | RepoPermission::Maintain | RepoPermission::Write => {
            "COLLABORATOR".to_string()
        }
        RepoPermission::Triage | RepoPermission::Read => "NONE".to_string(),
    }
}

fn parse_weight(labels: &[String]) -> Option<TaskWeight> {
    for name in labels {
        match name.as_str() {
            WEIGHT_LIGHT => return Some(TaskWeight::Light),
            WEIGHT_MEDIUM => return Some(TaskWeight::Medium),
            WEIGHT_HEAVY => return Some(TaskWeight::Heavy),
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_weight_returns_none_when_no_weight_label_is_present() {
        let labels = vec!["agent:ready".to_string(), "kind:bug".to_string()];
        assert_eq!(parse_weight(&labels), None);
    }

    /// Pin the basic strip behaviour ported from the legacy implementation. The adapter
    /// test in `tests/github_tracker_create_pr.rs` covers the end-to-end
    /// path through `create_or_find_pr`; these unit tests guard the
    /// individual matching rules so a refactor that drops a verb or breaks
    /// the cross-repo form is caught immediately rather than as a single
    /// integration regression.
    #[test]
    fn strip_closing_keywords_removes_each_recognised_form() {
        assert_eq!(strip_closing_keywords("Closes #42"), "");
        assert_eq!(strip_closing_keywords("fixes #5 "), "");
        assert_eq!(strip_closing_keywords("Resolved #7."), "");
        assert_eq!(strip_closing_keywords("Fixes owner/repo#5"), "");
    }

    #[test]
    fn strip_closing_keywords_respects_word_boundary() {
        // "fix" without `#N` is normal English, not a close keyword.
        assert_eq!(strip_closing_keywords("fix a bug"), "fix a bug");
        // "prefixes" must not be matched as a verb because it starts mid-word.
        assert_eq!(
            strip_closing_keywords("prefixes #1 should match"),
            "prefixes #1 should match",
        );
    }

    #[test]
    fn strip_closing_keywords_preserves_non_ascii() {
        assert_eq!(
            strip_closing_keywords("設計PR. Closes #42 完了"),
            "設計PR. 完了",
        );
    }

    #[test]
    fn parse_weight_recognises_each_canonical_weight_label() {
        assert_eq!(
            parse_weight(&["weight:light".to_string()]),
            Some(TaskWeight::Light),
        );
        assert_eq!(
            parse_weight(&["weight:medium".to_string()]),
            Some(TaskWeight::Medium),
        );
        assert_eq!(
            parse_weight(&["weight:heavy".to_string()]),
            Some(TaskWeight::Heavy),
        );
    }

    /// Unit-level coverage for the permission-to-association projection
    /// used by `check_label_actor`. Network-level coverage (closed-issue
    /// short-circuit, latest-LabeledEvent selection, trust verdicts) lives
    /// in `tests/github_check_label_actor.rs`; these tests guard the
    /// individual mapping rules so a refactor that breaks the OWNER vs
    /// COLLABORATOR split is caught immediately rather than only via the
    /// fixture-based suite.
    #[test]
    fn permission_to_author_association_promotes_admin_owner_to_owner() {
        assert_eq!(
            permission_to_author_association(RepoPermission::Admin, "kyuki3rain", "kyuki3rain"),
            "OWNER",
        );
        assert_eq!(
            permission_to_author_association(RepoPermission::Admin, "someone-else", "kyuki3rain"),
            "COLLABORATOR",
        );
    }

    #[test]
    fn permission_to_author_association_collapses_write_tiers_to_collaborator() {
        for p in [
            RepoPermission::Maintain,
            RepoPermission::Write,
            // Admin (non-owner) is asserted in the previous test.
        ] {
            assert_eq!(
                permission_to_author_association(p, "alice", "kyuki3rain"),
                "COLLABORATOR",
            );
        }
    }

    #[test]
    fn permission_to_author_association_maps_read_tiers_to_none() {
        for p in [RepoPermission::Triage, RepoPermission::Read] {
            assert_eq!(
                permission_to_author_association(p, "alice", "kyuki3rain"),
                "NONE",
            );
        }
    }
}
