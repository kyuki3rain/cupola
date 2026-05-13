//! Integration test for issue #121 — `ClaudeCodeRunner::probe`.
//!
//! Per `docs/architecture/agent-runner.md`:
//!
//! > For Claude Code, the minimal probe is `claude --version`.
//!
//! Per the issue's acceptance criteria:
//!
//! > Doctor の `agent runners` チェックが `1/1 healthy` を返すことを
//! > 確認。
//!
//! Drives `Doctor::run` through a runner whose executable is a fake
//! `--version` shell script so the test does not depend on a real
//! `claude` binary on PATH.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use tempfile::TempDir;

use cupola::adapter::outbound::child_process_registry::ChildProcessRegistry;
use cupola::adapter::outbound::claude_code_runner::{ClaudeCodeRunner, RunnerConfig};
use cupola::application::doctor::{self, CheckStatus, DoctorReport};
use cupola::application::port::agent_runner::AgentRunner;
use cupola::application::port::tracker::Tracker;

type TestResult = Result<()>;

fn write_fake_version_script(dir: &Path, version_line: &str) -> Result<PathBuf> {
    // The fake script ignores its arguments other than --version and
    // prints exactly one line on stdout. The runner's probe captures
    // that line as the doctor row's `detail`.
    let path = dir.join("fake-claude-version.sh");
    let body = format!("#!/bin/sh\necho \"{version_line}\"\nexit 0\n");
    std::fs::write(&path, body).context("writing fake version script")?;
    let mut perms = std::fs::metadata(&path)
        .context("reading fake script metadata")?
        .permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&path, perms).context("chmod +x fake version script")?;
    Ok(path)
}

fn write_failing_script(dir: &Path) -> Result<PathBuf> {
    let path = dir.join("fake-claude-broken.sh");
    let body = "#!/bin/sh\necho \"bad install\" >&2\nexit 127\n";
    std::fs::write(&path, body).context("writing failing script")?;
    let mut perms = std::fs::metadata(&path)
        .context("reading metadata")?
        .permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&path, perms).context("chmod +x failing script")?;
    Ok(path)
}

/// Stub tracker for the doctor row plumbing — Doctor's
/// `agent runners` check ignores the tracker, but `Doctor::run`'s
/// signature requires one.
struct StubTracker;

#[async_trait::async_trait]
impl Tracker for StubTracker {
    async fn list_open_issues(&self) -> Result<Vec<cupola::domain::tracker::OpenIssueRecord>> {
        Ok(vec![])
    }
    async fn check_label_actor(
        &self,
        _ctx: cupola::domain::tracker::LabelActorCtx,
    ) -> Result<cupola::domain::tracker::TrustOutcome> {
        Ok(cupola::domain::tracker::TrustOutcome::Trusted)
    }
    async fn create_or_find_pr(
        &self,
        _req: cupola::domain::tracker::CreatePrRequest,
    ) -> Result<u64> {
        Ok(0)
    }
    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        Ok(())
    }
}

fn doctor_runner_row(report: &DoctorReport) -> Option<&doctor::DoctorRow> {
    report.start.iter().find(|r| r.name == "agent runners")
}

/// Primary verification: Doctor renders `1/1 healthy` for one
/// configured runner whose probe succeeds. The runner's id appears
/// in the parenthesised list so multi-runner pools can show *which*
/// runners are healthy, not just the count.
#[tokio::test]
async fn doctor_reports_one_of_one_healthy_for_a_passing_probe() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let repo_root = TempDir::new()?;
    let script = write_fake_version_script(scripts_dir.path(), "claude-fake 1.2.3")?;

    let mut cfg = RunnerConfig::new("primary", 2, logs_dir.path().to_path_buf());
    cfg.executable = script;
    cfg.child_registry = Some(Arc::new(ChildProcessRegistry::new()));
    let runner = ClaudeCodeRunner::new(cfg);
    let runners: Vec<Arc<dyn AgentRunner>> = vec![Arc::new(runner)];

    let report = doctor::run(
        repo_root.path(),
        Some(&StubTracker),
        None,
        &runners,
        1,
        "v0.1.0",
    )
    .await;
    let row = doctor_runner_row(&report)
        .ok_or_else(|| anyhow::anyhow!("agent runners row missing from doctor report"))?;
    assert!(
        matches!(row.status, CheckStatus::Ok),
        "expected Ok status, got {:?} (detail={:?})",
        row.status,
        row.detail,
    );
    let detail = row
        .detail
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("Ok row should still carry a detail line"))?;
    assert!(
        detail.contains("1/1 healthy"),
        "expected `1/1 healthy` in row detail (got {detail:?})",
    );
    assert!(
        detail.contains("primary"),
        "expected runner id in healthy list (got {detail:?})",
    );
    Ok(())
}

/// Companion: a runner whose probe fails surfaces as a Fail row
/// (since Doctor's policy: Fail when *every* runner probe fails).
#[tokio::test]
async fn doctor_reports_fail_when_only_runner_probe_fails() -> TestResult {
    let scripts_dir = TempDir::new()?;
    let logs_dir = TempDir::new()?;
    let repo_root = TempDir::new()?;
    let broken = write_failing_script(scripts_dir.path())?;

    let mut cfg = RunnerConfig::new("primary", 1, logs_dir.path().to_path_buf());
    cfg.executable = broken;
    let runner = ClaudeCodeRunner::new(cfg);
    let runners: Vec<Arc<dyn AgentRunner>> = vec![Arc::new(runner)];

    let report = doctor::run(
        repo_root.path(),
        Some(&StubTracker),
        None,
        &runners,
        1,
        "v0.1.0",
    )
    .await;
    let row =
        doctor_runner_row(&report).ok_or_else(|| anyhow::anyhow!("agent runners row missing"))?;
    assert!(
        matches!(row.status, CheckStatus::Fail),
        "broken probe must surface as Fail (got {:?})",
        row.status,
    );
    let detail = row
        .detail
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("Fail row should still carry a detail"))?;
    assert!(
        detail.contains("0/1 healthy"),
        "detail must report 0/1 healthy (got {detail:?})",
    );
    assert!(
        detail.contains("primary"),
        "detail must name the failing runner (got {detail:?})",
    );
    Ok(())
}
