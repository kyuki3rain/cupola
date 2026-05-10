use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::domain::snapshot::{CiStatus, PrState};
use crate::domain::task_weight::TaskWeight;

/// Canonical name of the ready label trust-checked by `Tracker::check_label_actor`.
///
/// In v1 only `agent:ready` triggers a trust check. Holding the literal in
/// one place keeps Collect, the GitHub adapter's `has_ready_label` mapping,
/// and any future decide-side guard / CLI tooling from drifting apart on a
/// label rename — every consumer imports the same symbol rather than
/// re-stringifying `"agent:ready"` at the call site.
pub const READY_LABEL: &str = "agent:ready";

/// Tracker-neutral read model for one open issue returned by `Tracker::list_open_issues`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenIssueRecord {
    pub issue_number: u64,
    pub title: String,
    pub body: String,
    pub labels: Vec<String>,
    pub weight: Option<TaskWeight>,
    pub has_ready_label: bool,
}

/// Inputs to `Tracker::check_label_actor`.
///
/// `LabelActorCtx` carries `(issue_number, label)` rather than a bare issue
/// number so the trust check stays tracker-agnostic: a backend that scopes
/// label-actor lookups by label name (GitHub's timeline) and one that only
/// records the most recent labelling event (a hypothetical other backend)
/// share the same call signature.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LabelActorCtx {
    pub issue_number: u64,
    pub label: String,
}

/// Inputs to `Tracker::create_or_find_pr`.
///
/// Tracker-neutral by design: the architecture (`docs/architecture/tracker.md`)
/// defines the same struct shape regardless of backend. `strip_close_keywords`
/// is carried as data (rather than two separate trait methods) because the
/// caller — Decide via `PostProcessingAction::CreatePr` — already decides per
/// PR whether the body should have GitHub-style close references stripped:
/// design PRs strip (the issue lifecycle is owned by cupola, not by the design
/// PR merge), implementation PRs do not. Trackers that have no equivalent
/// concept of auto-close keywords simply ignore the flag.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatePrRequest {
    pub head: String,
    pub base: String,
    pub title: String,
    pub body: String,
    pub strip_close_keywords: bool,
}

/// One comment posted on a review thread, as observed by
/// `Tracker::observe_pr`.
///
/// `association` is the raw tracker-side actor association (for GitHub,
/// the `authorAssociation` enum tag — `OWNER`, `MEMBER`, `COLLABORATOR`,
/// `CONTRIBUTOR`, `NONE`, ...). It stays as a `String` rather than a
/// typed enum so the trust-filter rule
/// (`trusted_associations` membership) can be applied case-insensitively
/// without forcing every backend to ship the same enum vocabulary.
///
/// `body` is the comment text, carried through verbatim so the trusted
/// review snapshot persisted by `Persist` can freeze it without
/// re-fetching after trust has been established.
///
/// `id` and `created_at` are the tracker-side comment identifier and
/// creation timestamp, required by the `trusted_review_snapshots` row
/// (`docs/architecture/data-model.md`). The snapshot's unique key
/// `(issue_id, pr_kind, comment_id)` rules out double-snapshotting the
/// same comment on re-observation, and `created_at` is the authoritative
/// ordering hint for fix-input materialisation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewComment {
    pub id: String,
    pub author: String,
    pub association: String,
    pub body: String,
    pub created_at: DateTime<Utc>,
}

/// One review thread observed on a PR by `Tracker::observe_pr`.
///
/// Issue #119 widens this to carry the data the trust-filter rule from
/// `docs/architecture/world-snapshot.md` (`has_review_comments`) needs:
/// the resolved flag and the per-comment `(author, association, body)`
/// triples. The frozen-input materialisation slice (T7.3) reuses the
/// same vector to persist comment text against a thread id, so the type
/// is shaped for both consumers.
///
/// Marked `#[non_exhaustive]` so further additive fields (path, line,
/// or any future tracker-neutral metadata) land without breaking
/// external constructors.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct ReviewThread {
    pub id: String,
    pub is_resolved: bool,
    pub comments: Vec<ReviewComment>,
}

impl ReviewThread {
    /// Construct a `ReviewThread` carrying only its node id; resolved
    /// defaults to `false` and `comments` defaults to empty. Used by
    /// the T7.2 paginate-to-completion adapter test which only asserts
    /// the accumulated id set; downstream `has_review_comments`-aware
    /// callers reach for `with_resolved` / `with_comments` to populate
    /// the additional fields.
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            is_resolved: false,
            comments: Vec::new(),
        }
    }

    /// Override `is_resolved` on a thread built via [`Self::new`].
    /// Builder-shaped because the field is `#[non_exhaustive]`-fronted
    /// and callers under `tests/` cannot use struct update syntax.
    pub fn with_resolved(mut self, is_resolved: bool) -> Self {
        self.is_resolved = is_resolved;
        self
    }

    /// Override `comments` on a thread built via [`Self::new`].
    /// Builder-shaped for the same reason as [`Self::with_resolved`].
    pub fn with_comments(mut self, comments: Vec<ReviewComment>) -> Self {
        self.comments = comments;
        self
    }
}

/// Tracker-neutral read model for one PR returned by `Tracker::observe_pr`.
///
/// Issue #119 widens this to carry every field the
/// `docs/architecture/tracker.md` "Tracker-neutral types" section names —
/// `state`, `mergeable`, `head_sha`, `review_threads`, and `ci_status` —
/// in a single round-trip per PR. The shape matches the
/// `world-snapshot.md` observation budget: one `observe_pr` call per
/// PR, batched.
///
/// `mergeable` is a `bool` rather than a tri-state: backends that do
/// not (yet) know the answer report the optimistic / safe-no-action
/// reading (`true`), so a transient `UNKNOWN` from GitHub does not
/// trigger a conflict-fix run.
///
/// Marked `#[non_exhaustive]` so future additive fields (e.g. PR-level
/// review aggregates) land without forcing a coordinated update of every
/// external constructor.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct PrObservation {
    pub state: PrState,
    pub mergeable: bool,
    pub head_sha: String,
    pub review_threads: Vec<ReviewThread>,
    pub ci_status: CiStatus,
}

impl PrObservation {
    /// Construct a `PrObservation` from the columns issue #119 widens
    /// the surface to. `PrObservation` is `#[non_exhaustive]` so
    /// external callers (in particular adapter tests under `tests/`)
    /// cannot use a struct literal; this constructor centralises the
    /// shape so future fields land additive.
    pub fn new(
        state: PrState,
        mergeable: bool,
        head_sha: impl Into<String>,
        review_threads: Vec<ReviewThread>,
        ci_status: CiStatus,
    ) -> Self {
        Self {
            state,
            mergeable,
            head_sha: head_sha.into(),
            review_threads,
            ci_status,
        }
    }
}

/// Verdict returned by `Tracker::check_label_actor`.
///
/// Only the binary `Trusted` / `Untrusted` distinction is needed by the
/// `Idle` rows of `decide`: every other state ignores `ready_label_trusted`.
/// Adapter-specific reason codes (which trust rule matched, which user was
/// rejected) belong in the adapter's own logging — they would not change the
/// state-machine outcome and would force every consumer through a match arm
/// it does not need.
///
/// Per `docs/architecture/tracker.md`, trust-check *failure* (an `Err`
/// returned from `check_label_actor`) must NOT be folded into `Untrusted`;
/// it is a cycle-skip signal handled by the caller. Keeping this enum
/// failure-free preserves that property at the type level.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrustOutcome {
    Trusted,
    Untrusted,
}

#[cfg(test)]
mod tests {
    use super::*;

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    #[test]
    fn open_issue_record_round_trips_through_serde_json() -> TestResult {
        let record = OpenIssueRecord {
            issue_number: 7,
            title: "T2.1 OpenIssueRecord".into(),
            body: "Define the tracker-side read model.".into(),
            labels: vec!["agent:ready".into(), "weight:medium".into()],
            weight: Some(TaskWeight::Medium),
            has_ready_label: true,
        };

        let json = serde_json::to_string(&record)?;
        let parsed: OpenIssueRecord = serde_json::from_str(&json)?;

        assert_eq!(parsed, record);
        Ok(())
    }

    #[test]
    fn open_issue_record_deserializes_when_weight_field_is_omitted() -> TestResult {
        let json = r#"{
            "issue_number": 42,
            "title": "Issue without weight",
            "body": "",
            "labels": [],
            "has_ready_label": false
        }"#;

        let parsed: OpenIssueRecord = serde_json::from_str(json)?;

        assert_eq!(parsed.issue_number, 42);
        assert!(parsed.weight.is_none());
        assert!(!parsed.has_ready_label);
        Ok(())
    }
}
