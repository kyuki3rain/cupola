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
use std::io::{self, ErrorKind, Write};
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use crate::application::init::assets::{
    SETTINGS_SUBDIR, SKILLS_RELATIVE_DIR as SKILLS_SUBDIR, VERSION_FILE as SETTINGS_VERSION_FILE,
};
use crate::application::init::{CONFIG_FILE, CUPOLA_DIR, DATABASE_FILE};
use crate::application::port::agent_runner::AgentRunner;
use crate::application::port::tracker::{
    Tracker, TrackerCapability, TrackerCapabilityNotImplemented,
};
use crate::domain::tracker::READY_LABEL;

/// Weight labels checked for in operational readiness. `weight:medium`
/// is intentionally optional per `docs/commands/doctor.md` (equivalent
/// to "no label"), so it does not appear here.
const REQUIRED_WEIGHT_LABELS: &[&str] = &["weight:light", "weight:heavy"];

/// Reason `cupola doctor` could not be handed a working tracker
/// adapter. Threaded from the inbound CLI handler so the tracker rows
/// can render an accurate detail instead of always blaming missing
/// config — per `docs/commands/doctor.md`, both states surface as
/// non-Ok rows but they have different fixes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrackerUnavailable {
    /// `.cupola/cupola.toml` could not be loaded; the `config` row in
    /// the start-readiness section already surfaces *why*, so the
    /// tracker rows just point the operator back at it.
    ConfigNotLoaded,
    /// Config loaded fine but `tracker.kind` is not a backend this
    /// build of cupola knows how to construct an adapter for. Fix is
    /// "set tracker.kind to a supported backend" rather than
    /// "cupola init".
    UnsupportedKind { kind: String },
}

impl TrackerUnavailable {
    fn detail(&self) -> String {
        match self {
            Self::ConfigNotLoaded => "tracker not configured (config not loaded)".into(),
            Self::UnsupportedKind { kind } => {
                format!("unsupported tracker.kind: {kind:?}")
            }
        }
    }

    fn token_fix(&self) -> &'static str {
        match self {
            Self::ConfigNotLoaded => "cupola init",
            Self::UnsupportedKind { .. } => {
                "set tracker.kind to a supported backend in .cupola/cupola.toml"
            }
        }
    }

    fn label_fix(&self) -> &'static str {
        // Same hints as token_fix — the operator's next step is identical.
        self.token_fix()
    }
}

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
///
/// Issue #236: per `docs/commands/doctor.md`'s "Content-aware fix
/// hints" table, the row's fix hint differs by the underlying
/// `ConfigError` variant so an operator who already ran the bootstrap
/// is not told to re-run it pointlessly:
///
/// - `NotFound` → `cupola init` (Phase 1 bootstrap has not run).
/// - `Invalid` (validation, e.g. blank `tracker.owner`) → `cupola init`
///   with the missing-field name surfaced in the detail so the
///   operator knows what to fill. Re-running `init` re-prompts
///   Phase 2 against the still-blank field.
/// - `Parse` (TOML syntax) → `edit .cupola/cupola.toml: fix the TOML
///   syntax error at line N` — Cupola refuses to silently rewrite
///   hand-edited TOML, so re-running `init` would not help here.
/// - `Io` (permissions, unreadable) → unchanged `cupola init` hint;
///   the operator's next step is usually re-creating the file from
///   the template.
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
        Err(ConfigError::Invalid { message }) => DoctorRow::fail(
            "config",
            // The message Config::validate emits is already
            // "{field} must be a non-empty string" / similar, so the
            // operator sees exactly which field needs filling. We
            // strip the trailing " must be a non-empty string"
            // postfix when it's there to render the doc-promised
            // "required field missing: tracker.owner" shape, falling
            // back to the raw message for non-blank-field cases.
            format_invalid_detail(&message),
            Some("cupola init".into()),
        ),
        Err(ConfigError::Parse { path: _, source }) => {
            // `toml::de::Error::span` returns a byte range — translate
            // to a 1-based line number against the on-disk file so the
            // doc-promised "at line N" hint actually points at a
            // line, not a byte offset. A best-effort read failure
            // (the file did exist for the Parse arm to fire, but
            // could vanish between calls) falls back to "unknown line".
            let line = parse_error_line(&path, &source);
            let detail = match line {
                Some(n) => format!("parse error at line {n}: {source}"),
                None => format!("parse error: {source}"),
            };
            let fix = match line {
                Some(n) => {
                    format!("edit .cupola/cupola.toml: fix the TOML syntax error at line {n}")
                }
                None => "edit .cupola/cupola.toml: fix the TOML syntax error".into(),
            };
            DoctorRow::fail("config", detail, Some(fix))
        }
        Err(err) => DoctorRow::fail("config", format!("{err}"), Some("cupola init".into())),
    }
}

/// Reshape `Config::validate`'s "{field} must be a non-empty string"
/// message into the doc-promised "required field missing: {field}"
/// detail. Other validation messages (e.g. "polling_interval_secs
/// must be greater than 0") are passed through verbatim because they
/// already read well as a `config` row detail.
fn format_invalid_detail(message: &str) -> String {
    if let Some(field) = message.strip_suffix(" must be a non-empty string") {
        format!("required field missing: {field}")
    } else {
        message.to_string()
    }
}

/// Translate a `toml::de::Error`'s byte span into a 1-based line
/// number against `path`. Best-effort: a re-read failure (the file
/// existed for `Config::load` to reach the Parse arm but might be
/// racing a writer) collapses to `None`, and the caller falls back
/// to a "no line" rendering.
///
/// Counts newlines on the raw byte buffer rather than slicing
/// `&str[..span.start]` because `span.start` is a byte offset that
/// may not land on a UTF-8 char boundary when the config contains
/// non-ASCII (string slicing would panic). Bails out with `None`
/// if the span is past the end of the freshly-read file — that's
/// the TOCTOU window where a writer truncated between the parse
/// error and our re-read; rendering "no line" is better than
/// panicking on an out-of-bounds index.
fn parse_error_line(path: &Path, err: &toml::de::Error) -> Option<usize> {
    let span = err.span()?;
    let raw = std::fs::read(path).ok()?;
    if span.start > raw.len() {
        return None;
    }
    // Count newlines on bytes — newline (0x0A) is a single byte in
    // every UTF-8 encoding, so byte counting is correct here.
    // +1 because line numbers are 1-based.
    Some(raw[..span.start].iter().filter(|b| **b == b'\n').count() + 1)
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

async fn check_tracker_token<T>(
    tracker: Option<&T>,
    unavailable: Option<&TrackerUnavailable>,
) -> DoctorRow
where
    T: Tracker + ?Sized,
{
    let Some(tracker) = tracker else {
        let reason = unavailable
            .map(TrackerUnavailable::detail)
            .unwrap_or_else(|| "tracker not configured".into());
        let fix = unavailable
            .map(TrackerUnavailable::token_fix)
            .unwrap_or("cupola init");
        return DoctorRow::fail("tracker token", reason, Some(fix.into()));
    };
    match tracker.probe().await {
        Ok(probe) => {
            let detail = match probe.identity {
                Some(id) => format!("authenticated as {id}"),
                None => "authenticated".into(),
            };
            DoctorRow::ok("tracker token", Some(detail))
        }
        Err(err) => {
            // Distinguish "this adapter doesn't implement the probe yet"
            // from real authentication failures: the former points at
            // upgrading cupola, the latter at re-authenticating. Without
            // the split, an unimplemented method on a non-GitHub backend
            // would always read like a stale token to the operator.
            if let Some(sentinel) = err.downcast_ref::<TrackerCapabilityNotImplemented>() {
                DoctorRow::fail(
                    "tracker token",
                    format!("{err}"),
                    Some(tracker_capability_fix_hint(sentinel.capability).into()),
                )
            } else {
                DoctorRow::fail(
                    "tracker token",
                    format!("not authenticated: {err}"),
                    Some("gh auth login --scopes repo".into()),
                )
            }
        }
    }
}

/// Map the doctor-only [`TrackerCapability`] onto the canonical fix
/// hint surfaced on a "not implemented" doctor row. Centralised so
/// the `tracker token` (probe) and `agent:ready label` / `weight
/// labels` (list_labels) sites agree on the wording — a future
/// capability addition only needs one new match arm to get coverage
/// in every doctor row that downcasts on the sentinel.
fn tracker_capability_fix_hint(capability: TrackerCapability) -> &'static str {
    match capability {
        TrackerCapability::Probe => {
            "upgrade cupola: this tracker adapter does not yet support probe"
        }
        TrackerCapability::ListLabels => {
            "upgrade cupola: this tracker adapter does not yet support listing labels"
        }
        TrackerCapability::EnsureLabel => {
            // Doctor itself does not call `ensure_label` — that's
            // `cupola init` Phase 3. The arm exists so the match
            // stays exhaustive after issue #238; a future doctor
            // row that needs to surface this capability gets a
            // default hint to override.
            "upgrade cupola: this tracker adapter does not yet support ensuring labels"
        }
    }
}

// ---- check_agent_runners ------------------------------------------------

async fn check_agent_runners(
    runners: &[Arc<dyn AgentRunner>],
    configured_count: usize,
) -> DoctorRow {
    if runners.is_empty() {
        // Two distinct failure modes share the empty-probe-list shape:
        //   1. the user has no `[[agent.runners]]` entries in cupola.toml
        //   2. the user has entries but this build hasn't wired runner
        //      adapters yet (T7.9.c shipped doctor before the spawn-pool
        //      slice that constructs runners from config)
        // Telling them apart is what keeps the fix actionable instead of
        // pointing at config that's already correct.
        let (detail, fix) = if configured_count == 0 {
            (
                "no runners configured".to_string(),
                "add at least one [[agent.runners]] entry to .cupola/cupola.toml".to_string(),
            )
        } else {
            (
                format!(
                    "{configured_count} configured but agent-runner adapters are not wired in this build"
                ),
                "upgrade cupola: agent-runner adapters land with the spawn-pool slice".into(),
            )
        };
        return DoctorRow::fail("agent runners", detail, Some(fix));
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
        // Splitting NotFound from other IO errors keeps the warning
        // honest: a permission or invalid-UTF-8 problem deserves a
        // different operator hint than "the file isn't there yet".
        // Folding them all into "not found" used to send users down the
        // upgrade path even when the underlying issue was a `chmod 000`.
        Err(err) if err.kind() == ErrorKind::NotFound => DoctorRow::warn(
            "assets version",
            format!("{} not found", rel(repo_root, &path)),
            Some("cupola init --upgrade".into()),
        ),
        Err(err) => DoctorRow::warn(
            "assets version",
            format!("failed to read {}: {err}", rel(repo_root, &path)),
            Some("check filesystem permissions on .cupola/settings/.version".into()),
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
        // Per `docs/commands/doctor.md`'s Operational Readiness
        // table, the `assets` row is the *missing-directory*
        // surface (first-run `init` never completed). The
        // separate `assets version` row above owns the *drift*
        // surface and is the one that hints `--upgrade`. Pointing
        // operators at `--upgrade` here used to send them down
        // the wrong path: `--upgrade` does nothing useful when
        // the skill / settings directories don't exist yet, so
        // the canonical first-run command is the right next step.
        DoctorRow::warn(
            "assets",
            format!("missing: {}", missing.join(", ")),
            Some("cupola init".into()),
        )
    }
}

// ---- check_labels -------------------------------------------------------

async fn check_labels<T>(
    tracker: Option<&T>,
    unavailable: Option<&TrackerUnavailable>,
) -> (DoctorRow, DoctorRow)
where
    T: Tracker + ?Sized,
{
    let Some(tracker) = tracker else {
        let detail = unavailable
            .map(TrackerUnavailable::detail)
            .unwrap_or_else(|| "tracker not configured".into());
        let fix = unavailable
            .map(TrackerUnavailable::label_fix)
            .unwrap_or("cupola init");
        let warn_row = |name: &str| DoctorRow::warn(name, detail.clone(), Some(fix.into()));
        return (warn_row("agent:ready label"), warn_row("weight labels"));
    };
    let labels = match tracker.list_labels().await {
        Ok(v) => v,
        Err(err) => {
            // Mirror `check_tracker_token`: split the "this adapter
            // doesn't implement label listing yet" case from a real
            // backend / auth failure so the fix hint is actionable.
            let (msg, fix) =
                if let Some(sentinel) = err.downcast_ref::<TrackerCapabilityNotImplemented>() {
                    (
                        format!("{err}"),
                        tracker_capability_fix_hint(sentinel.capability).to_string(),
                    )
                } else {
                    (
                        format!("failed to list labels: {err}"),
                        "gh auth login".to_string(),
                    )
                };
            return (
                DoctorRow::warn("agent:ready label", msg.clone(), Some(fix.clone())),
                DoctorRow::warn("weight labels", msg, Some(fix)),
            );
        }
    };
    let has = |name: &str| labels.iter().any(|s| s == name);

    // Issue #236: the missing-label fix hints used to advertise
    // `gh label create <name>`, but the redesigned `cupola init`
    // (Phase 3 — see `docs/commands/init.md`) creates these labels
    // itself, idempotently. Flip the hints to `cupola init` so the
    // operator's next step is the canonical one and Cupola owns the
    // create path going forward.
    let agent_ready = if has(READY_LABEL) {
        DoctorRow::ok("agent:ready label", Some("found".into()))
    } else {
        DoctorRow::warn(
            "agent:ready label",
            format!("missing {READY_LABEL}"),
            Some("cupola init".into()),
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
        DoctorRow::warn(
            "weight labels",
            format!("missing {}", names.join(", ")),
            Some("cupola init".into()),
        )
    };
    (agent_ready, weight)
}

// ---- run ----------------------------------------------------------------

/// Build a [`DoctorReport`] for `repo_root`.
///
/// `tracker` is `None` when the inbound CLI handler could not construct
/// one (e.g. config load failed, or `tracker.kind` is unsupported by
/// this build). `tracker_unavailable` carries the *reason* so the
/// tracker rows can render an accurate detail and a fix hint that
/// points at the actual problem instead of always blaming missing
/// config.
///
/// `configured_runner_count` is the number of `[[agent.runners]]`
/// entries in the loaded config (or `0` when the config did not load).
/// It is threaded through so the `agent runners` row can split "user
/// has not configured any runners" from "user has runners configured
/// but the spawn-pool slice has not yet wired adapters" — both empty
/// the probe list, but the operator's next step differs.
///
/// `bundled_assets_version` is the literal-string version bundled with
/// the running `cupola` binary. It is injected rather than read from a
/// constant inside this module so tests can pin both halves of the
/// `assets version` comparison.
pub async fn run<T>(
    repo_root: &Path,
    tracker: Option<&T>,
    tracker_unavailable: Option<&TrackerUnavailable>,
    runners: &[Arc<dyn AgentRunner>],
    configured_runner_count: usize,
    bundled_assets_version: &str,
) -> DoctorReport
where
    T: Tracker + ?Sized,
{
    let config_row = check_config(repo_root);
    let git_row = check_git();
    let tracker_row = check_tracker_token(tracker, tracker_unavailable).await;
    let runners_row = check_agent_runners(runners, configured_runner_count).await;
    let database_row = check_database(repo_root);

    let assets_version_row = check_assets_version(repo_root, bundled_assets_version);
    let assets_row = check_assets(repo_root);
    let (agent_ready_row, weight_row) = check_labels(tracker, tracker_unavailable).await;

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
                Some("cupola init".into()),
            )],
        };
        let mut buf: Vec<u8> = Vec::new();
        report.render(&mut buf).unwrap();
        let out = String::from_utf8(buf).unwrap();
        assert!(out.contains("Start Readiness"));
        assert!(out.contains("Operational Readiness"));
        assert!(out.contains("  ✅ config  .cupola/cupola.toml loaded"));
        assert!(out.contains("  ⚠️ agent:ready label  missing"));
        // Issue #236: the missing-label hint now points at the
        // canonical idempotent creator (`cupola init` Phase 3), not
        // the operator-side workaround `gh label create`.
        assert!(out.contains("     fix: cupola init"));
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
        // Per docs/commands/doctor.md, the `assets` row covers the
        // missing-directory case and must hint `cupola init` (NOT
        // `cupola init --upgrade`, which is the separate
        // `assets version` row's drift surface). Pinning the
        // wording guards against the regression we fixed in this
        // merge: `--upgrade` does nothing useful when the
        // directories don't exist yet.
        assert_eq!(row.fix.as_deref(), Some("cupola init"));
    }

    #[test]
    fn check_assets_ok_when_both_dirs_present() {
        let tmp = tempfile::TempDir::new().unwrap();
        fs::create_dir_all(tmp.path().join(".cupola").join("settings")).unwrap();
        fs::create_dir_all(tmp.path().join(".claude").join("commands").join("cupola")).unwrap();
        let row = check_assets(tmp.path());
        assert!(matches!(row.status, CheckStatus::Ok));
    }

    /// `check_agent_runners` must distinguish "no runners configured at
    /// all" from "runners configured but the spawn-pool slice has not
    /// wired adapters yet" so the operator's fix hint is actionable.
    #[tokio::test]
    async fn check_agent_runners_zero_configured_says_no_runners_configured() {
        let runners: Vec<Arc<dyn AgentRunner>> = Vec::new();
        let row = check_agent_runners(&runners, 0).await;
        assert!(matches!(row.status, CheckStatus::Fail));
        assert!(row.detail.unwrap().contains("no runners configured"));
        assert!(row.fix.unwrap().contains("[[agent.runners]]"));
    }

    #[tokio::test]
    async fn check_agent_runners_configured_but_no_probes_points_at_upgrade() {
        let runners: Vec<Arc<dyn AgentRunner>> = Vec::new();
        let row = check_agent_runners(&runners, 2).await;
        assert!(matches!(row.status, CheckStatus::Fail));
        assert!(row.detail.unwrap().contains("2 configured"));
        assert!(row.fix.unwrap().contains("upgrade cupola"));
    }

    /// Permission errors on `.cupola/settings/.version` must surface a
    /// distinct hint from the "file simply not present yet" branch.
    #[cfg(unix)]
    #[test]
    fn check_assets_version_warns_with_io_detail_on_permission_error() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::TempDir::new().unwrap();
        let settings = tmp.path().join(".cupola").join("settings");
        fs::create_dir_all(&settings).unwrap();
        let path = settings.join(".version");
        fs::write(&path, "v1.0.0").unwrap();
        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o000);
        fs::set_permissions(&path, perms).unwrap();

        let row = check_assets_version(tmp.path(), "v1.2.0");
        // Restore so TempDir cleanup can run regardless of test outcome.
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o644));

        assert!(matches!(row.status, CheckStatus::Warn));
        let detail = row.detail.unwrap();
        // Anything but the "not found" branch — that wording is reserved
        // for `ErrorKind::NotFound`.
        assert!(!detail.contains("not found"), "detail was: {detail}");
        assert!(
            row.fix.unwrap().contains("filesystem permissions"),
            "fix should point at filesystem permissions"
        );
    }

    #[tokio::test]
    async fn check_tracker_token_distinguishes_not_implemented_from_auth_failure() {
        struct UnimplementedTracker;
        #[async_trait::async_trait]
        impl Tracker for UnimplementedTracker {
            async fn list_open_issues(
                &self,
            ) -> anyhow::Result<Vec<crate::domain::tracker::OpenIssueRecord>> {
                unreachable!()
            }
            async fn check_label_actor(
                &self,
                _ctx: crate::domain::tracker::LabelActorCtx,
            ) -> anyhow::Result<crate::domain::tracker::TrustOutcome> {
                unreachable!()
            }
            async fn create_or_find_pr(
                &self,
                _req: crate::domain::tracker::CreatePrRequest,
            ) -> anyhow::Result<u64> {
                unreachable!()
            }
            async fn remove_label(&self, _issue_number: u64, _label: &str) -> anyhow::Result<()> {
                unreachable!()
            }
            // `probe` and `list_labels` keep their default `Err(NotImplemented)`.
        }

        let row = check_tracker_token(Some(&UnimplementedTracker), None).await;
        assert!(matches!(row.status, CheckStatus::Fail));
        assert!(
            row.fix.unwrap().contains("upgrade cupola"),
            "fix should not say `gh auth login` when method is unimplemented"
        );
    }

    /// `tracker_unavailable=Some(UnsupportedKind { ... })` must surface
    /// the kind name and a fix that points the operator at editing the
    /// tracker.kind setting, not at running `cupola init` again.
    #[tokio::test]
    async fn check_tracker_token_unsupported_kind_surfaces_explicit_reason() {
        let unavailable = TrackerUnavailable::UnsupportedKind {
            kind: "gitlab".to_string(),
        };
        // No tracker; reason is what drives the row detail.
        let row = check_tracker_token::<dyn Tracker>(None, Some(&unavailable)).await;
        assert!(matches!(row.status, CheckStatus::Fail));
        let detail = row.detail.unwrap();
        assert!(
            detail.contains("gitlab"),
            "detail should mention the unsupported kind: {detail}",
        );
        assert!(
            row.fix.unwrap().contains("tracker.kind"),
            "fix should point at editing tracker.kind"
        );
    }

    // ---- Issue #236 regression guards: content-aware config hints ----

    /// `check_config` against a missing file must hint at `cupola init`
    /// — the bootstrap step has not run. Lock the wording to the
    /// table in `docs/commands/doctor.md`'s "Content-aware fix hints".
    #[test]
    fn check_config_not_found_hints_cupola_init() {
        let tmp = tempfile::TempDir::new().unwrap();
        // No `.cupola/cupola.toml` written → NotFound.
        let row = check_config(tmp.path());
        assert!(matches!(row.status, CheckStatus::Fail));
        assert_eq!(row.fix.as_deref(), Some("cupola init"));
        let detail = row.detail.unwrap();
        assert!(
            detail.contains("not found"),
            "detail should mention 'not found': {detail}",
        );
    }

    /// `check_config` against a config with a blank required field
    /// (e.g. `tracker.owner = ""`) must render
    /// `required field missing: tracker.owner` and still hint
    /// `cupola init` (Phase 2 re-prompts the blank field on re-run).
    /// Locks the doc-promised "Content-aware fix hints" Invalid row.
    #[test]
    fn check_config_validation_failure_names_missing_field() {
        let tmp = tempfile::TempDir::new().unwrap();
        let cupola = tmp.path().join(".cupola");
        fs::create_dir_all(&cupola).unwrap();
        // Minimal config that parses but fails validation: blank
        // tracker.owner. `Config::validate` reports the first blank
        // required field it encounters, so the order in the test
        // mirrors the source.
        fs::write(
            cupola.join("cupola.toml"),
            r#"
language = "en"
[tracker]
kind = "github"
owner = ""
repo = "cupola"
default_branch = "main"
"#,
        )
        .unwrap();
        let row = check_config(tmp.path());
        assert!(matches!(row.status, CheckStatus::Fail));
        let detail = row.detail.unwrap();
        assert_eq!(
            detail, "required field missing: tracker.owner",
            "detail must use the doc-promised wording, got: {detail}",
        );
        assert_eq!(row.fix.as_deref(), Some("cupola init"));
    }

    /// `check_config` against a TOML syntax error must render
    /// `parse error at line N` and hint at editing the file (NOT
    /// `cupola init`, because Cupola never silently rewrites
    /// hand-edited TOML). Locks the doc-promised "Content-aware fix
    /// hints" Parse row.
    #[test]
    fn check_config_parse_failure_points_at_line_and_hints_edit() {
        let tmp = tempfile::TempDir::new().unwrap();
        let cupola = tmp.path().join(".cupola");
        fs::create_dir_all(&cupola).unwrap();
        // Deliberately broken TOML: the `kind` value on line 3 is
        // missing its closing quote, so the parser fails inside
        // that string. Layout:
        //   line 1: language = "en"
        //   line 2: [tracker]
        //   line 3: kind = "github       ← broken (no closing ")
        //   line 4: owner = "x"
        //   line 5: repo = "y"
        //   line 6: default_branch = "main"
        // Pin the exact line number so a future toml-crate span /
        // wording change surfaces here as a regression rather than
        // silently sliding the reported line.
        fs::write(
            cupola.join("cupola.toml"),
            "language = \"en\"\n[tracker]\nkind = \"github\nowner = \"x\"\nrepo = \"y\"\ndefault_branch = \"main\"\n",
        )
        .unwrap();
        let row = check_config(tmp.path());
        assert!(matches!(row.status, CheckStatus::Fail));
        let detail = row.detail.unwrap();
        let fix = row.fix.unwrap();
        assert!(
            detail.starts_with("parse error"),
            "detail must start with 'parse error', got: {detail}",
        );
        assert!(
            detail.contains("line 3"),
            "detail must name line 3 (the broken `kind` value); got: {detail}",
        );
        assert!(
            fix.contains("line 3"),
            "fix must name line 3 so the operator knows where to edit; got: {fix}",
        );
        assert!(
            fix.starts_with("edit .cupola/cupola.toml"),
            "fix must hint at editing the file, not re-running init, got: {fix}",
        );
        assert!(
            !fix.contains("cupola init"),
            "fix must NOT advertise cupola init for hand-edit syntax errors, got: {fix}",
        );
    }
}
