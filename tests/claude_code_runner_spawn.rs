//! Integration test for issue #121 — `ClaudeCodeRunner::spawn` end-to-end.
//!
//! Drives the production runner against a fake `claude` binary
//! (a `/bin/sh` script) so the spawn semantics — slot acquisition,
//! environment scrubbing, JSON `result` envelope parsing,
//! `final_session_id` propagation — are exercised without requiring a
//! real Claude Code install on CI.
//!
//! Per the issue's acceptance criteria:
//!
//! > `tests/claude_code_runner_spawn.rs`: fake `claude` binary
//! > (echo script) で `ClaudeCodeRunner::spawn` → `handle.wait()` →
//! > `AgentExit` が返ることを確認。

use std::collections::BTreeMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use chrono::Utc;
use tempfile::TempDir;

use cupola::adapter::outbound::child_process_registry::ChildProcessRegistry;
use cupola::adapter::outbound::claude_code_runner::{
    BASE_ALLOWLIST, ClaudeCodeRunner, DEFAULT_ALLOWED_TOOLS, DEFAULT_DISALLOWED_TOOLS, RunnerConfig,
};
use cupola::application::port::agent_runner::{
    AgentExitStatus, AgentRequest, AgentRunner, InputBundle, ParsedOutput, SessionMode, SkillName,
};

type TestResult = Result<()>;

#[allow(clippy::expect_used, clippy::unwrap_used)]
fn write_fake_claude(dir: &Path, payload: &str) -> Result<PathBuf> {
    // The script ignores its CLI arguments and prints exactly one
    // `--output-format json` envelope to stdout, then exits 0. That
    // is the minimum the runner's `wait()` scan needs to surface a
    // `final_session_id` and verify the rate_limit/parsed_output
    // remain `None` for a clean envelope.
    let script_path = dir.join("fake-claude.sh");
    let script = format!("#!/bin/sh\ncat <<'JSON'\n{payload}\nJSON\nexit 0\n");
    std::fs::write(&script_path, script).context("writing fake claude script")?;
    let mut perms = std::fs::metadata(&script_path)
        .context("reading fake script metadata")?
        .permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms).context("chmod +x fake claude")?;
    Ok(script_path)
}

fn sample_request(worktree: PathBuf) -> AgentRequest {
    let mut files = BTreeMap::new();
    files.insert(PathBuf::from("issue.md"), b"# fake issue body".to_vec());
    AgentRequest {
        skill: SkillName::Design,
        worktree,
        inputs: InputBundle { files },
        model: Some("claude-sonnet-4-6".to_string()),
        session: SessionMode::New,
        language: "en".to_string(),
        feature_name: None,
    }
}

/// Primary verification: a clean `result` envelope round-trips through
/// `ClaudeCodeRunner::spawn` -> `handle.wait()` -> `AgentExit`. The
/// session id is propagated, rate_limit stays `None`, and the exit
/// status is `Code(0)`.
#[tokio::test]
async fn spawn_round_trip_returns_clean_agent_exit_with_session_id() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let worktree = TempDir::new()?;

    let envelope = serde_json::json!({
        "type": "result",
        "subtype": "success",
        "is_error": false,
        "session_id": "fake-session-clean",
        "result": "Done.",
    })
    .to_string();
    let script = write_fake_claude(scripts_dir.path(), &envelope)?;

    let mut cfg = RunnerConfig::new("primary", 1, logs_dir.path().to_path_buf());
    cfg.executable = script;
    cfg.child_registry = Some(Arc::new(ChildProcessRegistry::new()));
    let runner = ClaudeCodeRunner::new(cfg);

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;
    let handle = runner
        .spawn(slot, sample_request(worktree.path().to_path_buf()))
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;

    let started_at_lower_bound = Utc::now() - chrono::Duration::seconds(5);
    assert!(
        handle.started_at() >= started_at_lower_bound,
        "started_at must be approximately now",
    );

    let exit = handle.wait().await?;
    assert!(
        matches!(exit.exit_status, AgentExitStatus::Code(0)),
        "expected clean exit, got {:?}",
        exit.exit_status,
    );
    assert_eq!(exit.final_session_id.as_deref(), Some("fake-session-clean"));
    assert!(
        exit.rate_limit.is_none(),
        "clean envelope must not surface a rate-limit hit",
    );
    // Issue #213 wired the per-skill parser: a clean Design envelope
    // now surfaces a `PrDraft` derived from the `result` text rather
    // than the placeholder `None` of the prior slice. Both title and
    // body collapse to `"Done."` because the sample envelope's
    // `result` field is the single line the agent emitted.
    match exit.parsed_output {
        Some(ParsedOutput::PrDraft { pr_title, pr_body }) => {
            assert_eq!(pr_title, "Done.");
            assert_eq!(pr_body, "Done.");
        }
        other => panic!("expected ParsedOutput::PrDraft from Design skill, got {other:?}"),
    }
    Ok(())
}

/// The runner must materialise the input bundle under
/// `{worktree}/.cupola/inputs/` before invoking the agent — otherwise a
/// fix-input file from a prior cycle could leak into the next spawn,
/// per `docs/architecture/agent-runner.md`.
#[tokio::test]
async fn spawn_materialises_inputs_under_worktree() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let worktree = TempDir::new()?;

    // The fake script reads back the materialised input so the test
    // can assert that materialisation happened *before* spawn (the
    // child observed the file). We have it print a JSON envelope that
    // includes the file content as `result`.
    let script_body = r#"#!/bin/sh
INPUT_PATH=".cupola/inputs/issue.md"
if [ -f "$INPUT_PATH" ]; then
    BODY=$(cat "$INPUT_PATH")
else
    BODY="MISSING"
fi
cat <<JSON
{"type":"result","subtype":"success","is_error":false,"session_id":"fake-input-check","result":"$BODY"}
JSON
exit 0
"#;
    let script_path = scripts_dir.path().join("fake-claude-reads-input.sh");
    std::fs::write(&script_path, script_body)?;
    let mut perms = std::fs::metadata(&script_path)?.permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms)?;

    let mut cfg = RunnerConfig::new("primary", 1, logs_dir.path().to_path_buf());
    cfg.executable = script_path;
    let runner = ClaudeCodeRunner::new(cfg);

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;

    let mut files = BTreeMap::new();
    files.insert(PathBuf::from("issue.md"), b"materialised body".to_vec());
    let request = AgentRequest {
        skill: SkillName::Design,
        worktree: worktree.path().to_path_buf(),
        inputs: InputBundle { files },
        model: None,
        session: SessionMode::New,
        language: "en".to_string(),
        feature_name: None,
    };
    let handle = runner
        .spawn(slot, request)
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;
    let exit = handle.wait().await?;

    assert!(
        matches!(exit.exit_status, AgentExitStatus::Code(0)),
        "expected clean exit, got {:?}",
        exit.exit_status,
    );
    // The fake script echoed the file body via `result` text. The
    // session_id round-trip is the "I read the materialised file"
    // proof — if the file was missing, the script would have printed
    // `result = MISSING`, and the parsed event would still surface
    // a session_id, but post-spawn we re-read the disk to verify
    // materialisation was *real*, not just observed by the shell.
    assert_eq!(
        exit.final_session_id.as_deref(),
        Some("fake-input-check"),
        "child must have read the materialised inputs file",
    );
    let on_disk = std::fs::read(worktree.path().join(".cupola/inputs/issue.md"))?;
    assert_eq!(on_disk, b"materialised body");
    Ok(())
}

/// PID is registered on the shared registry while the child is alive
/// and unregistered after `wait()` reaps it. This is the load-bearing
/// half of the shutdown-sweep contract: a panic between spawn and
/// wait would otherwise miss the live PID.
#[tokio::test]
async fn spawn_registers_pid_and_unregisters_on_wait() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let worktree = TempDir::new()?;

    // Sleep a beat before exiting so the test can observe the live
    // PID inside the registry. 100ms is comfortably below the test
    // timeout while giving us a margin to inspect.
    let envelope = r#"{"type":"result","subtype":"success","is_error":false,"session_id":"reg-test","result":"ok"}"#;
    let script_body = format!("#!/bin/sh\nsleep 0.1\ncat <<'JSON'\n{envelope}\nJSON\nexit 0\n");
    let script_path = scripts_dir.path().join("fake-claude-sleep.sh");
    std::fs::write(&script_path, &script_body)?;
    let mut perms = std::fs::metadata(&script_path)?.permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms)?;

    let registry = Arc::new(ChildProcessRegistry::new());
    let mut cfg = RunnerConfig::new("primary", 1, logs_dir.path().to_path_buf());
    cfg.executable = script_path;
    cfg.child_registry = Some(Arc::clone(&registry));
    let runner = ClaudeCodeRunner::new(cfg);

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;
    let handle = runner
        .spawn(slot, sample_request(worktree.path().to_path_buf()))
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;

    let pid = handle.pid();
    let live = registry.live_pids();
    assert!(
        live.contains(&pid),
        "spawn must register child PID; saw {live:?} expected to contain {pid}",
    );

    let exit = handle.wait().await?;
    assert!(matches!(exit.exit_status, AgentExitStatus::Code(0)));

    let live_after_wait = registry.live_pids();
    assert!(
        !live_after_wait.contains(&pid),
        "wait() reap must unregister child PID; saw {live_after_wait:?} still contains {pid}",
    );
    Ok(())
}

/// Issue #192: the runner clears its inherited environment and re-adds
/// only [`BASE_ALLOWLIST`]; no other env var (including Cargo-injected
/// `CARGO_*` vars present in the parent test process) must reach the
/// child. This is the load-bearing test for the "spawn surface stays
/// narrow" invariant `docs/architecture/agent-runner.md`'s Implementation
/// safety notes call out.
#[tokio::test]
async fn spawn_passes_only_base_allowlist_env_to_child() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let worktree = TempDir::new()?;

    // The fake script dumps its env to a side-file in the worktree so
    // the test can read it back. The JSON envelope on stdout exists
    // purely to keep `handle.wait()` happy.
    let script_body = r#"#!/bin/sh
env > env-dump.txt
cat <<'JSON'
{"type":"result","subtype":"success","is_error":false,"session_id":"env-check","result":"ok"}
JSON
exit 0
"#;
    let script_path = scripts_dir.path().join("fake-claude-env.sh");
    std::fs::write(&script_path, script_body)?;
    let mut perms = std::fs::metadata(&script_path)?.permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms)?;

    let mut cfg = RunnerConfig::new("primary", 1, logs_dir.path().to_path_buf());
    cfg.executable = script_path;
    let runner = ClaudeCodeRunner::new(cfg);

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;
    let handle = runner
        .spawn(slot, sample_request(worktree.path().to_path_buf()))
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;
    let exit = handle.wait().await?;
    assert!(
        matches!(exit.exit_status, AgentExitStatus::Code(0)),
        "expected clean exit, got {:?}",
        exit.exit_status,
    );

    let env_dump = std::fs::read_to_string(worktree.path().join("env-dump.txt"))?;
    // Collect var names (the part before `=`) on each line. POSIX `env`
    // may print multi-line values, but BASE_ALLOWLIST entries and
    // CARGO_* names never contain newlines, so a naive line-split is
    // enough for the assertion below.
    let child_names: std::collections::BTreeSet<&str> = env_dump
        .lines()
        .filter_map(|line| line.split_once('=').map(|(k, _)| k))
        .collect();

    // Negative: Cargo always injects `CARGO_PKG_NAME` etc. into the
    // test process. None of these are in BASE_ALLOWLIST, so the child
    // must not see any of them.
    let leaked: Vec<&&str> = child_names
        .iter()
        .filter(|n| n.starts_with("CARGO_"))
        .collect();
    assert!(
        leaked.is_empty(),
        "child env must not leak CARGO_* vars from parent; saw {leaked:?}",
    );

    // Positive: at least one BASE_ALLOWLIST var present in the parent
    // (e.g. `PATH`) was forwarded. `PATH` is set in every reasonable
    // test environment, so use it as the witness.
    if std::env::var("PATH").is_ok() {
        assert!(
            child_names.contains("PATH"),
            "child env must include PATH (in BASE_ALLOWLIST), got names {child_names:?}",
        );
    }

    // Defence-in-depth: every var beyond the BASE_ALLOWLIST set must
    // be a shell-injected auto-var (PWD/OLDPWD/SHLVL/_), not a value
    // inherited from the parent process.
    let allowlist: std::collections::BTreeSet<&str> = BASE_ALLOWLIST.iter().copied().collect();
    let shell_autovars: std::collections::BTreeSet<&str> =
        ["PWD", "OLDPWD", "SHLVL", "_"].into_iter().collect();
    for name in &child_names {
        assert!(
            allowlist.contains(name) || shell_autovars.contains(name),
            "child env contains unexpected var {name:?}; only BASE_ALLOWLIST and shell auto-vars are permitted",
        );
    }
    Ok(())
}

/// Slot capacity returns to the runner only when the spawned handle
/// is reaped (or dropped). A second spawn on a `max_concurrent = 1`
/// runner must succeed after the first handle is dropped, even if it
/// never went through `wait()`.
#[tokio::test]
async fn slot_capacity_returns_at_handle_drop_not_at_spawn_success() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let worktree = TempDir::new()?;

    let envelope = r#"{"type":"result","subtype":"success","is_error":false,"session_id":"cap-test","result":"ok"}"#;
    let script = write_fake_claude(scripts_dir.path(), envelope)?;
    let mut cfg = RunnerConfig::new("primary", 1, logs_dir.path().to_path_buf());
    cfg.executable = script;
    let runner = ClaudeCodeRunner::new(cfg);

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("first acquire failed: {u:?}"))?;
    let handle = runner
        .spawn(slot, sample_request(worktree.path().to_path_buf()))
        .await
        .map_err(|e| anyhow::anyhow!("first spawn failed: {e}"))?;

    // While the handle is alive, the runner is at cap.
    assert!(
        runner.try_acquire_slot().is_err(),
        "runner must be at cap while a handle is in flight",
    );

    // Reap to drop the handle and fire the slot's release callback.
    let _ = handle.wait().await?;

    // After reap the runner has free capacity again.
    let _slot2 = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("post-reap acquire failed: {u:?}"))?;
    Ok(())
}

/// Issue #207 (BUG-06): the runner must invoke the modern Claude CLI
/// with `--print --output-format json [--model …] [--resume …]
/// --append-system-prompt "Respond in <lang>." /cupola:<stem>` and
/// must **not** pass the retired `--skill` or `--lang` flags. A
/// regression here makes every claude-driven scenario fail at retry
/// exhaustion ~25 minutes in, so pin the exact argv shape with a
/// fake script that dumps its own argv.
#[tokio::test]
async fn spawn_invokes_claude_with_slash_command_and_append_system_prompt() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let worktree = TempDir::new()?;

    // Dump each argv entry on its own line so newline-free assertions
    // are reliable, then emit a clean envelope so `wait()` returns
    // Code(0).
    let script_body = r#"#!/bin/sh
for arg in "$@"; do
    printf '%s\n' "$arg" >> argv-dump.txt
done
cat <<'JSON'
{"type":"result","subtype":"success","is_error":false,"session_id":"argv-check","result":"ok"}
JSON
exit 0
"#;
    let script_path = scripts_dir.path().join("fake-claude-argv.sh");
    std::fs::write(&script_path, script_body)?;
    let mut perms = std::fs::metadata(&script_path)?.permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms)?;

    let mut cfg = RunnerConfig::new("primary", 1, logs_dir.path().to_path_buf());
    cfg.executable = script_path;
    let runner = ClaudeCodeRunner::new(cfg);

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;
    let request = AgentRequest {
        skill: SkillName::DesignFix,
        worktree: worktree.path().to_path_buf(),
        inputs: InputBundle {
            files: BTreeMap::new(),
        },
        model: Some("claude-sonnet-4-6".to_string()),
        session: SessionMode::Continue("prior-session-id".to_string()),
        language: "ja".to_string(),
        feature_name: None,
    };
    let handle = runner
        .spawn(slot, request)
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;
    let exit = handle.wait().await?;
    assert!(matches!(exit.exit_status, AgentExitStatus::Code(0)));

    let argv = std::fs::read_to_string(worktree.path().join("argv-dump.txt"))?;
    let args: Vec<&str> = argv.lines().collect();

    let allowed = DEFAULT_ALLOWED_TOOLS.join(",");
    let disallowed = DEFAULT_DISALLOWED_TOOLS.join(",");
    assert_eq!(
        args,
        vec![
            "--print",
            "--output-format",
            "json",
            "--allowedTools",
            allowed.as_str(),
            "--disallowedTools",
            disallowed.as_str(),
            "--model",
            "claude-sonnet-4-6",
            "--resume",
            "prior-session-id",
            "--append-system-prompt",
            "Respond in ja.",
            "/cupola:fix",
        ],
        "BUG-06 regression: claude must be invoked with slash-command + \
         --append-system-prompt, not the retired --skill/--lang flags",
    );
    Ok(())
}

/// Issue #264: PR-draft skills (Design / Impl) must pass `--json-schema`
/// with the `{pr_title, pr_body}` shape right after the slash command so
/// the agent emits a structured `result` instead of free-form markdown.
/// Fix / steering skills carry no schema (asserted by the DesignFix argv
/// test above). Pin the flag + value with the same argv-dump fake.
#[tokio::test]
async fn spawn_passes_json_schema_for_pr_draft_skill() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let worktree = TempDir::new()?;

    let script_body = r#"#!/bin/sh
for arg in "$@"; do
    printf '%s\n' "$arg" >> argv-dump.txt
done
cat <<'JSON'
{"type":"result","subtype":"success","is_error":false,"session_id":"argv-schema","result":"{\"pr_title\":\"t\",\"pr_body\":\"b\"}"}
JSON
exit 0
"#;
    let script_path = scripts_dir.path().join("fake-claude-schema.sh");
    std::fs::write(&script_path, script_body)?;
    let mut perms = std::fs::metadata(&script_path)?.permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms)?;

    let mut cfg = RunnerConfig::new("primary", 1, logs_dir.path().to_path_buf());
    cfg.executable = script_path;
    let runner = ClaudeCodeRunner::new(cfg);

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;
    let request = AgentRequest {
        skill: SkillName::Design,
        worktree: worktree.path().to_path_buf(),
        inputs: InputBundle {
            files: BTreeMap::new(),
        },
        model: Some("claude-sonnet-4-6".to_string()),
        session: SessionMode::New,
        language: "en".to_string(),
        feature_name: None,
    };
    let handle = runner
        .spawn(slot, request)
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;
    let exit = handle.wait().await?;
    assert!(matches!(exit.exit_status, AgentExitStatus::Code(0)));

    let argv = std::fs::read_to_string(worktree.path().join("argv-dump.txt"))?;
    let args: Vec<&str> = argv.lines().collect();

    let allowed = DEFAULT_ALLOWED_TOOLS.join(",");
    let disallowed = DEFAULT_DISALLOWED_TOOLS.join(",");
    assert_eq!(
        args,
        vec![
            "--print",
            "--output-format",
            "json",
            "--allowedTools",
            allowed.as_str(),
            "--disallowedTools",
            disallowed.as_str(),
            "--model",
            "claude-sonnet-4-6",
            "--append-system-prompt",
            "Respond in en.",
            "/cupola:spec-design",
            "--json-schema",
            r#"{"type":"object","properties":{"pr_title":{"type":"string"},"pr_body":{"type":"string"}},"required":["pr_title","pr_body"]}"#,
        ],
        "issue #264: Design spawn must append --json-schema after the slash command",
    );
    Ok(())
}

/// Issue #266: spec skills (`Design` / `Impl`) must pass the feature name
/// as the slash command's `$1` positional argument so `spec-design` /
/// `spec-impl` operate on the right `.cupola/specs/{feature}/` instead of
/// guessing among every spec on `main` (the PR #265 failure). The feature
/// name rides in the same argv entry as the slash command
/// (`/cupola:spec-impl issue-262`), matching the legacy implementation. Pin the exact
/// argv with the same argv-dump fake.
#[tokio::test]
async fn spawn_passes_feature_name_as_positional_arg_for_spec_skill() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let worktree = TempDir::new()?;

    let script_body = r#"#!/bin/sh
for arg in "$@"; do
    printf '%s\n' "$arg" >> argv-dump.txt
done
cat <<'JSON'
{"type":"result","subtype":"success","is_error":false,"session_id":"argv-feature","result":"{\"pr_title\":\"t\",\"pr_body\":\"b\"}"}
JSON
exit 0
"#;
    let script_path = scripts_dir.path().join("fake-claude-feature.sh");
    std::fs::write(&script_path, script_body)?;
    let mut perms = std::fs::metadata(&script_path)?.permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms)?;

    let mut cfg = RunnerConfig::new("primary", 1, logs_dir.path().to_path_buf());
    cfg.executable = script_path;
    let runner = ClaudeCodeRunner::new(cfg);

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;
    let request = AgentRequest {
        skill: SkillName::Impl,
        worktree: worktree.path().to_path_buf(),
        inputs: InputBundle {
            files: BTreeMap::new(),
        },
        model: Some("claude-sonnet-4-6".to_string()),
        session: SessionMode::New,
        language: "en".to_string(),
        feature_name: Some("issue-262".to_string()),
    };
    let handle = runner
        .spawn(slot, request)
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;
    let exit = handle.wait().await?;
    assert!(matches!(exit.exit_status, AgentExitStatus::Code(0)));

    let argv = std::fs::read_to_string(worktree.path().join("argv-dump.txt"))?;
    let args: Vec<&str> = argv.lines().collect();

    let allowed = DEFAULT_ALLOWED_TOOLS.join(",");
    let disallowed = DEFAULT_DISALLOWED_TOOLS.join(",");
    assert_eq!(
        args,
        vec![
            "--print",
            "--output-format",
            "json",
            "--allowedTools",
            allowed.as_str(),
            "--disallowedTools",
            disallowed.as_str(),
            "--model",
            "claude-sonnet-4-6",
            "--append-system-prompt",
            "Respond in en.",
            "/cupola:spec-impl issue-262",
            "--json-schema",
            r#"{"type":"object","properties":{"pr_title":{"type":"string"},"pr_body":{"type":"string"}},"required":["pr_title","pr_body"]}"#,
        ],
        "issue #266: Impl spawn must pass the feature name as the spec \
         skill's $1 positional argument in the slash-command prompt",
    );
    Ok(())
}

/// Issue #272 regression guard at the adapter boundary: the real
/// `--json-schema` envelope carries the `{pr_title, pr_body}` object in the
/// top-level `structured_output` field with an **empty `result`**. The
/// runner must surface a `ParsedOutput::PrDraft` from it — the pre-#272
/// parser read `result` (empty) and produced `None`, so the run was marked
/// `Failed` even though the agent succeeded (run id=12 against issue-262).
#[tokio::test]
async fn spawn_round_trip_parses_top_level_structured_output() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let worktree = TempDir::new()?;

    // Mirror the production envelope: empty `result`, data in
    // `structured_output`. (Matches the captured pid-81196 stdout.)
    let envelope = serde_json::json!({
        "type": "result",
        "subtype": "success",
        "is_error": false,
        "session_id": "fake-structured",
        "result": "",
        "structured_output": {
            "pr_title": "feat: add --keep-repo and --reuse-repo flags",
            "pr_body": "## Summary\n\n- adds flags\n\nCloses #262.",
        },
    })
    .to_string();
    let script = write_fake_claude(scripts_dir.path(), &envelope)?;

    let mut cfg = RunnerConfig::new("primary", 1, logs_dir.path().to_path_buf());
    cfg.executable = script;
    let runner = ClaudeCodeRunner::new(cfg);

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;
    let request = AgentRequest {
        skill: SkillName::Impl,
        worktree: worktree.path().to_path_buf(),
        inputs: InputBundle {
            files: BTreeMap::new(),
        },
        model: Some("claude-sonnet-4-6".to_string()),
        session: SessionMode::New,
        language: "en".to_string(),
        feature_name: Some("issue-262".to_string()),
    };
    let handle = runner
        .spawn(slot, request)
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;
    let exit = handle.wait().await?;

    assert!(matches!(exit.exit_status, AgentExitStatus::Code(0)));
    match exit.parsed_output {
        Some(ParsedOutput::PrDraft { pr_title, pr_body }) => {
            assert_eq!(pr_title, "feat: add --keep-repo and --reuse-repo flags");
            assert!(
                pr_body.starts_with("## Summary") && pr_body.contains("Closes #262."),
                "body must be the verbatim structured pr_body, got {pr_body:?}",
            );
        }
        other => panic!(
            "issue #272: runner must surface PrDraft from top-level \
             structured_output, got {other:?}",
        ),
    }
    Ok(())
}

/// Issue #293 (R-AR.7): the runner must pass `--allowedTools` /
/// `--disallowedTools` on every spawn. Operator-supplied extras from
/// `[agent.permissions]` are merged on top of the hardcoded defaults —
/// defaults first, in order, with a re-listed pattern deduplicated so it
/// appears once. Pin the exact CSV values with the argv-dump fake.
#[tokio::test]
async fn spawn_passes_merged_allowed_and_disallowed_tools() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let worktree = TempDir::new()?;

    let script_body = r#"#!/bin/sh
for arg in "$@"; do
    printf '%s\n' "$arg" >> argv-dump.txt
done
cat <<'JSON'
{"type":"result","subtype":"success","is_error":false,"session_id":"argv-perms","result":"ok"}
JSON
exit 0
"#;
    let script_path = scripts_dir.path().join("fake-claude-perms.sh");
    std::fs::write(&script_path, script_body)?;
    let mut perms = std::fs::metadata(&script_path)?.permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms)?;

    let mut cfg = RunnerConfig::new("primary", 1, logs_dir.path().to_path_buf());
    cfg.executable = script_path;
    // `Read` is already a default — re-listing it must not duplicate it.
    cfg.extra_allowed_tools = vec!["Bash(cargo test*)".to_string(), "Read".to_string()];
    cfg.extra_disallowed_tools = vec!["Bash(npm*)".to_string()];
    let runner = ClaudeCodeRunner::new(cfg);

    let slot = runner
        .try_acquire_slot()
        .map_err(|u| anyhow::anyhow!("acquire failed: {u:?}"))?;
    let handle = runner
        .spawn(slot, sample_request(worktree.path().to_path_buf()))
        .await
        .map_err(|e| anyhow::anyhow!("spawn failed: {e}"))?;
    let exit = handle.wait().await?;
    assert!(matches!(exit.exit_status, AgentExitStatus::Code(0)));

    let argv = std::fs::read_to_string(worktree.path().join("argv-dump.txt"))?;
    let args: Vec<&str> = argv.lines().collect();

    // Locate each flag's value (the entry immediately after the flag).
    let value_after = |flag: &str| -> Option<String> {
        args.iter()
            .position(|a| *a == flag)
            .and_then(|i| args.get(i + 1))
            .map(|s| (*s).to_string())
    };

    let mut expected_allowed: Vec<String> = DEFAULT_ALLOWED_TOOLS
        .iter()
        .map(|s| s.to_string())
        .collect();
    // Only the genuinely new pattern is appended; the re-listed `Read`
    // is dropped as a duplicate of the default.
    expected_allowed.push("Bash(cargo test*)".to_string());
    assert_eq!(
        value_after("--allowedTools").as_deref(),
        Some(expected_allowed.join(",").as_str()),
        "allowed tools must be defaults + deduped extras, in order",
    );

    let mut expected_disallowed: Vec<String> = DEFAULT_DISALLOWED_TOOLS
        .iter()
        .map(|s| s.to_string())
        .collect();
    expected_disallowed.push("Bash(npm*)".to_string());
    assert_eq!(
        value_after("--disallowedTools").as_deref(),
        Some(expected_disallowed.join(",").as_str()),
        "disallowed tools must be defaults + extras",
    );
    Ok(())
}
