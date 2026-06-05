//! Inbound CLI adapter — translates argv into application use-case calls.
//!
//! Keeping argv parsing and exit-code translation out of `application::*`
//! preserves the dependency rule that application code is unaware of how it
//! is invoked.

use std::env;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Parser, Subcommand};

use crate::adapter::outbound::child_process_registry::ChildProcessRegistry;
use crate::adapter::outbound::claude_code_runner::{
    ClaudeCodeRunner, DEFAULT_CLAUDE_EXECUTABLE, RunnerConfig as ClaudeCodeRunnerConfig,
};
use crate::adapter::outbound::git_worktree::GitCli;
use crate::adapter::outbound::github::GithubTracker;
use crate::adapter::outbound::process_alive::NixProcessAlive;
use crate::adapter::outbound::signal_sender::NixSignalSender;
use crate::application::config::{AgentPermissions, Config, RunnerConfig};
use crate::application::doctor;
use crate::application::init::{
    self, CONFIG_FILE, CUPOLA_DIR, InitError, InitOutcome, ItemStatus, assets,
};
use crate::application::logs::{self, DEFAULT_TAIL_LINES, FOLLOW_POLL_INTERVAL, LogsError};
use crate::application::port::agent_runner::AgentRunner;
use crate::application::port::tracker::Tracker;
use crate::application::reset::{
    self, BranchAction, HardResetOutcome, ResetError, ResetOutcome, WorktreeAction,
};
use crate::application::spawn_pool::ConfiguredRunner;
use crate::application::start::{self, StartError, StartOptions};
use crate::application::status::{
    self, ActiveIssueRow, FullStatusReport, ProcessState, RunnerSlots, StatusError, StatusReport,
};
use crate::application::stop::{self, DEFAULT_SIGTERM_TIMEOUT, StopError, StopOutcome};
use crate::bootstrap::logger;
use crate::domain::state::State;

/// Top-level Cupola CLI entry point.
#[derive(Parser, Debug)]
#[command(
    name = "cupola",
    version,
    about = "Issue-driven local agent control plane"
)]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Subcommand, Debug)]
enum Cmd {
    /// Bootstrap a repository for use with Cupola (R-CMD.1).
    Init {
        /// Overwrite Cupola-managed files (skill files under
        /// `.claude/commands/cupola/`, `.cupola/.gitignore`,
        /// `.cupola/settings/.version`) with the bundled latest when
        /// their on-disk contents differ. User-owned files
        /// (`.cupola/cupola.toml`, `.cupola/specs/*`) are always
        /// preserved.
        /// Without this flag, existing files are left alone and only
        /// missing files are created.
        #[arg(long)]
        upgrade: bool,
        /// Skip the Phase 2 interactive configuration prompts (and,
        /// when wired, Phase 3 label ensure). Useful for CI /
        /// scripted runs. With this flag set, blank required fields
        /// in `cupola.toml` are reported as a TODO list and the
        /// command exits 0 without modifying the file.
        #[arg(long)]
        non_interactive: bool,
    },
    /// Report daemon process state and per-issue workflow status (R-CMD.4).
    Status {
        /// Include issues in terminal states (`Completed`, `Closed`,
        /// `Paused`) in the listing per `docs/commands/status.md`.
        /// Without this flag, only active workflow states are shown.
        #[arg(long)]
        all: bool,
    },
    /// Reset one or more `Paused` or `Closed` issues back to `Idle`
    /// (R-CMD.7 / R-CMD.8). Without `--hard`, only the state-reset
    /// transaction runs per issue. With `--hard`, Cupola first runs the
    /// cleanup primitive documented in `docs/commands/reset.md` ("What
    /// `--hard` does (per issue)") — closing every recorded Design /
    /// Impl PR, clearing the DB PR references, and removing the
    /// worktree directory — before applying the same state-reset
    /// transaction. Issues are processed in input order, and a
    /// per-issue failure is reported and skipped without stopping
    /// later issues.
    Reset {
        /// One or more tracker issue numbers to reset. Issues are
        /// processed in argv order, and a per-issue failure (wrong
        /// state, unknown issue, etc.) is reported without stopping
        /// remaining ones.
        #[arg(required = true)]
        tracker_issue_numbers: Vec<u64>,
        /// Run the cleanup primitive before the state reset. Required to
        /// close still-open Design / Impl PRs and clear the worktree
        /// directory; safe to re-run after partial cleanup of
        /// non-authoritative artifacts.
        #[arg(long)]
        hard: bool,
    },
    /// Tail the daemon's daily log file under `.cupola/logs/` (R-CMD.6).
    Logs {
        /// Follow appended lines and switch to newer dated files after
        /// rotation. Without this flag the command prints the last
        /// `lines` lines and exits 0.
        #[arg(short = 'f', long = "follow", default_value_t = false)]
        follow: bool,
        /// Number of trailing lines to print before exiting (or
        /// beginning follow mode). Default per `docs/commands/logs.md`.
        #[arg(short = 'n', default_value_t = DEFAULT_TAIL_LINES)]
        lines: usize,
    },
    /// Diagnose start-readiness and operational-readiness preconditions
    /// (R-CMD.5). Any Fail in start-readiness exits 1; warnings exit 0.
    Doctor,
    /// Stop the running Cupola daemon via the PID file (R-CMD.3).
    /// Sends SIGTERM, waits up to 30 seconds for graceful exit, and
    /// falls back to SIGKILL on timeout.
    Stop,
    /// Start the Cupola daemon polling loop (R-CMD.2). Default is
    /// daemon mode (parent re-execs with `--daemon-child` and exits);
    /// `--foreground` keeps the loop in the invoking process for
    /// development.
    Start {
        /// Run in the invoking process; do not detach. Defaults to
        /// off — the documented operating mode is daemon.
        #[arg(short = 'F', long = "foreground", default_value_t = false)]
        foreground: bool,
        /// Internal flag used by the daemon parent to re-exec itself
        /// as the long-lived child. Hidden from `--help` because end
        /// users should not invoke it directly; `cupola start` (no
        /// flags) is the normal entry point.
        #[arg(long = "daemon-child", default_value_t = false, hide = true)]
        daemon_child: bool,
        /// Override `cupola.toml`'s `polling_interval_secs`. Whole
        /// seconds only, matching the config field type. Useful for
        /// short development cycles without editing the config file.
        #[arg(long = "polling-interval-secs")]
        polling_interval_secs: Option<u64>,
        /// Override `cupola.toml`'s `log.level`. One of
        /// `trace|debug|info|warn|error`. Wired into the daemon
        /// logger before the polling loop starts.
        #[arg(long = "log-level")]
        log_level: Option<String>,
    },
}

/// Parse argv from the current process and dispatch to the matching
/// subcommand handler. Returns the exit code the binary should exit with.
pub fn run() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Cmd::Init {
            upgrade,
            non_interactive,
        } => run_init_from_cwd(upgrade, non_interactive),
        Cmd::Status { all } => run_status_from_cwd(all),
        Cmd::Reset {
            tracker_issue_numbers,
            hard,
        } => run_reset_from_cwd(tracker_issue_numbers, hard),
        Cmd::Logs { follow, lines } => run_logs_from_cwd(follow, lines),
        Cmd::Doctor => run_doctor_from_cwd(),
        Cmd::Start {
            foreground,
            daemon_child,
            polling_interval_secs,
            log_level,
        } => run_start_from_cwd(foreground, daemon_child, polling_interval_secs, log_level),
        Cmd::Stop => run_stop_from_cwd(),
    }
}

fn run_init_from_cwd(upgrade: bool, non_interactive: bool) -> ExitCode {
    use std::io::IsTerminal;

    let repo_root = match resolve_repo_root() {
        Ok(p) => p,
        Err(code) => return code,
    };

    // Phase 2's prompt loop reads from stdin, so it only makes
    // sense when stdin is a TTY. When it isn't (CI pipeline,
    // scripted subprocess, `cupola init < /dev/null`), auto-imply
    // `--non-interactive` — that matches the documented default
    // `off (prompts run when stdin is a TTY)` and prevents prompts
    // from silently consuming piped data. Operators who want the
    // refusal behaviour pipe their answers in deliberately; that's
    // not a flow we want to support, so we treat it as opt-out and
    // print the TODO block instead.
    let effective_non_interactive = non_interactive || !std::io::stdin().is_terminal();

    let alive = NixProcessAlive::new();
    let mut prompt = StdioPrompt::new();
    let outcome = match init::run_full(
        &repo_root,
        upgrade,
        effective_non_interactive,
        &alive,
        &mut prompt,
    ) {
        Ok(o) => o,
        Err(init::FullInitError::Phase1(InitError::NotInGitRepo { start })) => {
            eprintln!(
                "error: not inside a git repository (no .git directory at or above {})",
                start.display()
            );
            return ExitCode::from(1);
        }
        Err(init::FullInitError::Phase1(InitError::DaemonRunning { pid_path, pid })) => {
            eprintln!(
                "error: cupola daemon appears to be running (pid={pid}, {}); run `cupola stop` first",
                pid_path.display()
            );
            return ExitCode::from(3);
        }
        Err(init::FullInitError::Phase1(other)) => {
            eprintln!("error: {other}");
            return ExitCode::from(1);
        }
        Err(init::FullInitError::Phase2(err)) => {
            // Phase 2 errors are recoverable — the Phase 1 bootstrap
            // already landed on disk, so the operator can fix the
            // surfaced gap and re-run `cupola init` without re-doing
            // the filesystem work. Surface the error verbatim with
            // exit 1 so scripts see a non-zero on prompt abort or
            // template-line drift.
            eprintln!("error: cupola init Phase 2 failed: {err}");
            return ExitCode::from(1);
        }
    };

    print_outcome(&repo_root, &outcome.phase1);
    print_phase2(&repo_root, &outcome.phase1.config_path, &outcome.phase2);

    // Phase 3 — Ensure GitHub labels.
    //
    // Skipped per `docs/commands/init.md`'s Phase 3 contract when:
    // - `--non-interactive` (or auto-implied non-TTY) was passed,
    // - `cupola.toml` still has blank required fields (the file is
    //   not Config::load-valid yet — Phase 2 was skipped or chose
    //   not to run),
    // - the tracker probe fails (no `gh auth` token, network down).
    //
    // The skip cases all print one informational line and return
    // success — Phase 3 is best-effort; `cupola doctor` is the
    // canonical place to verify what's still missing.
    if effective_non_interactive {
        return ExitCode::SUCCESS;
    }
    if matches!(
        outcome.phase2,
        init::configure::ConfigureOutcome::SkippedNonInteractive { .. }
    ) {
        return ExitCode::SUCCESS;
    }
    run_init_phase3(&outcome.phase1.config_path);
    ExitCode::SUCCESS
}

/// Phase 3: load Config from disk (it must be valid by now —
/// Phase 2 either filled blanks or found the file already valid),
/// build a tracker, probe it, and call
/// [`init::labels::ensure_required_labels`]. Renders the documented
/// `Ensure GitHub labels on {owner}/{repo}:` block.
///
/// Lives next to the CLI because it owns the tracker construction
/// (via [`build_tracker`]) — same reason `run_doctor_from_cwd`'s
/// tracker construction lives here rather than in the use case.
fn run_init_phase3(config_path: &Path) {
    // Re-load the config so the freshly-prompted values are
    // observed. Phase 2 just rewrote the file, so this should
    // succeed; if it doesn't, render the skip row and bail.
    let cfg = match Config::load(config_path) {
        Ok(c) => c,
        Err(err) => {
            println!();
            println!("Ensure GitHub labels: skipped (config not yet valid)");
            println!("  fix: {err}");
            return;
        }
    };

    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("warning: cupola init Phase 3 skipped: could not start tokio runtime: {err}");
            return;
        }
    };

    runtime.block_on(async {
        // Same `block_on { build_tracker }` shape as
        // `run_reset_from_cwd` per the issue-#204 comment there —
        // octocrab's tower buffer needs the runtime to exist before
        // construction.
        let tracker = match build_tracker(&cfg) {
            Some(t) => t,
            None => {
                println!();
                println!("Ensure GitHub labels: skipped (tracker.kind = {:?}; only \"github\" is supported)", cfg.tracker.kind);
                return;
            }
        };

        // Probe the tracker first. If the token is missing /
        // invalid, ensure_label would fail with a less-friendly
        // error per label — the probe gives us one clean
        // skip-with-fix row instead.
        if let Err(err) = tracker.probe().await {
            println!();
            println!("Ensure GitHub labels: skipped (tracker probe failed)");
            println!("  fix: gh auth login --scopes repo");
            println!("  cause: {err}");
            return;
        }

        let rows = init::labels::ensure_required_labels(tracker.as_ref()).await;
        print_phase3_rows(&cfg, &rows);
    });
}

/// Render the `Ensure GitHub labels on {owner}/{repo}:` section
/// per `docs/commands/init.md`'s Phase 3 output examples.
fn print_phase3_rows(cfg: &Config, rows: &[init::labels::LabelEnsureRow]) {
    println!();
    println!(
        "Ensure GitHub labels on {}/{}:",
        cfg.tracker.owner, cfg.tracker.repo,
    );
    for row in rows {
        // Width 14 lines `agent:ready:`, `weight:light:`,
        // `weight:heavy:` up — `weight:medium:` would be the
        // longest if we ever add it; sized for that.
        let name_col = format!("{}:", row.name());
        println!("  {:<14} {}", name_col, row.verb());
    }
}

/// Stdin/stdout impl of [`init::configure::InitPrompt`]. Writes the
/// prompt + `[default]` hint to stdout, reads one line from stdin,
/// returns the trimmed answer or the `default` when the operator
/// pressed Enter without typing.
///
/// Lives in the inbound CLI adapter rather than in the application
/// layer because it owns the stdin / stdout I/O surface — the same
/// reason `print_outcome` lives here.
struct StdioPrompt {
    stdin: std::io::Stdin,
    /// Whether the `Configure cupola.toml — required fields are
    /// blank:` section header has already been printed. Owned by
    /// the impl (not by `run_init_from_cwd`) because the
    /// application-layer use case decides on a per-cycle basis
    /// whether any prompts actually fire — printing the header
    /// from the CLI handler would leave a dangling section on
    /// runs where every required field is already filled.
    header_printed: bool,
}

impl StdioPrompt {
    fn new() -> Self {
        Self {
            stdin: std::io::stdin(),
            header_printed: false,
        }
    }
}

impl crate::application::port::init_prompt::InitPrompt for StdioPrompt {
    fn prompt(
        &mut self,
        field: &str,
        default: &str,
    ) -> Result<String, crate::application::port::init_prompt::InitPromptError> {
        use std::io::Write;
        // Per `docs/commands/init.md`'s Phase 2 output example, the
        // interactive prompt block opens with a blank line +
        // section header. Print it once on the first prompt call;
        // subsequent prompts just render their own line. A run
        // where Phase 2 returns `AlreadyValid` never calls into
        // `prompt`, so no header escapes.
        if !self.header_printed {
            println!();
            println!("Configure cupola.toml — required fields are blank:");
            self.header_printed = true;
        }
        if default.is_empty() {
            print!("  {field}: ");
        } else {
            print!("  {field} [{default}]: ");
        }
        std::io::stdout().flush()?;

        let mut buf = String::new();
        let n = self.stdin.read_line(&mut buf)?;
        if n == 0 {
            // Operator hit Ctrl-D before answering — surface as a
            // clean cancel, not a silently empty answer.
            return Err(crate::application::port::init_prompt::InitPromptError::Eof);
        }
        let trimmed = buf.trim();
        Ok(if trimmed.is_empty() {
            default.to_string()
        } else {
            trimmed.to_string()
        })
    }
}

/// Render the Phase 2 section of `cupola init`'s output per
/// `docs/commands/init.md`'s "Output" examples. Reads the
/// [`init::configure::ConfigureOutcome`] enum and prints the
/// matching block:
///
/// - `AlreadyValid` → nothing (Phase 1 output already covers the row).
/// - `Filled { prompted_fields }` → one `config:     filled (...)`
///   row so the operator sees the same kind of row the other Phase
///   1 lines emit.
/// - `SkippedNonInteractive { blank_fields }` → the documented
///   `TODO (non-interactive mode):` block listing the fields that
///   still need filling.
///
/// Phase 3's per-label rows are NOT rendered here yet — they land
/// when issue #238 wires the label ensure step.
fn print_phase2(repo_root: &Path, config_path: &Path, outcome: &init::configure::ConfigureOutcome) {
    use init::configure::ConfigureOutcome;
    match outcome {
        ConfigureOutcome::AlreadyValid => {}
        ConfigureOutcome::Filled { .. } => {
            // The interactive prompts have already echoed their
            // own labels to stdout via `StdioPrompt::prompt`, so
            // here we just close the section with the doc-promised
            // `filled` row pointing at the file.
            println!(
                "  config:     {:<7} ({})",
                "filled",
                relative(repo_root, config_path),
            );
        }
        ConfigureOutcome::SkippedNonInteractive { blank_fields } => {
            println!();
            println!("TODO (non-interactive mode):");
            let joined: Vec<String> = blank_fields.iter().map(|f| (*f).to_string()).collect();
            println!(
                "  - fill required fields in {}: {}",
                relative(repo_root, config_path),
                joined.join(", "),
            );
            println!("  - then re-run `cupola init` (interactive) to complete configuration");
        }
    }
}

/// Render the init outcome to stdout in the format documented in
/// `docs/commands/init.md` (R-CMD.1).
///
/// Layout per the spec:
///
/// ```text
///   database:   initialized
///   config:     created (.cupola/cupola.toml)
///   .gitignore: created (.cupola/.gitignore)
///   specs:      ensured (.cupola/specs/)
///   assets:     installed (claude-code; 31 files)
/// ```
///
/// The `assets:` line's verb is aggregated from the per-file
/// [`ItemStatus`] values in [`InitOutcome::assets`] via
/// [`assets_verb`] — so an operator running `--upgrade` against a
/// drifted tree sees `upgraded (claude-code; N of M files refreshed)`
/// instead of the misleading fixed `installed` wording.
fn print_outcome(repo_root: &Path, outcome: &InitOutcome) {
    // The database always reports `initialized` since the schema migration
    // runs every time and is idempotent.
    println!("  database:   initialized");
    println!(
        "  config:     {:<7} ({})",
        file_verb(outcome.config_status),
        relative(repo_root, &outcome.config_path),
    );
    println!(
        "  .gitignore: {:<7} ({})",
        file_verb(outcome.gitignore_status),
        relative(repo_root, &outcome.gitignore_path),
    );
    println!(
        "  specs:      {:<7} ({}/)",
        dir_verb(outcome.specs_status),
        relative(repo_root, &outcome.specs_path),
    );
    let (verb, detail) = assets_verb(&outcome.assets);
    println!("  assets:     {verb} ({detail})");
}

/// Aggregate per-file [`ItemStatus`] across every Cupola-managed asset
/// the run touched (skill files, rules, templates, the
/// `.cupola/settings/` directory, and its `.version` marker) into the
/// verb / detail pair rendered on the `assets:` line.
///
/// Verb priority (highest first):
///
/// - `upgraded` — at least one file moved from `Existed` to
///   `Upgraded`, which only happens on `--upgrade` runs against
///   drifted Cupola-managed content. The detail names the count of
///   rewritten files alongside the total touched, so an operator can
///   distinguish a single drifted file from a wholesale bundle
///   migration without parsing per-file output.
/// - `installed` — at least one file moved from missing to `Created`.
///   Covers first-run `init` and any later run that found an artifact
///   missing on disk.
/// - `unchanged` — every status was `Existed`. The run was a no-op
///   against the live tree (typical of re-running `init` without
///   `--upgrade`, or `--upgrade` against an already-current bundle).
///
/// Per `docs/commands/init.md`, this verb is what tells the operator
/// what the run actually did — a fixed `installed` regardless of
/// outcome would silently mask drift rewrites.
fn assets_verb(assets: &init::AssetReport) -> (&'static str, String) {
    let statuses = assets
        .skills
        .iter()
        .chain(&assets.rules)
        .chain(&assets.templates)
        .map(|f| f.status)
        .chain([assets.settings_status, assets.version_status]);

    let mut total: usize = 0;
    let mut created: usize = 0;
    let mut upgraded: usize = 0;
    for status in statuses {
        total += 1;
        match status {
            ItemStatus::Created => created += 1,
            ItemStatus::Upgraded => upgraded += 1,
            ItemStatus::Existed => {}
        }
    }

    if upgraded > 0 {
        return (
            "upgraded",
            format!("claude-code; {upgraded} of {total} files refreshed"),
        );
    }
    if created > 0 {
        return ("installed", format!("claude-code; {total} files"));
    }
    ("unchanged", format!("claude-code; {total} files"))
}

fn file_verb(status: ItemStatus) -> &'static str {
    match status {
        ItemStatus::Created => "created",
        ItemStatus::Existed => "exists",
        // `--upgrade` rewrote the file because its on-disk contents
        // diverged from the embedded bundle. Surfacing this distinctly
        // from `exists` is what tells the operator that the run did
        // material work, rather than a no-op like a fresh `init`
        // against an already-current tree.
        ItemStatus::Upgraded => "upgraded",
    }
}

fn dir_verb(status: ItemStatus) -> &'static str {
    // `ensured` covers fresh-creation and already-present cases for
    // directories: the post-condition is "this directory exists", which
    // matches the spec's word choice in `docs/commands/init.md`.
    // Directories never carry [`ItemStatus::Upgraded`] because
    // `--upgrade` only rewrites Cupola-managed *files*; treating that
    // arm as unreachable would force the CLI to panic on a future
    // refactor that ever produced it, so we render the same `ensured`
    // wording instead.
    match status {
        ItemStatus::Created | ItemStatus::Existed | ItemStatus::Upgraded => "ensured",
    }
}

fn relative(repo_root: &Path, path: &Path) -> String {
    let display = path.strip_prefix(repo_root).unwrap_or(path);
    display.display().to_string()
}

fn run_status_from_cwd(all: bool) -> ExitCode {
    let repo_root = match resolve_repo_root() {
        Ok(p) => p,
        Err(code) => return code,
    };

    // Pull `max_retries` and the runner-slot aggregate cap from the
    // operator's `cupola.toml`. A *parseable-but-broken* config falls
    // back to the documented defaults (3 retries, 0 total slots) so
    // `status` still renders something useful — `Config::load` errors
    // here collapse to `None`. A *missing* `.cupola/cupola.toml` is a
    // different story: `application::status::run` /`run_all` still
    // hard-error with `StatusError::ConfigMissing` upstream, since
    // that case means the repo isn't initialised at all. The operator
    // opens `doctor` for the canonical config diagnosis. This mirrors
    // the same best-effort config read pattern `run_doctor_from_cwd`
    // uses.
    let cfg = Config::load(repo_root.join(CUPOLA_DIR).join(CONFIG_FILE)).ok();
    let max_retries = cfg.as_ref().map(|c| c.max_retries).unwrap_or(3);
    let runner_slots_total = cfg
        .as_ref()
        .map(|c| c.agent.runners.iter().map(|r| r.max_concurrent).sum())
        .unwrap_or(0);

    let alive = NixProcessAlive::new();
    let result = if all {
        status::run_all(&repo_root, &alive, max_retries, runner_slots_total).map(StatusOutput::All)
    } else {
        status::run(&repo_root, &alive, max_retries, runner_slots_total).map(StatusOutput::Active)
    };
    match result {
        Ok(StatusOutput::Active(report)) => {
            print_status(&report);
            ExitCode::SUCCESS
        }
        Ok(StatusOutput::All(report)) => {
            print_status_all(&report);
            ExitCode::SUCCESS
        }
        Err(err) => {
            // Every documented status failure maps to exit 1 per
            // `docs/commands/status.md`. The exhaustive match exists so a new
            // variant cannot silently slip through with the wrong exit code.
            match err {
                StatusError::ConfigMissing { .. }
                | StatusError::DatabaseMissing { .. }
                | StatusError::NotARegularFile { .. }
                | StatusError::Inspect { .. }
                | StatusError::Database { .. }
                | StatusError::ReadIssues { .. }
                | StatusError::ReadProcessRuns { .. } => {
                    eprintln!("error: {err}");
                    ExitCode::from(1)
                }
            }
        }
    }
}

/// Tagged variant carrying whichever report shape the active flag
/// selected, so [`run_status_from_cwd`] can route to the right
/// renderer in one place rather than duplicating the success/error
/// translation across the two branches.
enum StatusOutput {
    Active(StatusReport),
    All(FullStatusReport),
}

/// Resolve the repo root from the current working directory, sharing the
/// "no .git found" error message between every read-only/read-write
/// subcommand. Centralising this keeps `init` and `status` from drifting
/// in wording (and exit code) as more commands land.
fn resolve_repo_root() -> Result<std::path::PathBuf, ExitCode> {
    let cwd = match env::current_dir() {
        Ok(p) => p,
        Err(err) => {
            eprintln!("error: failed to read current directory: {err}");
            return Err(ExitCode::from(1));
        }
    };

    init::find_git_repo_root(&cwd).ok_or_else(|| {
        eprintln!(
            "error: not inside a git repository (no .git directory at or above {})",
            cwd.display()
        );
        ExitCode::from(1)
    })
}

/// Render a [`StatusReport`] in the format documented in
/// `docs/commands/status.md`. Issue #129 expanded the per-issue line
/// to surface design / impl PR references, retry counters, worktree
/// paths, pid + liveness, and error messages — every column the
/// "Per-issue line fields" table calls out. The aggregate runner-slot
/// line precedes the listing whenever runners are configured.
fn print_status(report: &StatusReport) {
    println!("{}", process_line(&report.process));
    println!();
    print_runner_slots(&report.runner_slots);
    if report.active_issues.is_empty() {
        println!("No active issues.");
    } else {
        for issue in &report.active_issues {
            println!("{}", format_issue_line(issue));
        }
    }
}

/// Render a [`FullStatusReport`] for `cupola status --all`. Same
/// `Process:` / runner-slot lines as [`print_status`]; terminal-state
/// rows render with the same per-issue field format plus the
/// documented `hint: cupola reset …` suffix for `Paused` / `Closed`.
fn print_status_all(report: &FullStatusReport) {
    println!("{}", process_line(&report.process));
    println!();
    print_runner_slots(&report.runner_slots);
    if report.all_issues.is_empty() {
        println!("No issues.");
    } else {
        for issue in &report.all_issues {
            println!("{}", format_issue_line(issue));
        }
    }
}

/// Emit `Runner slots (aggregate): {used}/{total}` followed by a
/// blank line, per `docs/commands/status.md`. Suppressed when
/// `total == 0` — that means the operator has not configured any
/// runners, and a `0/0` line would be noise rather than diagnostic.
fn print_runner_slots(slots: &RunnerSlots) {
    if slots.total == 0 {
        return;
    }
    println!(
        "Runner slots (aggregate): {used}/{total}",
        used = slots.used,
        total = slots.total,
    );
    println!();
}

/// Render one [`ActiveIssueRow`] as a per-issue table line. The
/// branching here mirrors the per-state examples in
/// `docs/commands/status.md`:
///
/// - `Idle` rows render minimally (`  #N  Idle`) unless
///   initialization is currently failing, in which case the doc's
///   `retry:-  init_retry:N/M  init_error:"…"` suffix appears.
/// - Active non-Idle workflow states render PR slots, the per-kind
///   retry counter, the worktree path, the pid + liveness label, and
///   any latest-Failed `error_message`.
/// - `Paused` rows render retry / worktree / `err:"…"` plus the
///   `hint: cupola reset N` recovery suffix.
/// - `Closed` rows render only the documented reopen-and-reset hint.
/// - `Completed` rows render their worktree path if any survives the
///   cleanup actions Decide may have queued.
///
/// Fields are joined with two-space separators so the result reads
/// like the doc's spacing examples while keeping the implementation
/// independent of the visual column alignment those examples imply.
fn format_issue_line(row: &ActiveIssueRow) -> String {
    let mut parts: Vec<String> = vec![
        format!("#{}", row.tracker_issue_number),
        row.state.to_string(),
    ];
    match row.state {
        State::Idle => render_idle_fields(row, &mut parts),
        State::DesignRunning
        | State::DesignReviewWaiting
        | State::DesignFixing
        | State::ImplementationRunning
        | State::ImplementationReviewWaiting
        | State::ImplementationFixing => render_active_workflow_fields(row, &mut parts),
        State::Paused => render_paused_fields(row, &mut parts),
        State::Closed => {
            // `Closed` rows have no per-issue fields to surface beyond
            // the recovery hint, so the doc's example carries a `-`
            // placeholder column between the state name and the hint
            // (see `docs/commands/status.md`). Emitting it keeps the
            // documented shape stable for downstream consumers that
            // visually align on the placeholder column.
            parts.push("-".to_string());
            parts.push(format!(
                "hint: reopen on tracker, then cupola reset {}",
                row.tracker_issue_number
            ));
        }
        State::Completed => {
            if let Some(path) = &row.worktree_path {
                parts.push(path.clone());
            }
        }
    }
    format!("  {}", parts.join("  "))
}

fn render_idle_fields(row: &ActiveIssueRow, parts: &mut Vec<String>) {
    let init_failing = row.init_failure_count > 0 || row.last_init_error.is_some();
    if !init_failing {
        // Fresh `Idle` rows render minimally so the default listing
        // stays readable — the per-row format only fills in when
        // there is real diagnostic content to surface.
        return;
    }
    // `retry:-` mirrors the doc's "no active kind" placeholder for
    // Idle: there is no in-flight ProcessRun to count, but we still
    // emit the column so the renderer agrees with the documented
    // example shape.
    parts.push("retry:-".to_string());
    parts.push(format!(
        "init_retry:{}/{}",
        row.init_failure_count, row.max_retries
    ));
    if let Some(err) = &row.last_init_error
        && !err.is_empty()
    {
        parts.push(format!("init_error:{}", quoted(err)));
    }
}

fn render_active_workflow_fields(row: &ActiveIssueRow, parts: &mut Vec<String>) {
    parts.push(format_design_pr(row.design_pr));
    if let Some(impl_pr) = row.impl_pr {
        parts.push(format!("impl_pr:#{impl_pr}"));
    }
    parts.push(format!("retry:{}", row.consecutive_failures));
    if row.init_failure_count > 0 {
        parts.push(format!(
            "init_retry:{}/{}",
            row.init_failure_count, row.max_retries
        ));
    }
    if let Some(path) = &row.worktree_path {
        parts.push(path.clone());
    }
    parts.push(format_pid(row.pid, row.pid_alive));
    if let Some(err) = &row.error_message
        && !err.is_empty()
    {
        parts.push(format!("error_message:{}", quoted(err)));
    }
}

fn render_paused_fields(row: &ActiveIssueRow, parts: &mut Vec<String>) {
    // `Paused` has no still-active ProcessRunKind once the budget has
    // been spent, so `consecutive_failures` is not derivable from
    // `State` alone — the renderer emits the `retry:-` placeholder per
    // `docs/commands/status.md`'s "no active kind" semantics rather
    // than the misleading `retry:0` a literal lookup would produce.
    parts.push("retry:-".to_string());
    if let Some(path) = &row.worktree_path {
        parts.push(path.clone());
    }
    if let Some(err) = &row.last_init_error
        && !err.is_empty()
    {
        // `err:"…"` is the documented Paused-row label per
        // `docs/commands/status.md` — distinct from the Idle
        // `init_error:` label even though both sources are
        // `Issue.last_init_error`.
        parts.push(format!("err:{}", quoted(err)));
    }
    parts.push(format!("hint: cupola reset {}", row.tracker_issue_number));
}

fn format_design_pr(design_pr: Option<u64>) -> String {
    match design_pr {
        Some(n) => format!("design_pr:#{n}"),
        None => "design_pr:-".to_string(),
    }
}

/// Render the documented `pid:N (alive|dead)` / `pid:- (n/a)`
/// suffix. `(n/a)` covers both branches the doc calls out: no
/// `Running` ProcessRun carries a pid right now (`None`), and the
/// pid was present but `is_alive` is unset because the renderer
/// skipped the probe — neither path currently arises in production,
/// but the conservative fall-through means a future regression that
/// loses the probe result still renders something readable.
fn format_pid(pid: Option<u32>, pid_alive: Option<bool>) -> String {
    match (pid, pid_alive) {
        (Some(p), Some(true)) => format!("pid:{p} (alive)"),
        (Some(p), Some(false)) => format!("pid:{p} (dead)"),
        (Some(p), None) => format!("pid:{p} (n/a)"),
        (None, _) => "pid:- (n/a)".to_string(),
    }
}

/// Wrap `s` in double quotes for the `err:"…"` /
/// `error_message:"…"` / `init_error:"…"` renderings documented in
/// `docs/commands/status.md`. Internal quotes are kept verbatim — the
/// output is informational, not parsed downstream.
fn quoted(s: &str) -> String {
    format!("\"{s}\"")
}

fn process_line(state: &ProcessState) -> String {
    match state {
        ProcessState::NotRunning => "Process: not running".to_string(),
        ProcessState::Running { pid, mode } => format!("Process: running ({mode}, pid={pid})"),
        ProcessState::StalePidCleaned => {
            "Process: not running (stale PID file cleaned)".to_string()
        }
        ProcessState::StalePidCleanupFailed => {
            "Process: not running (stale PID file exists, but cleanup failed)".to_string()
        }
    }
}

fn run_reset_from_cwd(tracker_issue_numbers: Vec<u64>, hard: bool) -> ExitCode {
    let repo_root = match resolve_repo_root() {
        Ok(p) => p,
        Err(code) => return code,
    };

    if hard {
        return run_reset_hard(&repo_root, &tracker_issue_numbers);
    }

    // Per-issue iteration so one wrong-state row does not stop the
    // rest: `docs/commands/reset.md`'s "Multiple issues" example pins
    // per-issue rendering and the issue body for R-CMD.7 (#131)
    // requires per-issue error reporting. The aggregate code is
    // accumulated as `u8` so the documented `DaemonRunning` priority
    // (`3` outranks the generic `1`) survives mixed-failure runs even
    // though `ExitCode` itself is opaque on stable Rust.
    let alive = NixProcessAlive::new();
    let mut aggregate: u8 = 0;
    for issue in &tracker_issue_numbers {
        match reset::run(&repo_root, *issue, &alive) {
            Ok(outcome) => print_reset_outcome(&outcome),
            // The exit-code mapping mirrors `docs/commands/reset.md`'s
            // "Errors" table: every documented soft-reset failure is
            // exit 1 except the daemon-running case, which is exit 3
            // so callers can distinguish "user input wrong" from
            // "stop the daemon first" without parsing stderr.
            Err(err) => {
                eprintln!("error: {err}");
                aggregate = promote_reset_exit_code(aggregate, &err);
                // Global-precondition failures (missing config / db,
                // daemon running, …) apply to every later issue the
                // same way, so abort the loop instead of printing the
                // identical error once per remaining argument.
                if is_global_precondition_error(&err) {
                    return ExitCode::from(aggregate);
                }
            }
        }
    }
    ExitCode::from(aggregate)
}

/// `cupola reset N... --hard` — for each issue, close every recorded
/// PR via the configured tracker, clear the DB PR refs and worktree
/// path, remove the worktree directory, then apply the same
/// state-reset transaction the soft path uses. Output and exit codes
/// follow `docs/commands/reset.md` ("Output" → "Hard reset" /
/// "Multiple issues" and the "Errors" table). A per-issue failure is
/// reported and the loop continues onto the next argument.
fn run_reset_hard(repo_root: &Path, tracker_issue_numbers: &[u64]) -> ExitCode {
    // The hard path requires a tracker because step 1 of the cleanup
    // primitive is `close_pr` for every recorded Design / Impl PR.
    // Loading the config and instantiating the same GithubTracker the
    // daemon uses keeps the call site honest: a misconfigured backend
    // surfaces here, before any DB write or filesystem cleanup runs.
    let cfg = match Config::load(repo_root.join(CUPOLA_DIR).join(CONFIG_FILE)) {
        Ok(c) => c,
        Err(err) => {
            eprintln!("error: failed to load config: {err}");
            return ExitCode::from(1);
        }
    };

    // `Tracker::close_pr` is async, so a tokio runtime is required even
    // though every other step in this command is sync. Current-thread is
    // sufficient — there is no concurrent work to schedule.
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("error: failed to start tokio runtime for reset --hard: {err}");
            return ExitCode::from(1);
        }
    };

    // The Octocrab client constructs a tower buffer that registers a
    // task on the current runtime (see `tower::buffer::Buffer::new` →
    // `tokio::spawn`), so the tracker must be built *inside* `block_on`
    // rather than alongside the runtime handle. The doctor path
    // (`run_doctor_from_cwd`) follows the same rule for the same
    // reason — issue #204 traced an earlier panic to that site when
    // the doctor used to build the tracker before the runtime existed.
    let tracker = match runtime.block_on(async { build_tracker(&cfg) }) {
        Some(t) => t,
        None => {
            eprintln!(
                "error: tracker backend `{}` is not supported by this build",
                cfg.tracker.kind,
            );
            return ExitCode::from(1);
        }
    };

    // The branch-deletion step calls `git branch -D` against the
    // repo root, so a `GitCli` rooted there is the right adapter for
    // the use case. Built once and reused across every issue.
    let git = GitCli::new(repo_root);

    // The tracker, runtime, and config are built once and reused across
    // every issue. Per-issue failures route through the same
    // [`promote_reset_exit_code`] helper as the soft path so the
    // documented exit-code precedence stays in one place.
    let alive = NixProcessAlive::new();
    let mut aggregate: u8 = 0;
    for issue in tracker_issue_numbers {
        match runtime.block_on(reset::run_hard(
            repo_root,
            *issue,
            tracker.as_ref(),
            &git,
            &alive,
        )) {
            Ok(outcome) => print_reset_hard_outcome(&outcome),
            Err(err) => {
                eprintln!("error: {err}");
                aggregate = promote_reset_exit_code(aggregate, &err);
                if is_global_precondition_error(&err) {
                    return ExitCode::from(aggregate);
                }
            }
        }
    }
    ExitCode::from(aggregate)
}

/// Combine the current aggregate exit code with one issue's failure.
/// `DaemonRunning` outranks the generic exit 1 because the daemon-
/// running guard is a global precondition: when it fires for any
/// single issue it applies to every other issue in the same
/// invocation, and the documented `cupola stop` hint is the
/// operator's most useful next step. All other [`ResetError`]
/// variants collapse to exit 1, matching the "Errors" table in
/// `docs/commands/reset.md`.
fn promote_reset_exit_code(current: u8, err: &ResetError) -> u8 {
    match err {
        ResetError::DaemonRunning { .. } => 3,
        // Reachable arms collapse to exit 1; the exhaustive match keeps
        // a future variant from silently inheriting the wrong code.
        ResetError::ConfigMissing { .. }
        | ResetError::DatabaseMissing { .. }
        | ResetError::Inspect { .. }
        | ResetError::PidFileInspect { .. }
        | ResetError::Database { .. }
        | ResetError::UnknownIssue { .. }
        | ResetError::WrongState { .. }
        | ResetError::ReadState { .. }
        | ResetError::Persist { .. }
        | ResetError::ReadPrNumbers { .. }
        | ResetError::ReadWorktreePath { .. }
        | ResetError::ReadFeatureName { .. }
        | ResetError::ClosePr { .. }
        | ResetError::ClearArtifacts { .. } => current.max(1),
    }
}

/// Whether a `ResetError` reflects a precondition shared by every
/// argv issue (config / database file presence, daemon liveness)
/// rather than per-row state. The multi-issue handlers use this to
/// short-circuit the loop once such a failure surfaces, so the
/// operator sees the diagnostic exactly once instead of N copies.
fn is_global_precondition_error(err: &ResetError) -> bool {
    matches!(
        err,
        ResetError::ConfigMissing { .. }
            | ResetError::DatabaseMissing { .. }
            | ResetError::Inspect { .. }
            | ResetError::PidFileInspect { .. }
            | ResetError::Database { .. }
            | ResetError::DaemonRunning { .. }
    )
}

/// Render a successful soft-reset outcome per `docs/commands/reset.md`.
///
/// The single-issue soft form is the line documented as
/// `reset issue #N: <prev> → Idle`.
fn print_reset_outcome(outcome: &ResetOutcome) {
    println!(
        "reset issue #{}: {} → Idle",
        outcome.tracker_issue_number, outcome.previous_state,
    );
}

/// Render a successful hard-reset outcome per `docs/commands/reset.md`'s
/// "Output" → "Hard reset" example:
///
/// ```text
/// issue #42:
///   worktree: removed
///   branches: skipped (deferred)
///   prs:      closed (1)
///   db:       cleared
///   state:    Paused → Idle
/// ```
///
/// The `worktree:` line reports the actual filesystem outcome via
/// [`worktree_label`] — `removed`, `not present`,
/// `skipped (unsafe path)`, or `failed (see logs)`. The two non-success
/// branches stay distinct so an operator can tell DB-corruption
/// follow-up apart from a transient IO retry without reading the
/// warn-level log first.
///
/// The `branches:` line summarizes the two
/// `cupola/{feature_name}/{main,design}` deletes via [`branches_label`]:
/// matching outcomes collapse to one phrase, and a mixed outcome renders
/// the per-branch breakdown so a leftover branch is visible without
/// parsing the warn-level log.
fn print_reset_hard_outcome(outcome: &HardResetOutcome) {
    println!("issue #{}:", outcome.tracker_issue_number);
    println!("  worktree: {}", worktree_label(outcome.worktree));
    println!(
        "  branches: {}",
        branches_label(outcome.main_branch, outcome.design_branch),
    );
    println!("  prs:      closed ({})", outcome.closed_pr_count);
    println!("  db:       cleared");
    println!("  state:    {} → Idle", outcome.previous_state);
}

fn worktree_label(action: WorktreeAction) -> &'static str {
    match action {
        WorktreeAction::Removed => "removed",
        WorktreeAction::NotPresent => "not present",
        WorktreeAction::UnsafePath => "skipped (unsafe path)",
        WorktreeAction::RemoveFailed => "failed (see logs)",
    }
}

/// Collapse the per-branch `main` / `design` outcomes into a single
/// label for the `branches:` line.
///
/// Equal outcomes collapse to one phrase (`removed`, `not present`,
/// `failed (see logs)`) because the operator does not need a per-branch
/// breakdown when both branches landed the same way. Mixed outcomes
/// render the per-branch breakdown explicitly so a leftover branch is
/// visible without parsing the warn-level log.
fn branches_label(main: BranchAction, design: BranchAction) -> String {
    if main == design {
        return branch_action_label(main).to_string();
    }
    format!(
        "main: {}; design: {}",
        branch_action_label(main),
        branch_action_label(design),
    )
}

fn branch_action_label(action: BranchAction) -> &'static str {
    match action {
        BranchAction::Removed => "removed",
        BranchAction::NotPresent => "not present",
        BranchAction::Failed => "failed (see logs)",
    }
}

/// Subdirectory under `.cupola/` that holds the daemon's daily-rotated
/// log files (`cupola.YYYY-MM-DD`). Defined here rather than in
/// `application::logs` because the path is a runtime convention shared
/// between writer (T1.4) and reader (T7.9.b) — the use case itself
/// only needs the resolved directory.
const LOGS_SUBDIR: &str = "logs";

fn run_logs_from_cwd(follow: bool, lines: usize) -> ExitCode {
    let repo_root = match resolve_repo_root() {
        Ok(p) => p,
        Err(code) => return code,
    };
    let log_dir = repo_root.join(CUPOLA_DIR).join(LOGS_SUBDIR);

    let mut stdout = std::io::stdout().lock();
    let result = if follow {
        // Run forever; Ctrl-C is the natural stop signal. The application
        // layer takes a stop predicate so unit tests can drive a finite
        // number of iterations; the binary always passes a never-stop
        // closure.
        logs::follow_loop(&log_dir, lines, FOLLOW_POLL_INTERVAL, &mut stdout, || false)
    } else {
        logs::print_tail(&log_dir, lines, &mut stdout)
    };

    match result {
        Ok(()) => ExitCode::SUCCESS,
        // `LogsError`'s `Display` impl owns the user-visible wording
        // documented in `docs/commands/logs.md`; the CLI only chooses
        // exit codes. Both documented errors map to exit 1; the
        // exhaustive match keeps a future variant from silently
        // inheriting that mapping with the wrong wording.
        Err(err) => match err {
            LogsError::LogsDirMissing { .. }
            | LogsError::NoLogFiles { .. }
            | LogsError::ReadDir { .. }
            | LogsError::OpenFile { .. }
            | LogsError::ReadFile { .. }
            | LogsError::Write { .. } => {
                eprintln!("error: {err}");
                ExitCode::from(1)
            }
        },
    }
}

/// Bundled-asset version threaded into `doctor::run`. The canonical
/// value lives in `init::assets::BUNDLED_VERSION` so `cupola init`
/// (writer) and `cupola doctor` (reader) share one constant — bumping
/// the bundle requires updating one place. Aliased here so the spread
/// of changes when the bundle moves stays narrow.
const BUNDLED_ASSETS_VERSION: &str = assets::BUNDLED_VERSION;

/// Map `[[agent.runners]]` entries from `cupola.toml` onto live
/// runner adapters. Only `kind = "claude-code"` is wired; other kinds
/// are silently dropped so `check_agent_runners` falls through to the
/// "configured but no adapters wired" branch that points the operator
/// at upgrading cupola.
///
/// Each adapter is returned alongside its declared `priority` so the
/// spawn pool can sort by priority descending (higher value = higher
/// priority) per R-PL.7 / R-AR.13. Sorting is the pool's job, not
/// `build_runners`'s: this function preserves the caller's declaration
/// order so the pool's stable sort can use it as the tie-break.
///
/// The runner inherits the user's `id` and `max_concurrent` straight
/// through; the executable defaults to `claude` (PATH lookup) and the
/// log directory is the daemon-wide
/// `{repo_root}/.cupola/logs/process-runs/`.
pub(crate) fn build_runners(
    runners: &[RunnerConfig],
    permissions: &AgentPermissions,
    logs_dir: PathBuf,
    child_registry: Option<Arc<ChildProcessRegistry>>,
) -> Vec<ConfiguredRunner> {
    runners
        .iter()
        .filter_map(|r| match r.kind.as_str() {
            "claude-code" => {
                // `max_concurrent` is parsed as `u32` in the TOML
                // schema; convert to the runner-internal `usize`. A
                // value > 4G slots is preposterous on any platform we
                // support, so a `try_from` failure surfaces as a
                // skipped runner with a warning.
                let max_concurrent = match usize::try_from(r.max_concurrent) {
                    Ok(v) => v,
                    Err(_) => {
                        tracing::warn!(
                            runner_id = %r.id,
                            max_concurrent = r.max_concurrent,
                            "max_concurrent does not fit in usize on this platform; skipping runner",
                        );
                        return None;
                    }
                };
                let mut cfg =
                    ClaudeCodeRunnerConfig::new(r.id.clone(), max_concurrent, logs_dir.clone());
                cfg.executable = PathBuf::from(DEFAULT_CLAUDE_EXECUTABLE);
                cfg.child_registry = child_registry.clone();
                // Issue #293 (R-AR.7) — every claude-code runner shares the
                // repo-wide `[agent.permissions]` extras, layered on top of
                // the adapter's hardcoded tool defaults at spawn.
                cfg.extra_allowed_tools = permissions.allowed_tools.clone();
                cfg.extra_disallowed_tools = permissions.disallowed_tools.clone();
                Some(ConfiguredRunner {
                    runner: Arc::new(ClaudeCodeRunner::new(cfg)) as Arc<dyn AgentRunner>,
                    priority: r.priority,
                })
            }
            other => {
                tracing::warn!(
                    runner_id = %r.id,
                    kind = %other,
                    "skipping runner with unsupported kind; only 'claude-code' is wired in this build",
                );
                None
            }
        })
        .collect()
}

fn run_doctor_from_cwd() -> ExitCode {
    let repo_root = match resolve_repo_root() {
        Ok(p) => p,
        Err(code) => return code,
    };

    // Try to load the config so the tracker token / labels rows can call
    // a real adapter; on failure the use case still runs every other
    // row, since the user came to `doctor` to find out *which* row is
    // broken. Mirroring the spec: a failed config row is itself the
    // start-readiness Fail that drives exit 1, so there is no need to
    // short-circuit here.
    let cfg = Config::load(repo_root.join(CUPOLA_DIR).join(CONFIG_FILE)).ok();
    // Issue #121 wires `[[agent.runners]]` entries with `kind =
    // "claude-code"` to a real `ClaudeCodeRunner`. Other kinds remain
    // unwired and contribute to `configured_runner_count` so Doctor's
    // empty-probe-list branch still tells the operator their config has
    // entries we don't know how to instantiate. The shared
    // `ChildProcessRegistry` is created here so a future shutdown hook
    // wired through `start` / `stop` can SIGKILL still-live agent
    // children without each subcommand owning its own registry.
    let logs_dir = repo_root.join(CUPOLA_DIR).join("logs").join("process-runs");
    let child_registry = Arc::new(ChildProcessRegistry::new());
    let configured_runner_count = cfg.as_ref().map(|c| c.agent.runners.len()).unwrap_or(0);
    // Doctor only probes each runner (priority does not matter for the
    // health row), so flatten the configured-runner list into plain
    // `Arc<dyn AgentRunner>`s here. The pool path (in `start`) keeps
    // the priority so `RunnerPool::new` can sort.
    let runners: Vec<Arc<dyn AgentRunner>> = cfg
        .as_ref()
        .map(|c| {
            build_runners(
                &c.agent.runners,
                &c.agent.permissions,
                logs_dir.clone(),
                Some(Arc::clone(&child_registry)),
            )
            .into_iter()
            .map(|c| c.runner)
            .collect()
        })
        .unwrap_or_default();

    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("error: failed to start tokio runtime for doctor: {err}");
            return ExitCode::from(1);
        }
    };

    // The Octocrab client constructs a tower buffer that registers a
    // task on the current runtime (see `tower::buffer::Buffer::new` →
    // `tokio::spawn`), so `build_tracker` MUST run inside `block_on`.
    // Distinguish "config not loaded" from "config loaded but tracker
    // backend not yet supported by this build" so the tracker rows can
    // render an accurate detail rather than always blaming missing
    // config.
    let (tracker_box, tracker_unavailable_reason) = runtime.block_on(async {
        match cfg.as_ref() {
            None => (None, Some(doctor::TrackerUnavailable::ConfigNotLoaded)),
            Some(c) => match build_tracker(c) {
                Some(t) => (Some(t), None),
                None => (
                    None,
                    Some(doctor::TrackerUnavailable::UnsupportedKind {
                        kind: c.tracker.kind.clone(),
                    }),
                ),
            },
        }
    });

    let report = runtime.block_on(doctor::run(
        &repo_root,
        tracker_box.as_deref(),
        tracker_unavailable_reason.as_ref(),
        &runners,
        configured_runner_count,
        BUNDLED_ASSETS_VERSION,
    ));

    let mut stdout = std::io::stdout().lock();
    if let Err(err) = report.render(&mut stdout) {
        eprintln!("error: failed to write doctor report: {err}");
        return ExitCode::from(1);
    }

    if report.has_start_failure() {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    }
}

fn run_start_from_cwd(
    foreground: bool,
    daemon_child: bool,
    polling_interval_secs: Option<u64>,
    log_level: Option<String>,
) -> ExitCode {
    let repo_root = match resolve_repo_root() {
        Ok(p) => p,
        Err(code) => return code,
    };

    // The daemon parent path is sync — it never starts a tokio
    // runtime — because it just validates, claims the PID file, and
    // re-execs the same binary with `--daemon-child`. Bootstrapping
    // the logger here would create a `.cupola/logs/` writer that the
    // parent never uses; the daemon child re-bootstraps its own
    // logger inside `run_start_in_process` *before* it calls
    // `setsid()` (logger init runs in the CLI adapter, `setsid()`
    // runs at the top of `start::run_daemon_child`).
    if !foreground && !daemon_child {
        return run_start_daemon_parent(&repo_root, polling_interval_secs, log_level);
    }

    run_start_in_process(&repo_root, daemon_child, polling_interval_secs, log_level)
}

/// Sync parent path: validate, atomically claim the PID file with the
/// parent's PID, and re-exec the same binary as `--daemon-child`. On
/// success we print `started cupola (pid=N)` to stdout per
/// `docs/commands/start.md`'s "Output" section.
fn run_start_daemon_parent(
    repo_root: &Path,
    polling_interval_secs: Option<u64>,
    log_level: Option<String>,
) -> ExitCode {
    let alive = NixProcessAlive::new();
    match start::run_daemon_parent(
        repo_root,
        polling_interval_secs,
        log_level.as_deref(),
        &alive,
    ) {
        Ok(child_pid) => {
            println!("started cupola (pid={child_pid})");
            ExitCode::SUCCESS
        }
        Err(err @ StartError::AlreadyRunning { .. }) => {
            eprintln!("error: {err}");
            ExitCode::from(3)
        }
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::from(1)
        }
    }
}

/// In-process start path used by `--foreground` and `--daemon-child`.
/// Both modes need the daily-rotated logger up front and the polling
/// loop on a tokio runtime — only the use-case entry point and a few
/// log labels differ.
fn run_start_in_process(
    repo_root: &Path,
    daemon_child: bool,
    polling_interval_secs: Option<u64>,
    log_level: Option<String>,
) -> ExitCode {
    // Bootstrap the daily-rotated daemon logger before the use case
    // emits any tracing output, so `--log-level` is honored end-to-end
    // and the log files documented in `docs/commands/logs.md` exist
    // from the first line of the run. Effective level: CLI override
    // wins, then `cupola.toml`'s `log.level`, then the built-in
    // default. We deliberately do *not* surface a config-load failure
    // here — the use case re-loads the config and produces the
    // canonical exit-1 wording for that case, so duplicating the
    // diagnostic at this layer would only confuse the operator.
    let config_path = repo_root.join(CUPOLA_DIR).join(CONFIG_FILE);
    let effective_level = match log_level {
        Some(ref override_level) => override_level.clone(),
        None => Config::load(&config_path)
            .map(|cfg| cfg.log.level)
            .unwrap_or_else(|_| "info".to_string()),
    };
    let log_dir = repo_root.join(CUPOLA_DIR).join(LOGS_SUBDIR);
    let _logger_guard = match logger::bootstrap(&log_dir, &effective_level) {
        Ok(guard) => guard,
        Err(err) => {
            eprintln!("error: failed to initialize daemon logger: {err}");
            return ExitCode::from(1);
        }
    };

    let alive = NixProcessAlive::new();
    let polling_interval_override = polling_interval_secs.map(std::time::Duration::from_secs);

    // Multi-thread runtime so the signal-listener task can run in
    // parallel with the polling-loop driver. The current-thread
    // runtime would also work — `tokio::spawn` time-slices on a single
    // worker — but multi-thread keeps the signal arm responsive even
    // if a future cycle body blocks the worker briefly.
    let runtime = match tokio::runtime::Runtime::new() {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("error: failed to start tokio runtime for daemon: {err}");
            return ExitCode::from(1);
        }
    };

    let result = if daemon_child {
        runtime.block_on(start::run_daemon_child(
            repo_root,
            polling_interval_override,
            &alive,
        ))
    } else {
        let options = StartOptions {
            polling_interval_override,
        };
        runtime.block_on(start::run_foreground(repo_root, options, &alive))
    };

    match result {
        Ok(()) => ExitCode::SUCCESS,
        // Exit-code mapping mirrors `docs/commands/start.md`'s
        // "Errors" table. The exhaustive match keeps a future variant
        // from silently inheriting the wrong mapping.
        Err(err @ StartError::AlreadyRunning { .. }) => {
            eprintln!("error: {err}");
            ExitCode::from(3)
        }
        Err(
            err @ (StartError::ConfigMissing { .. }
            | StartError::Config { .. }
            | StartError::DatabaseMissing { .. }
            | StartError::Database { .. }
            | StartError::PidFile { .. }
            | StartError::Signal { .. }
            | StartError::OrphanRecovery { .. }
            | StartError::CurrentExe { .. }
            | StartError::SpawnChild { .. }
            | StartError::Setsid { .. }
            | StartError::ChildStartupTimeout { .. }
            | StartError::UnsupportedTracker { .. }
            | StartError::TrackerClient { .. }),
        ) => {
            eprintln!("error: {err}");
            ExitCode::from(1)
        }
    }
}

/// Render and dispatch `cupola stop`. Output and exit-code mapping
/// follows `docs/commands/stop.md`'s "Output" table verbatim:
///
/// - `cupola is not running`         → exit 0
/// - `cleaned up stale PID file`     → exit 0
/// - `stopped cupola (pid=N)`        → exit 0
/// - `force killed cupola (pid=N)`   → exit 0
/// - any [`StopError`]               → exit 1
fn run_stop_from_cwd() -> ExitCode {
    let repo_root = match resolve_repo_root() {
        Ok(p) => p,
        Err(code) => return code,
    };

    let alive = NixProcessAlive::new();
    let signal = NixSignalSender::new();

    // The stop use case awaits via `tokio::time::sleep` for the 500ms
    // poll cadence, so we need a runtime even though the call site is
    // otherwise sync. A current-thread runtime is enough — there is no
    // concurrent work to schedule.
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("error: failed to start tokio runtime for stop: {err}");
            return ExitCode::from(1);
        }
    };

    match runtime.block_on(stop::run(
        &repo_root,
        &alive,
        &signal,
        DEFAULT_SIGTERM_TIMEOUT,
    )) {
        Ok(StopOutcome::NotRunning) => {
            println!("cupola is not running");
            ExitCode::SUCCESS
        }
        Ok(StopOutcome::StalePidCleaned) => {
            println!("cleaned up stale PID file");
            ExitCode::SUCCESS
        }
        Ok(StopOutcome::Stopped { pid }) => {
            println!("stopped cupola (pid={pid})");
            ExitCode::SUCCESS
        }
        Ok(StopOutcome::ForceKilled { pid }) => {
            println!("force killed cupola (pid={pid})");
            ExitCode::SUCCESS
        }
        // Every documented stop failure is exit 1 per
        // `docs/commands/stop.md`. Exhaustive match keeps a future
        // variant from silently inheriting the wrong mapping.
        Err(
            err @ (StopError::InvalidPidFile { .. }
            | StopError::PidFile { .. }
            | StopError::Signal { .. }
            | StopError::StillAliveAfterKill { .. }),
        ) => {
            eprintln!("error: {err}");
            ExitCode::from(1)
        }
    }
}

/// Construct the GitHub tracker adapter from a loaded config when the
/// configured backend is GitHub. Returns `None` for unrecognised
/// `tracker.kind` values so doctor can surface the row as
/// "tracker not configured" without crashing on an unsupported backend.
fn build_tracker(cfg: &Config) -> Option<Box<dyn Tracker>> {
    if cfg.tracker.kind != "github" {
        return None;
    }
    let mut builder = octocrab::Octocrab::builder();
    if let Ok(token) = gh_token::get() {
        builder = builder.personal_token(token);
    }
    let client = builder.build().ok()?;
    Some(Box::new(
        GithubTracker::new(client, cfg.tracker.owner.clone(), cfg.tracker.repo.clone())
            .with_trust_config(
                cfg.tracker.trusted_associations.clone(),
                cfg.tracker.trusted_reviewers.clone(),
            ),
    ))
}

#[cfg(test)]
mod tests {
    //! Unit coverage for the cli-internal wiring helpers that don't
    //! warrant a `pub` API surface for integration tests. The pool's
    //! observable admission behaviour (priority-desc walk, stable
    //! tie-break) is pinned by `tests/spawn_pool_priority_admission.rs`;
    //! this module covers the *wiring* between `cupola.toml` and the
    //! pool's input — which would otherwise force `build_runners` to be
    //! `pub` for a single integration test.

    use super::*;
    use tempfile::TempDir;

    /// Pin the propagation `[[agent.runners]].priority` →
    /// `ConfiguredRunner.priority` through a real `Config::load`.
    /// Without this, a future rename of the TOML field or a missed
    /// pass-through inside `build_runners` would let the pool fall
    /// back to slice-order admission — the exact #174 regression.
    #[test]
    fn build_runners_forwards_priority_from_config() -> anyhow::Result<()> {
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
        let configured = build_runners(
            &cfg.agent.runners,
            &cfg.agent.permissions,
            PathBuf::from("/tmp/cupola-logs"),
            None,
        );

        assert_eq!(
            configured.len(),
            2,
            "both claude-code runners must round-trip through build_runners",
        );
        // `build_runners` preserves slice order; sorting is the pool's
        // job. What matters here is that each runner's `priority`
        // matches the declared value — that's the propagation #174
        // fixes.
        assert_eq!(configured[0].runner.id(), "low-priority-runner");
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
}
