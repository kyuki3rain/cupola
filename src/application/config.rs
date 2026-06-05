use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use thiserror::Error;

use crate::domain::decide::DecideConfig;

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
    #[error("failed to parse config file {}: {source}", path.display())]
    Parse {
        path: PathBuf,
        #[source]
        source: toml::de::Error,
    },
    #[error("invalid config: {message}")]
    Invalid { message: String },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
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
    #[serde(default)]
    pub agent: AgentConfig,
    #[serde(default)]
    pub log: LogConfig,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrackerConfig {
    pub kind: String,
    pub owner: String,
    pub repo: String,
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

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentConfig {
    #[serde(default)]
    pub runners: Vec<RunnerConfig>,
    /// Per-spawn tool-permission policy (R-AR.7). The lists here are
    /// *added* to the runner's hardcoded defaults — they widen or
    /// tighten the baseline rather than replacing it. Omitting the
    /// `[agent.permissions]` section applies the defaults alone.
    #[serde(default)]
    pub permissions: AgentPermissions,
}

/// Extra `--allowedTools` / `--disallowedTools` entries the operator
/// layers on top of the Claude Code runner's hardcoded defaults
/// (R-AR.7). Both lists are merged with the defaults (defaults first,
/// duplicates dropped) before being passed to `claude` at spawn.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentPermissions {
    /// Tool patterns added to the default allow-list, e.g.
    /// `"Bash(cargo test*)"`.
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    /// Tool patterns added to the default deny-list. A deny entry wins
    /// over an allow entry in Claude Code, so this can also be used to
    /// claw back something the default allow-list would otherwise permit.
    #[serde(default)]
    pub disallowed_tools: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunnerConfig {
    pub id: String,
    pub kind: String,
    pub priority: u32,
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
        let cfg: Config = toml::from_str(&raw).map_err(|source| ConfigError::Parse {
            path: path.to_path_buf(),
            source,
        })?;
        cfg.validate()?;
        Ok(cfg)
    }

    fn validate(&self) -> Result<(), ConfigError> {
        require_non_empty("language", &self.language)?;
        require_non_empty("tracker.kind", &self.tracker.kind)?;
        require_non_empty("tracker.owner", &self.tracker.owner)?;
        require_non_empty("tracker.repo", &self.tracker.repo)?;
        require_non_empty("tracker.default_branch", &self.tracker.default_branch)?;
        // The polling-loop driver builds a `tokio::time::interval` from this
        // value; a zero interval would panic at runtime, so reject at load.
        if self.polling_interval_secs == 0 {
            return Err(ConfigError::Invalid {
                message: "polling_interval_secs must be greater than 0".into(),
            });
        }
        Ok(())
    }
}

/// Project the loaded application [`Config`] into the domain-side
/// [`DecideConfig`] view consumed by `decide()`. Lives in the
/// application layer because `Config` does — domain cannot depend on
/// it, but application is allowed to depend on domain. Issue #118
/// introduces this conversion alongside the top-level Decide
/// dispatcher.
impl From<&Config> for DecideConfig {
    fn from(cfg: &Config) -> Self {
        Self {
            max_retries: cfg.max_retries,
            max_ci_fix_cycles: cfg.max_ci_fix_cycles,
            close_issue_on_completed: cfg.tracker.close_issue_on_completed,
            base_branch: cfg.tracker.default_branch.clone(),
            strip_close_keywords_from_design_pr: cfg.tracker.strip_close_keywords_from_design_pr,
        }
    }
}

fn require_non_empty(field: &str, value: &str) -> Result<(), ConfigError> {
    if value.trim().is_empty() {
        return Err(ConfigError::Invalid {
            message: format!("{field} must be a non-empty string"),
        });
    }
    Ok(())
}

mod defaults {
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
    pub(super) fn log_level() -> String {
        "info".into()
    }
}
