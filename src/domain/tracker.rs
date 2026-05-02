use serde::{Deserialize, Serialize};

use crate::domain::task_weight::TaskWeight;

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
    fn open_issue_record_allows_absent_weight() -> TestResult {
        let record = OpenIssueRecord {
            issue_number: 42,
            title: "Issue without weight".into(),
            body: String::new(),
            labels: Vec::new(),
            weight: None,
            has_ready_label: false,
        };

        let json = serde_json::to_string(&record)?;
        let parsed: OpenIssueRecord = serde_json::from_str(&json)?;

        assert_eq!(parsed, record);
        assert!(parsed.weight.is_none());
        Ok(())
    }
}
