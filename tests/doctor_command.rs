//! Integration tests for `cupola doctor` (T7.9.c).
//!
//! Drives `application::doctor::run` end-to-end against mock `Tracker`
//! and mock `AgentRunner` probes plus a temp `.cupola/` so each row's
//! status can be asserted without touching a real backend. The smallest
//! vertical slice from `docs/commands/doctor.md`:
//!
//! - Start-readiness all-`✅` happy path → exit 0, output contains
//!   `✅ tracker token` and `✅ agent runners 1/1 healthy`.
//! - Tracker-probe failure → `❌ tracker token` row + exit 1.
//! - Partial runner failure → per-row `⚠️` reporting at the runner row,
//!   non-fatal so long as one runner is healthy (R-AR.17).
//! - All runners failing → `❌ agent runners` row + exit 1.
//! - Optional label missing → `⚠️` operational row + exit 0.
//!
//! A binary-level CLI smoke also pins the uninitialised-repo path: a
//! repo with no `.cupola/cupola.toml` must surface `❌ config` and exit
//! 1, exercising the inbound CLI handler's wiring.

mod common;

use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{Result, anyhow};
use async_trait::async_trait;

use common::{TestResult, init_repo, run_cmd};
use cupola::application::doctor::{self, CheckStatus, DoctorReport};
use cupola::application::port::agent_runner::{
    AgentHandle, AgentRequest, AgentRunner, ProbeReport, RunnerUnavailable, Slot, SpawnError,
};
use cupola::application::port::tracker::{Tracker, TrackerProbe};
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, TrustOutcome,
};

/// Bundled-asset version that integration tests inject as the
/// "expected" version. Real wiring is owned by the binary; the use case
/// just compares the injected value against `.cupola/settings/.version`.
const TEST_BUNDLED_VERSION: &str = "v1.0.0";

// ---- FakeTracker ---------------------------------------------------------

/// Minimal Tracker double covering only the probe + label-list surface
/// the doctor use case touches. Every other trait method is configured
/// as a `panic!` so an accidental new dependency on it from the doctor
/// path fails loudly before reaching CI.
struct FakeTracker {
    probe: Mutex<Option<Result<TrackerProbe>>>,
    labels: Mutex<Option<Result<Vec<String>>>>,
}

impl FakeTracker {
    fn ok_with_labels(identity: &str, labels: Vec<&str>) -> Self {
        Self {
            probe: Mutex::new(Some(Ok(TrackerProbe {
                identity: Some(identity.to_string()),
            }))),
            labels: Mutex::new(Some(Ok(labels.into_iter().map(String::from).collect()))),
        }
    }

    fn probe_failing(reason: &'static str) -> Self {
        Self {
            probe: Mutex::new(Some(Err(anyhow!("{reason}")))),
            labels: Mutex::new(Some(Ok(Vec::new()))),
        }
    }
}

#[async_trait]
impl Tracker for FakeTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        panic!("FakeTracker::list_open_issues must not be called from doctor")
    }
    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        panic!("FakeTracker::check_label_actor must not be called from doctor")
    }
    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("FakeTracker::create_or_find_pr must not be called from doctor")
    }
    async fn observe_pr(&self, _pr_number: u64) -> Result<Option<PrObservation>> {
        panic!("FakeTracker::observe_pr must not be called from doctor")
    }
    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        panic!("FakeTracker::remove_label must not be called from doctor")
    }
    async fn probe(&self) -> Result<TrackerProbe> {
        self.probe
            .lock()
            .map_err(|_| anyhow!("FakeTracker probe mutex poisoned"))?
            .take()
            .ok_or_else(|| anyhow!("FakeTracker probe consumed twice"))?
    }
    async fn list_labels(&self) -> Result<Vec<String>> {
        self.labels
            .lock()
            .map_err(|_| anyhow!("FakeTracker labels mutex poisoned"))?
            .take()
            .ok_or_else(|| anyhow!("FakeTracker list_labels consumed twice"))?
    }
}

// ---- FakeAgentRunner -----------------------------------------------------

/// Minimal AgentRunner double scoped to the probe surface. `spawn`,
/// `try_acquire_slot`, and `id` exist only to satisfy the trait
/// requirement; doctor never reaches them so they panic on use.
struct FakeAgentRunner {
    id: String,
    probe: Mutex<Option<Result<ProbeReport>>>,
}

impl FakeAgentRunner {
    fn healthy(id: &str) -> Self {
        Self {
            id: id.to_string(),
            probe: Mutex::new(Some(Ok(ProbeReport {
                runner_id: id.to_string(),
                ok: true,
                message: None,
            }))),
        }
    }

    fn unhealthy(id: &str, message: &str) -> Self {
        Self {
            id: id.to_string(),
            probe: Mutex::new(Some(Ok(ProbeReport {
                runner_id: id.to_string(),
                ok: false,
                message: Some(message.to_string()),
            }))),
        }
    }

    fn probe_errors(id: &str, reason: &'static str) -> Self {
        Self {
            id: id.to_string(),
            probe: Mutex::new(Some(Err(anyhow!("{reason}")))),
        }
    }
}

#[async_trait]
impl AgentRunner for FakeAgentRunner {
    fn id(&self) -> &str {
        &self.id
    }
    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
        panic!("FakeAgentRunner::try_acquire_slot must not be called from doctor")
    }
    async fn spawn(
        &self,
        _slot: Slot,
        _req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
        panic!("FakeAgentRunner::spawn must not be called from doctor")
    }
    async fn probe(&self) -> Result<ProbeReport> {
        self.probe
            .lock()
            .map_err(|_| anyhow!("FakeAgentRunner probe mutex poisoned"))?
            .take()
            .ok_or_else(|| anyhow!("FakeAgentRunner probe consumed twice"))?
    }
}

// ---- Helpers -------------------------------------------------------------

/// Stage `.cupola/` with the artifacts the doctor's start-readiness
/// section depends on: a valid `cupola.toml` and `cupola.db`. The
/// optional `assets/labels` rows are seeded by individual tests when
/// they need them; the start path here only requires what's listed in
/// `docs/commands/doctor.md`'s start table.
fn stage_repo(repo: &Path) -> TestResult {
    use std::fs;
    let cupola_dir = repo.join(".cupola");
    fs::create_dir_all(&cupola_dir)?;
    fs::write(
        cupola_dir.join("cupola.toml"),
        r#"language = "ja"
[tracker]
kind = "github"
owner = "kyuki3rain"
repo = "cupola"
default_branch = "main"
"#,
    )?;
    // The start-readiness `database` row only checks for file presence,
    // mirroring `docs/commands/doctor.md`. A real `cupola init` migrates
    // the file but the doctor row does not assert schema state.
    fs::write(cupola_dir.join("cupola.db"), b"")?;
    Ok(())
}

fn ok_report(report: &DoctorReport, name: &str) -> bool {
    report
        .start
        .iter()
        .chain(report.operational.iter())
        .any(|row| row.name == name && matches!(row.status, CheckStatus::Ok))
}

fn fail_report(report: &DoctorReport, name: &str) -> bool {
    report
        .start
        .iter()
        .any(|row| row.name == name && matches!(row.status, CheckStatus::Fail))
}

fn warn_report(report: &DoctorReport, name: &str) -> bool {
    report
        .operational
        .iter()
        .any(|row| row.name == name && matches!(row.status, CheckStatus::Warn))
}

fn render(report: &DoctorReport) -> Result<String, Box<dyn std::error::Error>> {
    let mut buf: Vec<u8> = Vec::new();
    report.render(&mut buf)?;
    Ok(String::from_utf8(buf)?)
}

// ---- Tests ---------------------------------------------------------------

/// First failing test from the issue: with all probes succeeding,
/// `cupola doctor` exits 0 and the rendered output contains the
/// `✅ tracker token` and `✅ agent runners 1/1 healthy` lines per
/// `docs/commands/doctor.md`.
#[tokio::test]
async fn doctor_all_probes_succeeding_exits_zero_with_ok_rows() -> TestResult {
    let tmp = tempfile::TempDir::new()?;
    stage_repo(tmp.path())?;

    let tracker = FakeTracker::ok_with_labels(
        "kyuki3rain",
        vec!["agent:ready", "weight:light", "weight:heavy"],
    );
    let runners: Vec<Arc<dyn AgentRunner>> =
        vec![Arc::new(FakeAgentRunner::healthy("claude-code-primary"))];

    let report = doctor::run(
        tmp.path(),
        Some(&tracker as &dyn Tracker),
        None,
        &runners,
        runners.len(),
        TEST_BUNDLED_VERSION,
    )
    .await;

    assert!(
        !report.has_start_failure(),
        "expected exit 0; report: {report:#?}",
    );
    let out = render(&report)?;
    assert!(
        out.contains("✅ tracker token"),
        "expected ✅ tracker token row; got:\n{out}",
    );
    assert!(
        out.contains("✅ agent runners")
            && out.contains("1/1 healthy")
            && out.contains("claude-code-primary"),
        "expected ✅ agent runners 1/1 healthy (claude-code-primary); got:\n{out}",
    );
    Ok(())
}

/// Failing tracker probe → `❌ tracker token` row plus exit 1 per the
/// "any Fail in Start Readiness → exit 1" rule.
#[tokio::test]
async fn doctor_tracker_probe_failure_marks_start_failure() -> TestResult {
    let tmp = tempfile::TempDir::new()?;
    stage_repo(tmp.path())?;

    let tracker = FakeTracker::probe_failing("not authenticated");
    let runners: Vec<Arc<dyn AgentRunner>> =
        vec![Arc::new(FakeAgentRunner::healthy("claude-code-primary"))];

    let report = doctor::run(
        tmp.path(),
        Some(&tracker as &dyn Tracker),
        None,
        &runners,
        runners.len(),
        TEST_BUNDLED_VERSION,
    )
    .await;

    assert!(
        report.has_start_failure(),
        "expected at least one Fail in Start Readiness; report: {report:#?}",
    );
    assert!(
        fail_report(&report, "tracker token"),
        "expected `tracker token` Fail row; report: {report:#?}",
    );
    let out = render(&report)?;
    assert!(
        out.contains("❌ tracker token"),
        "expected ❌ tracker token line; got:\n{out}",
    );
    Ok(())
}

/// Partial runner failure: at least one runner reports healthy → the
/// `agent runners` row stays non-fatal (R-AR.17). Failed runners are
/// still surfaced individually so operators can investigate.
#[tokio::test]
async fn doctor_partial_runner_failure_is_non_fatal() -> TestResult {
    let tmp = tempfile::TempDir::new()?;
    stage_repo(tmp.path())?;

    let tracker = FakeTracker::ok_with_labels(
        "kyuki3rain",
        vec!["agent:ready", "weight:light", "weight:heavy"],
    );
    let runners: Vec<Arc<dyn AgentRunner>> = vec![
        Arc::new(FakeAgentRunner::healthy("claude-code-primary")),
        Arc::new(FakeAgentRunner::unhealthy(
            "claude-code-secondary",
            "claude --version returned non-zero",
        )),
    ];

    let report = doctor::run(
        tmp.path(),
        Some(&tracker as &dyn Tracker),
        None,
        &runners,
        runners.len(),
        TEST_BUNDLED_VERSION,
    )
    .await;

    assert!(
        !report.has_start_failure(),
        "partial runner failure must not set start failure; report: {report:#?}",
    );
    assert!(
        ok_report(&report, "agent runners"),
        "expected agent runners row to remain Ok with one healthy runner; report: {report:#?}",
    );
    let out = render(&report)?;
    assert!(
        out.contains("1/2 healthy"),
        "expected `1/2 healthy` summary; got:\n{out}",
    );
    Ok(())
}

/// All runners failing — including a probe error case — collapses into
/// the documented "all runners failed" fatal branch (R-AR.17).
#[tokio::test]
async fn doctor_all_runners_failing_marks_start_failure() -> TestResult {
    let tmp = tempfile::TempDir::new()?;
    stage_repo(tmp.path())?;

    let tracker = FakeTracker::ok_with_labels(
        "kyuki3rain",
        vec!["agent:ready", "weight:light", "weight:heavy"],
    );
    let runners: Vec<Arc<dyn AgentRunner>> = vec![
        Arc::new(FakeAgentRunner::unhealthy("a", "down")),
        Arc::new(FakeAgentRunner::probe_errors("b", "boom")),
    ];

    let report = doctor::run(
        tmp.path(),
        Some(&tracker as &dyn Tracker),
        None,
        &runners,
        runners.len(),
        TEST_BUNDLED_VERSION,
    )
    .await;

    assert!(
        report.has_start_failure(),
        "all-runner-failure must set start failure; report: {report:#?}",
    );
    assert!(
        fail_report(&report, "agent runners"),
        "expected agent runners Fail row; report: {report:#?}",
    );
    Ok(())
}

/// Missing optional `agent:ready` label → operational `⚠️` only;
/// start-readiness stays clean and exit 0.
#[tokio::test]
async fn doctor_missing_optional_label_is_warn_not_fail() -> TestResult {
    let tmp = tempfile::TempDir::new()?;
    stage_repo(tmp.path())?;

    let tracker = FakeTracker::ok_with_labels(
        "kyuki3rain",
        // No `agent:ready`; both weight labels are still present so the
        // weight row stays Ok.
        vec!["weight:light", "weight:heavy"],
    );
    let runners: Vec<Arc<dyn AgentRunner>> = vec![Arc::new(FakeAgentRunner::healthy("primary"))];

    let report = doctor::run(
        tmp.path(),
        Some(&tracker as &dyn Tracker),
        None,
        &runners,
        runners.len(),
        TEST_BUNDLED_VERSION,
    )
    .await;

    assert!(
        !report.has_start_failure(),
        "missing optional labels must not fail start; report: {report:#?}",
    );
    assert!(
        warn_report(&report, "agent:ready label"),
        "expected `agent:ready label` warn row; report: {report:#?}",
    );
    let out = render(&report)?;
    assert!(
        out.contains("⚠️ agent:ready label"),
        "expected ⚠️ agent:ready label line; got:\n{out}",
    );
    Ok(())
}

/// Render section headers and per-row symbols match
/// `docs/commands/doctor.md`'s output layout.
#[tokio::test]
async fn doctor_render_uses_documented_section_headers_and_symbols() -> TestResult {
    let tmp = tempfile::TempDir::new()?;
    stage_repo(tmp.path())?;

    let tracker = FakeTracker::ok_with_labels(
        "kyuki3rain",
        vec!["agent:ready", "weight:light", "weight:heavy"],
    );
    let runners: Vec<Arc<dyn AgentRunner>> = vec![Arc::new(FakeAgentRunner::healthy("primary"))];

    let report = doctor::run(
        tmp.path(),
        Some(&tracker as &dyn Tracker),
        None,
        &runners,
        runners.len(),
        TEST_BUNDLED_VERSION,
    )
    .await;
    let out = render(&report)?;

    assert!(out.contains("Start Readiness"), "missing header:\n{out}");
    assert!(
        out.contains("Operational Readiness"),
        "missing header:\n{out}",
    );
    let start_pos = out
        .find("Start Readiness")
        .ok_or("Start Readiness header missing")?;
    let op_pos = out
        .find("Operational Readiness")
        .ok_or("Operational Readiness header missing")?;
    assert!(
        start_pos < op_pos,
        "Start Readiness must precede Operational Readiness:\n{out}",
    );
    Ok(())
}

/// Binary-level smoke: an uninitialised repo (no `.cupola/cupola.toml`)
/// must surface `❌ config` and exit 1, exercising the inbound CLI
/// handler's wiring without exercising the tracker / runner probes.
#[test]
fn doctor_uninitialized_repo_exits_one_with_config_fail() -> TestResult {
    let tmp = tempfile::TempDir::new()?;
    common::git_init(tmp.path())?;

    let out = run_cmd(tmp.path(), &["doctor"])?;
    assert_eq!(
        out.status.code(),
        Some(1),
        "expected exit 1; stderr={}",
        String::from_utf8_lossy(&out.stderr),
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stdout.contains("❌ config") || stderr.contains("❌ config"),
        "expected ❌ config row in output; stdout=\n{stdout}\nstderr=\n{stderr}",
    );
    Ok(())
}

/// Binary-level smoke: a fully initialised repo (i.e. `cupola init`
/// already ran) still surfaces failures because tracker / runners are
/// not configured. The row table itself must render — pinning the wiring
/// from the use case to the inbound CLI handler.
#[test]
fn doctor_initialized_repo_renders_section_headers() -> TestResult {
    let tmp = init_repo()?;
    let out = run_cmd(tmp.path(), &["doctor"])?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    let combined = format!("{stdout}\n{stderr}");
    assert!(
        combined.contains("Start Readiness"),
        "missing Start Readiness header; got:\n{combined}",
    );
    assert!(
        combined.contains("Operational Readiness"),
        "missing Operational Readiness header; got:\n{combined}",
    );
    Ok(())
}
