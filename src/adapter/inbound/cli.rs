//! Inbound CLI adapter — translates argv into application use-case calls.
//!
//! Keeping argv parsing and exit-code translation out of `application::*`
//! preserves the dependency rule that application code is unaware of how it
//! is invoked.

use std::env;
use std::path::Path;
use std::process::ExitCode;

use clap::{Parser, Subcommand};

use crate::application::init::{self, InitError, InitOutcome, ItemStatus};
use crate::application::status::{self, ProcessState, StatusError, StatusReport};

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
    Init,
    /// Report daemon process state and per-issue workflow status (R-CMD.4).
    Status,
}

/// Parse argv from the current process and dispatch to the matching
/// subcommand handler. Returns the exit code the binary should exit with.
pub fn run() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Cmd::Init => run_init_from_cwd(),
        Cmd::Status => run_status_from_cwd(),
    }
}

fn run_init_from_cwd() -> ExitCode {
    let cwd = match env::current_dir() {
        Ok(p) => p,
        Err(err) => {
            eprintln!("error: failed to read current directory: {err}");
            return ExitCode::from(1);
        }
    };

    let Some(repo_root) = init::find_git_repo_root(&cwd) else {
        eprintln!(
            "error: not inside a git repository (no .git directory at or above {})",
            cwd.display()
        );
        return ExitCode::from(1);
    };

    match init::run(&repo_root) {
        Ok(outcome) => {
            print_outcome(&repo_root, &outcome);
            ExitCode::SUCCESS
        }
        Err(InitError::NotInGitRepo { start }) => {
            eprintln!(
                "error: not inside a git repository (no .git directory at or above {})",
                start.display()
            );
            ExitCode::from(1)
        }
        Err(InitError::DaemonRunning { pid_path }) => {
            eprintln!(
                "error: cupola daemon appears to be running ({}); run `cupola stop` first",
                pid_path.display()
            );
            ExitCode::from(3)
        }
        Err(other) => {
            eprintln!("error: {other}");
            ExitCode::from(1)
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
/// ```
///
/// The `assets:` line documented in the spec is intentionally omitted
/// until Claude Code asset installation lands in a follow-up slice.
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
}

fn file_verb(status: ItemStatus) -> &'static str {
    match status {
        ItemStatus::Created => "created",
        ItemStatus::Existed => "exists",
    }
}

fn dir_verb(status: ItemStatus) -> &'static str {
    // `ensured` covers both fresh-creation and already-present cases for
    // directories: the post-condition is "this directory exists", which
    // matches the spec's word choice in `docs/commands/init.md`.
    match status {
        ItemStatus::Created | ItemStatus::Existed => "ensured",
    }
}

fn relative(repo_root: &Path, path: &Path) -> String {
    let display = path.strip_prefix(repo_root).unwrap_or(path);
    display.display().to_string()
}

fn run_status_from_cwd() -> ExitCode {
    let cwd = match env::current_dir() {
        Ok(p) => p,
        Err(err) => {
            eprintln!("error: failed to read current directory: {err}");
            return ExitCode::from(1);
        }
    };

    // Reuse `init`'s repo-root walker so the two read-only commands behave
    // consistently when invoked from a subdirectory of the project.
    let Some(repo_root) = init::find_git_repo_root(&cwd) else {
        eprintln!(
            "error: not inside a git repository (no .git directory at or above {})",
            cwd.display()
        );
        return ExitCode::from(1);
    };

    match status::run(&repo_root) {
        Ok(report) => {
            print_status(&report);
            ExitCode::SUCCESS
        }
        Err(err @ (StatusError::ConfigMissing { .. } | StatusError::DatabaseMissing { .. })) => {
            eprintln!("error: {err}");
            ExitCode::from(1)
        }
    }
}

/// Render a [`StatusReport`] in the format documented in
/// `docs/commands/status.md`. The active-issue table is intentionally
/// stubbed to "No active issues." for T1.6 because no insertion path
/// exists yet — T2.5 introduces that wiring.
fn print_status(report: &StatusReport) {
    println!("{}", process_line(&report.process));
    println!();
    println!("No active issues.");
}

fn process_line(state: &ProcessState) -> &'static str {
    match state {
        ProcessState::NotRunning => "Process: not running",
    }
}
