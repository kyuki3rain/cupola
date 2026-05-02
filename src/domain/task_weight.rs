use serde::{Deserialize, Serialize};

/// Discovery-time task weight snapshot. Mirrors the `TaskWeight` enum in the data model.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TaskWeight {
    Light,
    Medium,
    Heavy,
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
