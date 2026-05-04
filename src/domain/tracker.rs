use serde::{Deserialize, Serialize};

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
