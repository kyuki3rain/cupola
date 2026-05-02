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
}

/// Parse argv from the current process and dispatch to the matching
/// subcommand handler. Returns the exit code the binary should exit with.
pub fn run() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Cmd::Init => run_init_from_cwd(),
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

fn print_outcome(repo_root: &Path, outcome: &InitOutcome) {
    println!(
        "  database:   initialized {}",
        relative(repo_root, &outcome.database_path)
    );
    println!(
        "  config:     {} {}",
        verb_for_file(outcome.config_status),
        relative(repo_root, &outcome.config_path),
    );
    println!(
        "  .gitignore: {} {}",
        verb_for_file(outcome.gitignore_status),
        relative(repo_root, &outcome.gitignore_path),
    );
    println!(
        "  specs:      {} {}",
        verb_for_dir(outcome.specs_status),
        relative(repo_root, &outcome.specs_path),
    );
}

fn verb_for_file(status: ItemStatus) -> &'static str {
    match status {
        ItemStatus::Created => "created",
        ItemStatus::Existed => "exists ",
    }
}

fn verb_for_dir(status: ItemStatus) -> &'static str {
    match status {
        ItemStatus::Created => "created",
        ItemStatus::Existed => "ensured",
    }
}

fn relative(repo_root: &Path, path: &Path) -> String {
    let display = path.strip_prefix(repo_root).unwrap_or(path);
    format!("({})", display.display())
}
