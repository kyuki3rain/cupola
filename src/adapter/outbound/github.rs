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
use crate::domain::tracker::{LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome};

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
