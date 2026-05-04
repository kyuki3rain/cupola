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

use crate::application::port::tracker::Tracker;
use crate::domain::task_weight::TaskWeight;
use crate::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome,
};

const WEIGHT_LIGHT: &str = "weight:light";
const WEIGHT_MEDIUM: &str = "weight:medium";
const WEIGHT_HEAVY: &str = "weight:heavy";
const PER_PAGE: u8 = 100;

pub struct GithubTracker {
    client: Octocrab,
    owner: String,
    repo: String,
}

impl GithubTracker {
    pub fn new(client: Octocrab, owner: impl Into<String>, repo: impl Into<String>) -> Self {
        Self {
            client,
            owner: owner.into(),
            repo: repo.into(),
        }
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

    /// Not implemented in T3.2: this slice only wires the trust-check seam
    /// into Collect using a mock tracker. The real GitHub timeline lookup
    /// belongs in the adapter slice that lands `check_label_actor` against
    /// `cupola-old`'s `fetch_label_actor_login` + permissions check, and
    /// returning an `Err` here keeps the cycle-skip semantics honest if any
    /// caller wires the adapter in before that lands.
    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        Err(anyhow!(
            "GithubTracker::check_label_actor is not yet implemented (issue #{}, label {:?})",
            ctx.issue_number,
            ctx.label,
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

    /// Not implemented in T3.6: this slice only wires the
    /// `RejectUntrustedReadyIssue` emit + execute path through a mock
    /// tracker integration test. The real GitHub `DELETE
    /// /repos/:owner/:repo/issues/:n/labels/:label` call (with 404 → Ok
    /// idempotency) lands in the adapter slice that takes `Tracker`
    /// adapters live; returning `Err` here keeps the polling loop's
    /// best-effort warning path honest if any caller wires the real
    /// adapter in before that.
    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        Err(anyhow!(
            "GithubTracker::remove_label is not yet implemented (issue #{}, label {:?})",
            issue_number,
            label,
        ))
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
/// Ported from `cupola-old`'s `strip_closing_keywords`.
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

    /// Pin the basic strip behaviour ported from `cupola-old`. The adapter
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

    /// Pin the T3.2 stub contract: `check_label_actor` must return `Err`
    /// (never silently succeed with `Untrusted`) so Collect's cycle-skip
    /// path stays in effect until the real GitHub timeline lookup lands in
    /// a follow-up adapter slice. A `Tracker` impl that quietly returned
    /// `Ok(Untrusted)` here would degrade trust-check failure into a forged
    /// untrusted verdict — exactly the regression
    /// `docs/architecture/tracker.md` calls out and the test suite must
    /// guard against. Uses no wiremock because the stub never makes an HTTP
    /// call; a network-level adapter test is appropriate when the real
    /// implementation lands.
    #[tokio::test]
    async fn check_label_actor_stub_returns_err_until_real_impl_lands() {
        let tracker = GithubTracker::new(
            Octocrab::default(),
            "example-org".to_string(),
            "example-repo".to_string(),
        );
        let outcome = tracker
            .check_label_actor(LabelActorCtx {
                issue_number: 7,
                label: READY_LABEL.to_string(),
            })
            .await;
        assert!(
            outcome.is_err(),
            "stub must surface Err so Collect drops the issue this cycle \
             instead of forging an Untrusted verdict",
        );
    }

    /// Pin the T3.6 stub contract: `remove_label` must return `Err` until
    /// the real GitHub `DELETE /repos/:owner/:repo/issues/:n/labels/:label`
    /// implementation lands. `tracker_actions` are best-effort, so a stub
    /// that silently returned `Ok(())` would let
    /// `RejectUntrustedReadyIssue` look like a successful label removal and
    /// allow the same untrusted ready-label cycle to be reported as
    /// completed. Returning `Err` keeps the warning path honest.
    #[tokio::test]
    async fn remove_label_stub_returns_err_until_real_impl_lands() {
        let tracker = GithubTracker::new(
            Octocrab::default(),
            "example-org".to_string(),
            "example-repo".to_string(),
        );
        let outcome = tracker.remove_label(7, READY_LABEL).await;
        assert!(
            outcome.is_err(),
            "stub must surface Err so Execute logs the failure rather than \
             reporting a forged successful label removal",
        );
    }
}
