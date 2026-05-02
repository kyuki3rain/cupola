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

    assert_eq!(cfg.tracker.owner, "alice");
    assert_eq!(cfg.tracker.repo, "demo");
    assert_eq!(cfg.tracker.kind, "github");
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

    assert_eq!(cfg.language, "ja");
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
    assert_eq!(runner.max_concurrent, 1);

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

    assert_eq!(cfg.log.level, "debug");

    Ok(())
}

#[test]
fn rejects_empty_tracker_owner() {
    match Config::load(fixture("invalid_empty_owner.toml")) {
        Err(ConfigError::Invalid { message }) => {
            assert!(
                message.contains("tracker.owner"),
                "expected message to mention tracker.owner, got: {message}",
            );
        }
        other => panic!("expected Invalid error, got {other:?}"),
    }
}

#[test]
fn rejects_empty_tracker_repo() {
    match Config::load(fixture("invalid_empty_repo.toml")) {
        Err(ConfigError::Invalid { message }) => {
            assert!(
                message.contains("tracker.repo"),
                "expected message to mention tracker.repo, got: {message}",
            );
        }
        other => panic!("expected Invalid error, got {other:?}"),
    }
}

#[test]
fn rejects_missing_tracker_section() {
    match Config::load(fixture("invalid_missing_tracker.toml")) {
        Err(ConfigError::Parse { .. }) => {}
        other => panic!("expected Parse error, got {other:?}"),
    }
}

#[test]
fn rejects_empty_runners() {
    match Config::load(fixture("invalid_no_runners.toml")) {
        Err(ConfigError::Invalid { message }) => {
            assert!(
                message.contains("agent.runners"),
                "expected message to mention agent.runners, got: {message}",
            );
        }
        other => panic!("expected Invalid error, got {other:?}"),
    }
}

#[test]
fn surfaces_parse_error() {
    match Config::load(fixture("invalid_syntax.toml")) {
        Err(ConfigError::Parse { .. }) => {}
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
