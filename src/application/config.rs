use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("config file not found: {}", path.display())]
    NotFound { path: PathBuf },
    #[error("failed to read config file {}: {source}", path.display())]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to parse config: {source}")]
    Parse {
        #[source]
        source: toml::de::Error,
    },
    #[error("invalid config: {message}")]
    Invalid { message: String },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    #[serde(default = "defaults::language")]
    pub language: String,
    #[serde(default = "defaults::polling_interval_secs")]
    pub polling_interval_secs: u64,
    #[serde(default = "defaults::max_retries")]
    pub max_retries: u32,
    #[serde(default = "defaults::max_ci_fix_cycles")]
    pub max_ci_fix_cycles: u32,
    #[serde(default = "defaults::stall_timeout_secs")]
    pub stall_timeout_secs: u64,
    pub tracker: TrackerConfig,
    pub agent: AgentConfig,
    #[serde(default)]
    pub log: LogConfig,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrackerConfig {
    #[serde(default = "defaults::tracker_kind")]
    pub kind: String,
    pub owner: String,
    pub repo: String,
    #[serde(default = "defaults::default_branch")]
    pub default_branch: String,
    #[serde(default = "defaults::trusted_associations")]
    pub trusted_associations: Vec<String>,
    #[serde(default = "defaults::trusted_reviewers")]
    pub trusted_reviewers: Vec<String>,
    #[serde(default = "defaults::close_issue_on_completed")]
    pub close_issue_on_completed: bool,
    #[serde(default = "defaults::strip_close_keywords")]
    pub strip_close_keywords_from_design_pr: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentConfig {
    #[serde(default)]
    pub runners: Vec<RunnerConfig>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunnerConfig {
    pub id: String,
    pub kind: String,
    #[serde(default = "defaults::runner_priority")]
    pub priority: i32,
    #[serde(default = "defaults::runner_max_concurrent")]
    pub max_concurrent: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LogConfig {
    #[serde(default = "defaults::log_level")]
    pub level: String,
}

impl Default for LogConfig {
    fn default() -> Self {
        Self {
            level: defaults::log_level(),
        }
    }
}

impl Config {
    pub fn load(path: impl AsRef<Path>) -> Result<Self, ConfigError> {
        let path = path.as_ref();
        let raw = fs::read_to_string(path).map_err(|source| match source.kind() {
            io::ErrorKind::NotFound => ConfigError::NotFound {
                path: path.to_path_buf(),
            },
            _ => ConfigError::Io {
                path: path.to_path_buf(),
                source,
            },
        })?;
        Self::parse(&raw)
    }

    pub fn parse(raw: &str) -> Result<Self, ConfigError> {
        let cfg: Config = toml::from_str(raw).map_err(|source| ConfigError::Parse { source })?;
        cfg.validate()?;
        Ok(cfg)
    }

    fn validate(&self) -> Result<(), ConfigError> {
        if self.tracker.owner.trim().is_empty() {
            return Err(ConfigError::Invalid {
                message: "tracker.owner must be a non-empty string".into(),
            });
        }
        if self.tracker.repo.trim().is_empty() {
            return Err(ConfigError::Invalid {
                message: "tracker.repo must be a non-empty string".into(),
            });
        }
        if self.agent.runners.is_empty() {
            return Err(ConfigError::Invalid {
                message: "agent.runners must contain at least one runner".into(),
            });
        }
        Ok(())
    }
}

mod defaults {
    pub(super) fn language() -> String {
        "ja".into()
    }
    pub(super) fn polling_interval_secs() -> u64 {
        60
    }
    pub(super) fn max_retries() -> u32 {
        3
    }
    pub(super) fn max_ci_fix_cycles() -> u32 {
        3
    }
    pub(super) fn stall_timeout_secs() -> u64 {
        1800
    }
    pub(super) fn tracker_kind() -> String {
        "github".into()
    }
    pub(super) fn default_branch() -> String {
        "main".into()
    }
    pub(super) fn trusted_associations() -> Vec<String> {
        vec!["Owner".into(), "Member".into(), "Collaborator".into()]
    }
    pub(super) fn trusted_reviewers() -> Vec<String> {
        vec!["copilot-pull-request-reviewer".into()]
    }
    pub(super) fn close_issue_on_completed() -> bool {
        true
    }
    pub(super) fn strip_close_keywords() -> bool {
        true
    }
    pub(super) fn runner_priority() -> i32 {
        100
    }
    pub(super) fn runner_max_concurrent() -> u32 {
        1
    }
    pub(super) fn log_level() -> String {
        "info".into()
    }
}
