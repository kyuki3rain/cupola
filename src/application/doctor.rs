//! `cupola doctor` use case (T7.9.c).
//!
//! Authoritative for: R-CMD.5, R-AR.17. Implements the diagnostic
//! described in `docs/commands/doctor.md`: a Start-Readiness section
//! whose any-Fail forces exit 1, plus an Operational-Readiness section
//! whose Warn rows never fail the command.
//!
//! The use case is shaped so unit and integration tests can exercise
//! every row through mock `Tracker` / `AgentRunner` ports — the only
//! external surfaces the doctor depends on. Filesystem rows
//! (`.cupola/cupola.toml`, `.cupola/cupola.db`, `.cupola/settings/.version`,
//! the assets directory) read directly from `repo_root` because the
//! filesystem is itself the test surface, mirroring how
//! `application::status::run` and `application::logs::find_latest_log`
//! avoid an extra port per check.
//!
//! Rendering lives here too. Keeping it adjacent to the data model lets
//! integration tests assert against the exact symbols documented in
//! `docs/commands/doctor.md` (`✅` / `⚠️` / `❌`) without driving the
//! whole binary, which is essential because the binary cannot construct
//! a real Tracker against a backend in CI.

use std::fmt;
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::process::Command;

use crate::application::init::{CONFIG_FILE, CUPOLA_DIR, DATABASE_FILE};
use crate::application::port::agent_runner::AgentRunner;
use crate::application::port::tracker::Tracker;
use crate::domain::tracker::READY_LABEL;

/// Subdirectory under `.cupola/` that `cupola init --upgrade` is meant
/// to populate with bundled assets, mirrored from the spec. The
/// individual files inside are not checked yet — only the directory's
/// existence — because asset materialisation lands in a separate slice.
const SETTINGS_SUBDIR: &str = "settings";
/// File `cupola init --upgrade` writes to record which bundled-asset
/// version was materialised. A literal mismatch (per
/// `docs/commands/doctor.md`'s caveat: not semver) drives the
/// `assets version` Warn row.
const SETTINGS_VERSION_FILE: &str = ".version";
/// Conventional path the agent skill bundle is materialised at. Doctor
/// only checks for the directory's presence here; per-skill validation
/// is owned by the asset installer in a later slice.
const SKILLS_SUBDIR: &str = ".claude/commands/cupola";

/// Weight labels checked for in operational readiness. `weight:medium`
/// is intentionally optional per `docs/commands/doctor.md` (equivalent
/// to "no label"), so it does not appear here.
const REQUIRED_WEIGHT_LABELS: &[&str] = &["weight:light", "weight:heavy"];

/// Status of one diagnostic row.
///
/// The three variants map 1:1 to the symbols documented in
/// `docs/commands/doctor.md`: `Ok` → `✅`, `Warn` → `⚠️`, `Fail` → `❌`.
/// The CLI handler relies only on `has_start_failure()` for the exit
/// code, so the variants do not carry payloads — every contextual
/// detail (identity, version, fix command) lives in the row's
/// `detail` / `fix` fields instead.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckStatus {
    Ok,
    Warn,
    Fail,
}

impl CheckStatus {
    fn symbol(self) -> &'static str {
        match self {
            Self::Ok => "✅",
            Self::Warn => "⚠️",
            Self::Fail => "❌",
        }
    }
}

/// One row in the rendered doctor report. The `name` and `detail`
/// fields together form the columns documented in the
/// `docs/commands/doctor.md` "Output format" block; `fix` populates the
/// secondary `fix:` line that follows a Warn or Fail row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoctorRow {
    pub name: String,
    pub status: CheckStatus,
    pub detail: Option<String>,
    pub fix: Option<String>,
}

impl DoctorRow {
    fn ok(name: &str, detail: impl Into<Option<String>>) -> Self {
        Self {
            name: name.to_string(),
            status: CheckStatus::Ok,
            detail: detail.into(),
            fix: None,
        }
    }

    fn warn(name: &str, detail: String, fix: Option<String>) -> Self {
        Self {
            name: name.to_string(),
            status: CheckStatus::Warn,
            detail: Some(detail),
            fix,
        }
    }

    fn fail(name: &str, detail: String, fix: Option<String>) -> Self {
        Self {
            name: name.to_string(),
            status: CheckStatus::Fail,
            detail: Some(detail),
            fix,
        }
    }
}

/// Aggregated diagnostic produced by [`run`]. The two sections are
/// kept separate so the CLI's exit-code rule — "any Fail in Start
/// Readiness" — falls out of [`DoctorReport::has_start_failure`]
/// without inspecting the operational rows. Render order is the same
/// as the documented output (Start Readiness, Operational Readiness).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoctorReport {
    pub start: Vec<DoctorRow>,
    pub operational: Vec<DoctorRow>,
}

impl DoctorReport {
    /// Whether at least one Start-Readiness row is `Fail`. The CLI maps
    /// this onto the exit-code policy from `docs/commands/doctor.md`
    /// (Fail → exit 1; Warn-only or all-Ok → exit 0).
    pub fn has_start_failure(&self) -> bool {
        self.start
            .iter()
            .any(|row| matches!(row.status, CheckStatus::Fail))
    }

    /// Render the report to `out` in the layout documented in
    /// `docs/commands/doctor.md`.
    ///
    /// The format is intentionally line-oriented — no boxes, no colour
    /// codes — so it is easy to copy out of a terminal and grep over.
    /// Section headers come first, with a blank line between them, and
    /// each row indents two spaces.
    pub fn render<W: Write + ?Sized>(&self, out: &mut W) -> io::Result<()> {
        writeln!(out, "Start Readiness")?;
        for row in &self.start {
            write_row(out, row)?;
        }
        writeln!(out)?;
        writeln!(out, "Operational Readiness")?;
        for row in &self.operational {
            write_row(out, row)?;
        }
        Ok(())
    }
}

fn write_row<W: Write + ?Sized>(out: &mut W, row: &DoctorRow) -> io::Result<()> {
    let detail = row.detail.as_deref().unwrap_or("");
    if detail.is_empty() {
        writeln!(out, "  {} {}", row.status.symbol(), row.name)?;
    } else {
        writeln!(out, "  {} {}  {}", row.status.symbol(), row.name, detail)?;
    }
    if let Some(fix) = &row.fix {
        writeln!(out, "     fix: {fix}")?;
    }
    Ok(())
}

/// Context for `Display`-style formatting of repo-relative paths in
/// row details. Centralising the strip-prefix dance keeps every row
/// emitting `.cupola/...` rather than absolute temp paths in the
/// rendered output (and in test assertions).
fn rel(repo_root: &Path, path: &Path) -> String {
    path.strip_prefix(repo_root)
        .unwrap_or(path)
        .display()
        .to_string()
}

// ---- check_config -------------------------------------------------------

/// Filesystem-only check: `.cupola/cupola.toml` exists and parses
/// (`Config::validate()` runs as part of `Config::load`).
fn check_config(repo_root: &Path) -> DoctorRow {
    use crate::application::config::{Config, ConfigError};

    let path = repo_root.join(CUPOLA_DIR).join(CONFIG_FILE);
    match Config::load(&path) {
        Ok(_) => DoctorRow::ok("config", Some(format!("{} loaded", rel(repo_root, &path)))),
        Err(ConfigError::NotFound { .. }) => DoctorRow::fail(
            "config",
            format!("{} not found", rel(repo_root, &path)),
            Some("cupola init".into()),
        ),
        Err(err) => DoctorRow::fail("config", format!("{err}"), Some("cupola init".into())),
    }
}

// ---- check_git ----------------------------------------------------------

/// Filesystem-spawn-only check: `git --version` succeeds.
fn check_git() -> DoctorRow {
    match Command::new("git").arg("--version").output() {
        Ok(out) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            DoctorRow::ok("git", Some(stdout))
        }
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            DoctorRow::fail(
                "git",
                if stderr.is_empty() {
                    "git --version exited non-zero".to_string()
                } else {
                    stderr
                },
                Some("install git: https://git-scm.com/".into()),
            )
        }
        Err(err) => DoctorRow::fail(
            "git",
            format!("git not runnable: {err}"),
            Some("install git: https://git-scm.com/".into()),
        ),
    }
}

// ---- check_tracker_token -----------------------------------------------

async fn check_tracker_token<T>(tracker: Option<&T>) -> DoctorRow
where
    T: Tracker + ?Sized,
{
    let Some(tracker) = tracker else {
        return DoctorRow::fail(
            "tracker token",
            "tracker not configured (config not loaded)".into(),
            Some("cupola init".into()),
        );
    };
    match tracker.probe().await {
        Ok(probe) => {
            let detail = match probe.identity {
                Some(id) => format!("authenticated as {id}"),
                None => "authenticated".into(),
            };
            DoctorRow::ok("tracker token", Some(detail))
        }
        Err(err) => DoctorRow::fail(
            "tracker token",
            format!("not authenticated: {err}"),
            Some("gh auth login --scopes repo".into()),
        ),
    }
}

// ---- check_agent_runners ------------------------------------------------

async fn check_agent_runners(runners: &[Box<dyn AgentRunner>]) -> DoctorRow {
    if runners.is_empty() {
        return DoctorRow::fail(
            "agent runners",
            "no runners configured".into(),
            Some("add at least one [[agent.runners]] entry to .cupola/cupola.toml".into()),
        );
    }
    let mut healthy_ids: Vec<String> = Vec::new();
    let mut failed_lines: Vec<String> = Vec::new();
    for runner in runners {
        match runner.probe().await {
            Ok(report) if report.ok => healthy_ids.push(report.runner_id),
            Ok(report) => {
                let id = report.runner_id;
                let msg = report.message.unwrap_or_else(|| "unhealthy".into());
                failed_lines.push(format!("{id}: {msg}"));
            }
            Err(err) => {
                failed_lines.push(format!("{}: {err}", runner.id()));
            }
        }
    }
    let total = runners.len();
    let healthy = healthy_ids.len();
    let summary = format!("{healthy}/{total} healthy");
    let healthy_list = if healthy_ids.is_empty() {
        String::new()
    } else {
        format!(" ({})", healthy_ids.join(", "))
    };
    let failed_summary = if failed_lines.is_empty() {
        String::new()
    } else {
        format!("; failed: {}", failed_lines.join(", "))
    };
    let detail = format!("{summary}{healthy_list}{failed_summary}");

    if healthy == 0 {
        // R-AR.17: only "all runners failed" is fatal.
        DoctorRow::fail(
            "agent runners",
            detail,
            Some("verify the runner CLIs are installed and on PATH".into()),
        )
    } else {
        DoctorRow::ok("agent runners", Some(detail))
    }
}

// ---- check_database -----------------------------------------------------

fn check_database(repo_root: &Path) -> DoctorRow {
    let db_path = repo_root.join(CUPOLA_DIR).join(DATABASE_FILE);
    if db_path.exists() {
        DoctorRow::ok(
            "database",
            Some(format!("{} exists", rel(repo_root, &db_path))),
        )
    } else {
        DoctorRow::fail(
            "database",
            format!("{} not found", rel(repo_root, &db_path)),
            Some("cupola init".into()),
        )
    }
}

// ---- check_assets_version -----------------------------------------------

fn check_assets_version(repo_root: &Path, bundled: &str) -> DoctorRow {
    let path = repo_root
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(SETTINGS_VERSION_FILE);
    match fs::read_to_string(&path) {
        Ok(content) => {
            let installed = content.trim();
            if installed == bundled {
                DoctorRow::ok("assets version", Some(installed.to_string()))
            } else {
                DoctorRow::warn(
                    "assets version",
                    format!("{installed} → {bundled} available"),
                    Some("cupola init --upgrade".into()),
                )
            }
        }
        Err(_) => DoctorRow::warn(
            "assets version",
            format!("{} not found", rel(repo_root, &path)),
            Some("cupola init --upgrade".into()),
        ),
    }
}

// ---- check_assets -------------------------------------------------------

fn check_assets(repo_root: &Path) -> DoctorRow {
    let skills_dir = repo_root.join(SKILLS_SUBDIR);
    let settings_dir = repo_root.join(CUPOLA_DIR).join(SETTINGS_SUBDIR);
    let mut missing: Vec<String> = Vec::new();
    if !skills_dir.is_dir() {
        missing.push(rel(repo_root, &skills_dir));
    }
    if !settings_dir.is_dir() {
        missing.push(rel(repo_root, &settings_dir));
    }
    if missing.is_empty() {
        DoctorRow::ok("assets", Some("commands and settings found".into()))
    } else {
        DoctorRow::warn(
            "assets",
            format!("missing: {}", missing.join(", ")),
            Some("cupola init --upgrade".into()),
        )
    }
}

// ---- check_labels -------------------------------------------------------

async fn check_labels<T>(tracker: Option<&T>) -> (DoctorRow, DoctorRow)
where
    T: Tracker + ?Sized,
{
    let Some(tracker) = tracker else {
        let warn = |name: &str, fix: &str| {
            DoctorRow::warn(
                name,
                "tracker not configured (config not loaded)".into(),
                Some(fix.into()),
            )
        };
        return (
            warn("agent:ready label", "cupola init"),
            warn("weight labels", "cupola init"),
        );
    };
    let labels = match tracker.list_labels().await {
        Ok(v) => v,
        Err(err) => {
            let msg = format!("failed to list labels: {err}");
            return (
                DoctorRow::warn(
                    "agent:ready label",
                    msg.clone(),
                    Some("gh auth login".into()),
                ),
                DoctorRow::warn("weight labels", msg, Some("gh auth login".into())),
            );
        }
    };
    let has = |name: &str| labels.iter().any(|s| s == name);

    let agent_ready = if has(READY_LABEL) {
        DoctorRow::ok("agent:ready label", Some("found".into()))
    } else {
        DoctorRow::warn(
            "agent:ready label",
            format!("missing {READY_LABEL}"),
            Some(format!("gh label create {READY_LABEL}")),
        )
    };

    let missing_weights: Vec<&&str> = REQUIRED_WEIGHT_LABELS
        .iter()
        .filter(|name| !has(name))
        .collect();
    let weight = if missing_weights.is_empty() {
        DoctorRow::ok("weight labels", Some("light, heavy found".into()))
    } else {
        let names: Vec<&str> = missing_weights.iter().map(|s| **s).collect();
        let fix_cmds: Vec<String> = names
            .iter()
            .map(|n| format!("gh label create {n}"))
            .collect();
        DoctorRow::warn(
            "weight labels",
            format!("missing {}", names.join(", ")),
            Some(fix_cmds.join(" && ")),
        )
    };
    (agent_ready, weight)
}

// ---- run ----------------------------------------------------------------

/// Build a [`DoctorReport`] for `repo_root`.
///
/// `tracker` is `None` when the inbound CLI handler could not construct
/// one (e.g. config load failed). The `tracker token` and label rows
/// then report "tracker not configured" without needing a port — every
/// other row stays observable so users can still see which earlier
/// preconditions failed.
///
/// `bundled_assets_version` is the literal-string version bundled with
/// the running `cupola` binary. It is injected rather than read from a
/// constant inside this module so tests can pin both halves of the
/// `assets version` comparison.
pub async fn run<T>(
    repo_root: &Path,
    tracker: Option<&T>,
    runners: &[Box<dyn AgentRunner>],
    bundled_assets_version: &str,
) -> DoctorReport
where
    T: Tracker + ?Sized,
{
    let config_row = check_config(repo_root);
    let git_row = check_git();
    let tracker_row = check_tracker_token(tracker).await;
    let runners_row = check_agent_runners(runners).await;
    let database_row = check_database(repo_root);

    let assets_version_row = check_assets_version(repo_root, bundled_assets_version);
    let assets_row = check_assets(repo_root);
    let (agent_ready_row, weight_row) = check_labels(tracker).await;

    DoctorReport {
        start: vec![config_row, git_row, tracker_row, runners_row, database_row],
        operational: vec![assets_version_row, assets_row, agent_ready_row, weight_row],
    }
}

impl fmt::Display for CheckStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.symbol())
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn has_start_failure_returns_true_when_any_start_row_fails() {
        let report = DoctorReport {
            start: vec![
                DoctorRow::ok("config", Some("ok".into())),
                DoctorRow::fail("database", "missing".into(), None),
            ],
            operational: vec![],
        };
        assert!(report.has_start_failure());
    }

    #[test]
    fn has_start_failure_ignores_operational_warn() {
        let report = DoctorReport {
            start: vec![DoctorRow::ok("config", Some("ok".into()))],
            operational: vec![DoctorRow::warn("agent:ready label", "missing".into(), None)],
        };
        assert!(!report.has_start_failure());
    }

    #[test]
    fn render_uses_documented_symbols_and_two_space_indent() {
        let report = DoctorReport {
            start: vec![DoctorRow::ok(
                "config",
                Some(".cupola/cupola.toml loaded".into()),
            )],
            operational: vec![DoctorRow::warn(
                "agent:ready label",
                "missing".into(),
                Some("gh label create agent:ready".into()),
            )],
        };
        let mut buf: Vec<u8> = Vec::new();
        report.render(&mut buf).unwrap();
        let out = String::from_utf8(buf).unwrap();
        assert!(out.contains("Start Readiness"));
        assert!(out.contains("Operational Readiness"));
        assert!(out.contains("  ✅ config  .cupola/cupola.toml loaded"));
        assert!(out.contains("  ⚠️ agent:ready label  missing"));
        assert!(out.contains("     fix: gh label create agent:ready"));
    }

    #[test]
    fn check_database_reports_ok_when_db_exists() {
        let tmp = tempfile::TempDir::new().unwrap();
        let cupola = tmp.path().join(".cupola");
        fs::create_dir_all(&cupola).unwrap();
        fs::write(cupola.join("cupola.db"), b"").unwrap();
        let row = check_database(tmp.path());
        assert!(matches!(row.status, CheckStatus::Ok));
    }

    #[test]
    fn check_database_reports_fail_when_db_missing() {
        let tmp = tempfile::TempDir::new().unwrap();
        let row = check_database(tmp.path());
        assert!(matches!(row.status, CheckStatus::Fail));
        assert_eq!(row.fix.as_deref(), Some("cupola init"));
    }

    #[test]
    fn check_assets_version_warns_on_mismatch() {
        let tmp = tempfile::TempDir::new().unwrap();
        let settings = tmp.path().join(".cupola").join("settings");
        fs::create_dir_all(&settings).unwrap();
        fs::write(settings.join(".version"), "v1.0.0").unwrap();
        let row = check_assets_version(tmp.path(), "v1.2.0");
        assert!(matches!(row.status, CheckStatus::Warn));
        assert_eq!(row.fix.as_deref(), Some("cupola init --upgrade"));
        assert!(row.detail.unwrap().contains("v1.0.0 → v1.2.0 available"));
    }

    #[test]
    fn check_assets_version_ok_on_match() {
        let tmp = tempfile::TempDir::new().unwrap();
        let settings = tmp.path().join(".cupola").join("settings");
        fs::create_dir_all(&settings).unwrap();
        fs::write(settings.join(".version"), "v1.2.0\n").unwrap();
        let row = check_assets_version(tmp.path(), "v1.2.0");
        assert!(matches!(row.status, CheckStatus::Ok));
    }

    #[test]
    fn check_assets_warns_when_skills_or_settings_missing() {
        let tmp = tempfile::TempDir::new().unwrap();
        // settings exists but skills missing
        fs::create_dir_all(tmp.path().join(".cupola").join("settings")).unwrap();
        let row = check_assets(tmp.path());
        assert!(matches!(row.status, CheckStatus::Warn));
        assert!(row.detail.unwrap().contains(".claude/commands/cupola"));
    }

    #[test]
    fn check_assets_ok_when_both_dirs_present() {
        let tmp = tempfile::TempDir::new().unwrap();
        fs::create_dir_all(tmp.path().join(".cupola").join("settings")).unwrap();
        fs::create_dir_all(tmp.path().join(".claude").join("commands").join("cupola")).unwrap();
        let row = check_assets(tmp.path());
        assert!(matches!(row.status, CheckStatus::Ok));
    }
}
