use std::fmt;

use serde::{Deserialize, Serialize};

/// Discovery-time task weight snapshot. Mirrors the `TaskWeight` enum in the data model.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TaskWeight {
    Light,
    Medium,
    Heavy,
}

impl TaskWeight {
    /// Canonical persisted form. Matches the JSON variant tags so SQLite text
    /// columns and serialized snapshots agree on the same vocabulary.
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Light => "Light",
            Self::Medium => "Medium",
            Self::Heavy => "Heavy",
        }
    }
}

impl fmt::Display for TaskWeight {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    #[test]
    fn task_weight_serializes_as_pascal_case_variants() -> TestResult {
        assert_eq!(serde_json::to_string(&TaskWeight::Light)?, "\"Light\"");
        assert_eq!(serde_json::to_string(&TaskWeight::Medium)?, "\"Medium\"");
        assert_eq!(serde_json::to_string(&TaskWeight::Heavy)?, "\"Heavy\"");
        Ok(())
    }
}
