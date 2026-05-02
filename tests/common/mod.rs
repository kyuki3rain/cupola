//! Helpers shared across the CLI integration test files.
//!
//! Each `tests/*.rs` file is its own crate, so without a shared `mod common`
//! every test file ends up reinventing the same `cupola_bin` / `git_init`
//! plumbing. Centralising it here keeps test setup consistent as new
//! subcommands grow integration coverage.
//!
//! Conventions:
//! - functions that bootstrap a temp directory return [`TestResult`] so
//!   callers can use `?` from `#[test]` bodies that return the same type.
//! - command runners return `std::io::Result<Output>` so callers can decide
//!   whether a non-zero exit is expected for the case under test.
//!
//! `#[allow(dead_code)]` is set per-item: each individual test crate only
//! pulls in a subset of these helpers, and we don't want unused-warning
//! noise in crates that legitimately use only one or two of them.

use std::path::Path;
use std::process::{Command, Output};

use tempfile::TempDir;

pub type TestResult = Result<(), Box<dyn std::error::Error>>;

#[allow(dead_code)]
pub fn cupola_bin() -> &'static str {
    env!("CARGO_BIN_EXE_cupola")
}

#[allow(dead_code)]
pub fn run_cmd(repo: &Path, args: &[&str]) -> std::io::Result<Output> {
    Command::new(cupola_bin())
        .args(args)
        .current_dir(repo)
        .output()
}

#[allow(dead_code)]
pub fn git_init(repo: &Path) -> TestResult {
    let status = Command::new("git")
        .arg("init")
        .arg("--quiet")
        .arg(repo)
        .status()?;
    if !status.success() {
        return Err(format!("git init failed: {status}").into());
    }
    Ok(())
}

/// Create a temp directory, `git init` it, and run `cupola init` so the
/// caller starts from a fully bootstrapped repo. Use this when the test
/// only cares about post-init behaviour (e.g. `cupola status`); reach for
/// the lower-level helpers when the test needs to simulate an unbootstrapped
/// or partially-bootstrapped repo.
#[allow(dead_code)]
pub fn init_repo() -> Result<TempDir, Box<dyn std::error::Error>> {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;
    let init = run_cmd(tmp.path(), &["init"])?;
    if !init.status.success() {
        return Err(format!(
            "cupola init failed: stderr={}",
            String::from_utf8_lossy(&init.stderr),
        )
        .into());
    }
    Ok(tmp)
}
