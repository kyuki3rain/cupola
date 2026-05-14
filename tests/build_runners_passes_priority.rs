//! Integration test for issue #174 — `cli::build_runners` must
//! forward each `[[agent.runners]]` entry's `priority` onto the
//! [`ConfiguredRunner`] tuple that [`RunnerPool::new`] consumes.
//!
//! Without this contract, a `priority = 50` set in `cupola.toml` would
//! be silently dropped at the adapter boundary and the pool would fall
//! back to slice-order admission — the exact R-PL.7 / R-AR.13
//! violation #174 fixes. This file pins the wiring between
//! `RunnerConfig.priority` and `ConfiguredRunner.priority`.
//!
//! Why an integration test rather than a unit test:
//! `cli::build_runners` lives in the binary adapter and the chain it
//! anchors is `cupola.toml` → `RunnerConfig` → `ConfiguredRunner` →
//! `RunnerPool`. Going through a real `Config` parse keeps the test
//! honest about the field name and TOML schema, so a future rename of
//! the `priority` field would surface here too.

use std::path::PathBuf;

use anyhow::Result;
use tempfile::TempDir;

use cupola::adapter::inbound::cli;
use cupola::application::config::Config;

type TestResult = Result<()>;

/// Write a `cupola.toml` whose `[[agent.runners]]` entries declare
/// priorities deliberately out of slice order (low first, high
/// second). `build_runners` must preserve each runner's `priority` on
/// the returned `ConfiguredRunner` so the pool can sort.
#[test]
fn build_runners_forwards_priority_from_config() -> TestResult {
    let tmp = TempDir::new()?;
    let config_path = tmp.path().join("cupola.toml");
    std::fs::write(
        &config_path,
        r#"
language = "en"

[tracker]
kind = "github"
owner = "your-org"
repo = "your-repo"
default_branch = "main"
trusted_associations = ["Owner"]
trusted_reviewers = []

[[agent.runners]]
id = "low-priority-runner"
kind = "claude-code"
priority = 50
max_concurrent = 1

[[agent.runners]]
id = "high-priority-runner"
kind = "claude-code"
priority = 200
max_concurrent = 1
"#,
    )?;

    let cfg = Config::load(&config_path)?;
    let configured =
        cli::build_runners(&cfg.agent.runners, PathBuf::from("/tmp/cupola-logs"), None);

    assert_eq!(
        configured.len(),
        2,
        "both claude-code runners must round-trip through build_runners",
    );
    // The function preserves slice order; sorting is the pool's job.
    // What matters here is that each runner's `priority` matches the
    // declared value — that's the propagation #174 fixes.
    assert_eq!(
        configured[0].runner.id(),
        "low-priority-runner",
        "build_runners must preserve declaration order for the pool's stable tie-break",
    );
    assert_eq!(
        configured[0].priority, 50,
        "priority=50 in cupola.toml must reach ConfiguredRunner unchanged",
    );
    assert_eq!(configured[1].runner.id(), "high-priority-runner");
    assert_eq!(
        configured[1].priority, 200,
        "priority=200 in cupola.toml must reach ConfiguredRunner unchanged",
    );

    Ok(())
}
