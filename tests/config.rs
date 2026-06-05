use std::path::{Path, PathBuf};

use cupola::application::config::{Config, ConfigError};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/config")
        .join(name)
}

#[test]
fn loads_valid_minimal_config_with_defaults() -> Result<(), ConfigError> {
    let cfg = Config::load(fixture("valid_minimal.toml"))?;

    assert_eq!(cfg.language, "ja");
    assert_eq!(cfg.tracker.kind, "github");
    assert_eq!(cfg.tracker.owner, "alice");
    assert_eq!(cfg.tracker.repo, "demo");
    assert_eq!(cfg.tracker.default_branch, "main");
    assert_eq!(
        cfg.tracker.trusted_associations,
        vec!["Owner", "Member", "Collaborator"],
    );
    assert_eq!(
        cfg.tracker.trusted_reviewers,
        vec!["copilot-pull-request-reviewer"],
    );
    assert!(cfg.tracker.close_issue_on_completed);
    assert!(cfg.tracker.strip_close_keywords_from_design_pr);

    assert_eq!(cfg.polling_interval_secs, 60);
    assert_eq!(cfg.max_retries, 3);
    assert_eq!(cfg.max_ci_fix_cycles, 3);
    assert_eq!(cfg.stall_timeout_secs, 1800);
    assert_eq!(cfg.log.level, "info");

    assert_eq!(cfg.agent.runners.len(), 1);
    let runner = &cfg.agent.runners[0];
    assert_eq!(runner.id, "primary");
    assert_eq!(runner.kind, "claude-code");
    assert_eq!(runner.priority, 100);
    assert_eq!(runner.max_concurrent, 2);

    // No `[agent.permissions]` section → empty extra lists, so the
    // runner ships its hardcoded tool defaults alone.
    assert!(cfg.agent.permissions.allowed_tools.is_empty());
    assert!(cfg.agent.permissions.disallowed_tools.is_empty());

    Ok(())
}

#[test]
fn loads_valid_full_config_overrides() -> Result<(), ConfigError> {
    let cfg = Config::load(fixture("valid_full.toml"))?;

    assert_eq!(cfg.language, "en");
    assert_eq!(cfg.polling_interval_secs, 30);
    assert_eq!(cfg.max_retries, 5);
    assert_eq!(cfg.max_ci_fix_cycles, 4);
    assert_eq!(cfg.stall_timeout_secs, 900);

    assert_eq!(cfg.tracker.kind, "github");
    assert_eq!(cfg.tracker.owner, "your-org");
    assert_eq!(cfg.tracker.repo, "your-repo");
    assert_eq!(cfg.tracker.default_branch, "develop");
    assert_eq!(cfg.tracker.trusted_associations, vec!["Owner", "Member"]);
    assert!(!cfg.tracker.close_issue_on_completed);
    assert!(!cfg.tracker.strip_close_keywords_from_design_pr);

    assert_eq!(cfg.agent.runners.len(), 2);
    assert_eq!(cfg.agent.runners[0].id, "claude-code-primary");
    assert_eq!(cfg.agent.runners[0].max_concurrent, 2);
    assert_eq!(cfg.agent.runners[1].id, "claude-code-secondary");
    assert_eq!(cfg.agent.runners[1].priority, 50);

    // Issue #293 (R-AR.7): `[agent.permissions]` parses into the extra
    // allow/deny lists layered on top of the runner's tool defaults.
    assert_eq!(
        cfg.agent.permissions.allowed_tools,
        vec!["Bash(cargo test*)", "Bash(cargo build*)"],
    );
    assert_eq!(cfg.agent.permissions.disallowed_tools, vec!["Bash(rm*)"]);

    assert_eq!(cfg.log.level, "debug");

    Ok(())
}

#[test]
fn accepts_zero_runners() -> Result<(), ConfigError> {
    let cfg = Config::load(fixture("valid_zero_runners.toml"))?;
    assert!(cfg.agent.runners.is_empty());
    Ok(())
}

#[test]
fn rejects_empty_language() {
    assert_invalid("invalid_empty_language.toml", "language");
}

#[test]
fn rejects_empty_tracker_kind() {
    assert_invalid("invalid_empty_kind.toml", "tracker.kind");
}

#[test]
fn rejects_empty_tracker_owner() {
    assert_invalid("invalid_empty_owner.toml", "tracker.owner");
}

#[test]
fn rejects_empty_tracker_repo() {
    assert_invalid("invalid_empty_repo.toml", "tracker.repo");
}

#[test]
fn rejects_empty_tracker_default_branch() {
    assert_invalid(
        "invalid_empty_default_branch.toml",
        "tracker.default_branch",
    );
}

#[test]
fn rejects_zero_polling_interval_secs() {
    assert_invalid(
        "invalid_zero_polling_interval.toml",
        "polling_interval_secs",
    );
}

#[test]
fn rejects_missing_required_field_as_parse_error() {
    let path = fixture("invalid_missing_language.toml");
    match Config::load(&path) {
        Err(ConfigError::Parse {
            path: parsed_path, ..
        }) => {
            assert_eq!(parsed_path, path);
        }
        other => panic!("expected Parse error, got {other:?}"),
    }
}

#[test]
fn rejects_missing_tracker_section() {
    let path = fixture("invalid_missing_tracker.toml");
    match Config::load(&path) {
        Err(ConfigError::Parse {
            path: parsed_path, ..
        }) => {
            assert_eq!(parsed_path, path);
        }
        other => panic!("expected Parse error, got {other:?}"),
    }
}

#[test]
fn surfaces_parse_error_with_path() {
    let path = fixture("invalid_syntax.toml");
    match Config::load(&path) {
        Err(ConfigError::Parse {
            path: parsed_path, ..
        }) => {
            assert_eq!(parsed_path, path);
        }
        other => panic!("expected Parse error, got {other:?}"),
    }
}

#[test]
fn surfaces_missing_file() {
    match Config::load(fixture("does_not_exist.toml")) {
        Err(ConfigError::NotFound { path }) => {
            assert!(path.ends_with("does_not_exist.toml"));
        }
        other => panic!("expected NotFound error, got {other:?}"),
    }
}

fn assert_invalid(fixture_name: &str, expected_field: &str) {
    match Config::load(fixture(fixture_name)) {
        Err(ConfigError::Invalid { message }) => {
            assert!(
                message.contains(expected_field),
                "expected message to mention {expected_field}, got: {message}",
            );
        }
        other => panic!("expected Invalid error for {fixture_name}, got {other:?}"),
    }
}
