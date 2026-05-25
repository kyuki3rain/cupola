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
use std::sync::Mutex;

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
    // Subprocess tests run without a TTY on stdin; the CLI handler
    // auto-implies `--non-interactive` in that case (matching the
    // documented default `off (prompts run when stdin is a TTY)` in
    // `docs/commands/init.md`), so Phase 2 is skipped and Phase 1
    // bootstrap runs unattended. Tests that need a fully filled
    // config write it themselves on top of this baseline.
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

/// `ProcessRunRepository` stub whose every method panics. Used by tests
/// that drive `execute_post_processing` for Push/CreatePr-only chains
/// where the reply-side write surface should never be reached. A
/// regression that misrouted a Push into the `ReplyAndResolveThread`
/// arm (or vice versa) surfaces as a panic here rather than a silent
/// no-op.
#[allow(dead_code)]
pub struct PanickingProcessRunRepo;

#[allow(dead_code)]
impl cupola::application::port::process_run_repository::ProcessRunRepository
    for PanickingProcessRunRepo
{
    fn insert_running(
        &self,
        _new: &cupola::domain::process_run::NewProcessRun,
    ) -> anyhow::Result<i64> {
        panic!("PanickingProcessRunRepo::insert_running must not be reached from this test");
    }

    fn set_pid(&self, _run_id: i64, _pid: u32) -> anyhow::Result<()> {
        panic!("PanickingProcessRunRepo::set_pid must not be reached from this test");
    }

    fn list_running(&self) -> anyhow::Result<Vec<cupola::domain::process_run::ProcessRun>> {
        panic!("PanickingProcessRunRepo::list_running must not be reached from this test");
    }

    fn mark_succeeded(
        &self,
        _run_id: i64,
        _parsed_output: &cupola::domain::process_run::ParsedOutput,
        _final_session_id: Option<&str>,
    ) -> anyhow::Result<()> {
        panic!("PanickingProcessRunRepo::mark_succeeded must not be reached from this test");
    }

    fn mark_failed(
        &self,
        _run_id: i64,
        _error_message: &str,
        _final_session_id: Option<&str>,
    ) -> anyhow::Result<()> {
        panic!("PanickingProcessRunRepo::mark_failed must not be reached from this test");
    }

    fn mark_stale(
        &self,
        _run_id: i64,
        _error_message: &str,
        _final_session_id: Option<&str>,
    ) -> anyhow::Result<()> {
        panic!("PanickingProcessRunRepo::mark_stale must not be reached from this test");
    }

    fn mark_pr_created(&self, _run_id: i64, _pr_number: u64) -> anyhow::Result<()> {
        panic!("PanickingProcessRunRepo::mark_pr_created must not be reached from this test");
    }

    fn append_delivered_thread_id(&self, _run_id: i64, _thread_id: &str) -> anyhow::Result<()> {
        panic!(
            "PanickingProcessRunRepo::append_delivered_thread_id must not be reached \
             from this test — the test is supposed to exercise a Push/CreatePr-only chain"
        );
    }

    fn consecutive_failures(
        &self,
        _issue_id: i64,
        _kind: cupola::domain::process_run::ProcessRunKind,
        _run_generation: u32,
    ) -> anyhow::Result<u32> {
        panic!("PanickingProcessRunRepo::consecutive_failures must not be reached from this test");
    }

    fn latest_per_kind_in_generation(
        &self,
        _issue_id: i64,
        _run_generation: u32,
    ) -> anyhow::Result<Vec<cupola::application::port::process_run_repository::RawProcessRow>> {
        panic!(
            "PanickingProcessRunRepo::latest_per_kind_in_generation must not be reached \
             from this test"
        );
    }
}

/// `ProcessRunRepository` stub that records `mark_pr_created` calls and
/// panics on every other surface. Used by tests that drive
/// `execute_post_processing` for a Push/CreatePr chain so the assertion
/// can inspect what Execute persisted without standing up a full
/// SQLite-backed repository.
#[allow(dead_code)]
pub struct RecordingPrProcessRunRepo {
    pub mark_pr_created_calls: Mutex<Vec<(i64, u64)>>,
}

#[allow(dead_code)]
impl RecordingPrProcessRunRepo {
    pub fn new() -> Self {
        Self {
            mark_pr_created_calls: Mutex::new(Vec::new()),
        }
    }

    pub fn mark_pr_created_calls(&self) -> Vec<(i64, u64)> {
        self.mark_pr_created_calls
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

#[allow(dead_code)]
impl cupola::application::port::process_run_repository::ProcessRunRepository
    for RecordingPrProcessRunRepo
{
    fn insert_running(
        &self,
        _new: &cupola::domain::process_run::NewProcessRun,
    ) -> anyhow::Result<i64> {
        panic!("RecordingPrProcessRunRepo::insert_running must not be reached from this test");
    }

    fn set_pid(&self, _run_id: i64, _pid: u32) -> anyhow::Result<()> {
        panic!("RecordingPrProcessRunRepo::set_pid must not be reached from this test");
    }

    fn list_running(&self) -> anyhow::Result<Vec<cupola::domain::process_run::ProcessRun>> {
        panic!("RecordingPrProcessRunRepo::list_running must not be reached from this test");
    }

    fn mark_succeeded(
        &self,
        _run_id: i64,
        _parsed_output: &cupola::domain::process_run::ParsedOutput,
        _final_session_id: Option<&str>,
    ) -> anyhow::Result<()> {
        panic!("RecordingPrProcessRunRepo::mark_succeeded must not be reached from this test");
    }

    fn mark_failed(
        &self,
        _run_id: i64,
        _error_message: &str,
        _final_session_id: Option<&str>,
    ) -> anyhow::Result<()> {
        panic!("RecordingPrProcessRunRepo::mark_failed must not be reached from this test");
    }

    fn mark_stale(
        &self,
        _run_id: i64,
        _error_message: &str,
        _final_session_id: Option<&str>,
    ) -> anyhow::Result<()> {
        panic!("RecordingPrProcessRunRepo::mark_stale must not be reached from this test");
    }

    fn mark_pr_created(&self, run_id: i64, pr_number: u64) -> anyhow::Result<()> {
        if let Ok(mut guard) = self.mark_pr_created_calls.lock() {
            guard.push((run_id, pr_number));
        }
        Ok(())
    }

    fn append_delivered_thread_id(&self, _run_id: i64, _thread_id: &str) -> anyhow::Result<()> {
        panic!(
            "RecordingPrProcessRunRepo::append_delivered_thread_id must not be reached \
             from this test — the test is supposed to exercise a Push/CreatePr-only chain"
        );
    }

    fn consecutive_failures(
        &self,
        _issue_id: i64,
        _kind: cupola::domain::process_run::ProcessRunKind,
        _run_generation: u32,
    ) -> anyhow::Result<u32> {
        panic!(
            "RecordingPrProcessRunRepo::consecutive_failures must not be reached from this test"
        );
    }

    fn latest_per_kind_in_generation(
        &self,
        _issue_id: i64,
        _run_generation: u32,
    ) -> anyhow::Result<Vec<cupola::application::port::process_run_repository::RawProcessRow>> {
        panic!(
            "RecordingPrProcessRunRepo::latest_per_kind_in_generation must not be reached \
             from this test"
        );
    }
}

/// `ProcessRunRepository` stub for tests that exercise Collect without
/// seeding any `process_runs` rows. `latest_per_kind_in_generation`
/// returns an empty `Vec` (matching the SQLite adapter's behaviour for
/// a never-admitted `(issue_id, run_generation)` pair), and
/// `consecutive_failures` returns `0` (the same "no failures observed"
/// answer the SQLite adapter returns for the same case). Every other
/// surface panics so a regression that drove a write through this stub
/// surfaces immediately rather than as a silent no-op.
#[allow(dead_code)]
pub struct EmptyProcessRunRepo;

#[allow(dead_code)]
impl cupola::application::port::process_run_repository::ProcessRunRepository
    for EmptyProcessRunRepo
{
    fn insert_running(
        &self,
        _new: &cupola::domain::process_run::NewProcessRun,
    ) -> anyhow::Result<i64> {
        panic!("EmptyProcessRunRepo::insert_running must not be reached from this test");
    }

    fn set_pid(&self, _run_id: i64, _pid: u32) -> anyhow::Result<()> {
        panic!("EmptyProcessRunRepo::set_pid must not be reached from this test");
    }

    fn list_running(&self) -> anyhow::Result<Vec<cupola::domain::process_run::ProcessRun>> {
        panic!("EmptyProcessRunRepo::list_running must not be reached from this test");
    }

    fn mark_succeeded(
        &self,
        _run_id: i64,
        _parsed_output: &cupola::domain::process_run::ParsedOutput,
        _final_session_id: Option<&str>,
    ) -> anyhow::Result<()> {
        panic!("EmptyProcessRunRepo::mark_succeeded must not be reached from this test");
    }

    fn mark_failed(
        &self,
        _run_id: i64,
        _error_message: &str,
        _final_session_id: Option<&str>,
    ) -> anyhow::Result<()> {
        panic!("EmptyProcessRunRepo::mark_failed must not be reached from this test");
    }

    fn mark_stale(
        &self,
        _run_id: i64,
        _error_message: &str,
        _final_session_id: Option<&str>,
    ) -> anyhow::Result<()> {
        panic!("EmptyProcessRunRepo::mark_stale must not be reached from this test");
    }

    fn mark_pr_created(&self, _run_id: i64, _pr_number: u64) -> anyhow::Result<()> {
        panic!("EmptyProcessRunRepo::mark_pr_created must not be reached from this test");
    }

    fn append_delivered_thread_id(&self, _run_id: i64, _thread_id: &str) -> anyhow::Result<()> {
        panic!(
            "EmptyProcessRunRepo::append_delivered_thread_id must not be reached from this test"
        );
    }

    fn consecutive_failures(
        &self,
        _issue_id: i64,
        _kind: cupola::domain::process_run::ProcessRunKind,
        _run_generation: u32,
    ) -> anyhow::Result<u32> {
        Ok(0)
    }

    fn latest_per_kind_in_generation(
        &self,
        _issue_id: i64,
        _run_generation: u32,
    ) -> anyhow::Result<Vec<cupola::application::port::process_run_repository::RawProcessRow>> {
        Ok(Vec::new())
    }
}
