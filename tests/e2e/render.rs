//! Config-template renderer shared by scenarios.
//!
//! `cupola init` writes a template `cupola.toml` with empty `language`,
//! `tracker.owner`, `tracker.repo`. Scenarios that drive doctor / start
//! against a real ephemeral repo replace it with a rendered version
//! that points at `(owner, name)` and pins the runner and polling
//! interval to deterministic values.
//!
//! Per `docs/testing/e2e-strategy.md §7 S01`, the rendered config must
//! carry all four `[[agent.runners]]` fields, a `[log]` section, and
//! the polling interval the scenario relies on.

/// Render a `cupola.toml` suitable for a daemon-running scenario:
/// `language="ja"`, `tracker.kind="github"`, one `[[agent.runners]]`
/// entry pinned to `kind="claude-code"`, and the supplied
/// `polling_interval_secs`. Set `max_concurrent` to 1 unless a
/// scenario (S14) needs more.
pub fn cupola_toml(
    owner: &str,
    repo: &str,
    polling_interval_secs: u64,
    max_concurrent: u32,
    max_retries: Option<u32>,
) -> String {
    let max_retries_line = max_retries
        .map(|n| format!("max_retries = {n}\n"))
        .unwrap_or_default();
    format!(
        r#"language = "ja"
polling_interval_secs = {polling_interval_secs}
{max_retries_line}
[tracker]
kind = "github"
owner = "{owner}"
repo = "{repo}"
default_branch = "main"

[[agent.runners]]
id = "primary"
kind = "claude-code"
priority = 100
max_concurrent = {max_concurrent}

[log]
level = "info"
"#
    )
}
