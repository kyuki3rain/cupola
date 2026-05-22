//! E2E test harness.
//!
//! This module is **not** a test target itself — cargo only discovers
//! `.rs` files placed directly under `tests/`. It is included from each
//! `tests/e2e_*.rs` scenario file via `mod e2e;`.
//!
//! See `docs/testing/e2e-strategy.md` for the strategy this harness
//! implements. The short version:
//!
//! - Each scenario is a `#[test] #[ignore]` function. Regular
//!   `cargo test` skips them; `cargo test -- --ignored` runs them.
//! - `devbox run -- e2e [--tag NAME]` wraps that invocation and maps
//!   `--tag init` to `cargo test --test e2e_init`.
//! - Scenarios that need GitHub create an ephemeral private repo via
//!   `gh` and delete it on drop.
//! - Scenarios that cannot run in the current environment (missing
//!   `gh`, missing scope, etc.) return `Skip` and the test passes
//!   with a `SKIP:` line on stderr.

// Each scenario binary (tests/e2e_<tag>.rs) pulls in the *whole* harness
// tree via `mod e2e;` but only calls a subset of its helpers. Without
// this allow, rustc warns about every harness item that some other
// binary uses but this one doesn't, which surfaces as a flood of
// `-D warnings` failures under `cargo clippy --all-targets`. The
// allow is harness-scoped — scenario files themselves don't inherit
// it, so accidental dead code at the scenario level still warns.
//
// When the reviewer flagged this as "blanket allow hides dead infra",
// the right response was to *delete* the genuinely-dead modules
// (`child.rs`, `clone_url`, `require_git`) rather than drop the
// allow — the per-binary churn is intrinsic to how cargo compiles
// shared test modules.
#![allow(dead_code)]

pub mod daemon;
pub mod driver;
pub mod env;
pub mod prereqs;
pub mod render;
pub mod repo;
pub mod sqlite;
pub mod wait;

/// Result type used by every E2E scenario and harness helper.
pub type E2eResult<T> = Result<T, E2eError>;

/// Boxed error newtype so scenarios can `?` over any failure type
/// while also distinguishing "skip" from "fail".
#[derive(Debug)]
pub enum E2eError {
    /// The harness or scenario hit an unrecoverable failure.
    Fail(anyhow::Error),
    /// The scenario cannot run in this environment (missing tool,
    /// missing scope, etc.). Scenarios should turn this into a
    /// `SKIP:` line and return `Ok(())`.
    Skip(String),
}

impl std::fmt::Display for E2eError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Fail(e) => write!(f, "{e:#}"),
            Self::Skip(reason) => write!(f, "SKIP: {reason}"),
        }
    }
}

impl std::error::Error for E2eError {}

impl From<anyhow::Error> for E2eError {
    fn from(e: anyhow::Error) -> Self {
        Self::Fail(e)
    }
}

impl From<std::io::Error> for E2eError {
    fn from(e: std::io::Error) -> Self {
        Self::Fail(anyhow::Error::from(e))
    }
}

/// Run a scenario body, turning `Skip` into a passing test with a
/// stderr breadcrumb and `Fail` into a normal test failure.
///
/// Use this at the top of every `#[test] #[ignore]` scenario:
///
/// ```ignore
/// #[test]
/// #[ignore = "E2E scenario; run via `devbox run -- e2e --tag init`"]
/// fn my_scenario() -> Result<(), Box<dyn std::error::Error>> {
///     e2e::run_scenario("my_scenario", || {
///         // … scenario body returning E2eResult<()> …
///         Ok(())
///     })
/// }
/// ```
pub fn run_scenario<F>(name: &str, body: F) -> Result<(), Box<dyn std::error::Error>>
where
    F: FnOnce() -> E2eResult<()>,
{
    match body() {
        Ok(()) => Ok(()),
        Err(E2eError::Skip(reason)) => {
            eprintln!("SKIP[{name}]: {reason}");
            Ok(())
        }
        Err(E2eError::Fail(e)) => Err(format!("{name} failed: {e:#}").into()),
    }
}

/// Map a captured `Output` to `E2eResult<()>` for the "exit must be
/// zero" shape that every scenario opens with. The label appears in
/// the failure message so cascading failures stay attributable.
pub fn ensure_success(out: &std::process::Output, label: &str) -> E2eResult<()> {
    if out.status.success() {
        return Ok(());
    }
    Err(E2eError::Fail(anyhow::anyhow!(
        "`{label}` exited {}; stdout=`{}` stderr=`{}`",
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    )))
}

/// Snapshot a file's bytes plus its `modified()` timestamp into a
/// hashable token. Scenarios that need a "file unchanged" assertion
/// compare two of these for equality (S02 does it across `cupola
/// doctor` for `.cupola/cupola.db`). The bytes catch content-level
/// changes; the mtime catches a "rewrite same content" path.
///
/// Equality semantics intentionally cover both the on-disk content
/// AND the last-write metadata so a same-content rewrite is still
/// flagged. Pulling in `sha2` for one 36 KiB sqlite file would be
/// overkill — direct byte comparison is fine at this scale.
pub fn file_snapshot(path: &std::path::Path) -> E2eResult<FileSnapshot> {
    let bytes = std::fs::read(path)
        .map_err(|e| anyhow::anyhow!("read {} for snapshot: {e}", path.display()))?;
    let meta = std::fs::metadata(path)
        .map_err(|e| anyhow::anyhow!("metadata {} for snapshot: {e}", path.display()))?;
    let modified = meta
        .modified()
        .map_err(|e| anyhow::anyhow!("mtime {} for snapshot: {e}", path.display()))?;
    Ok(FileSnapshot { bytes, modified })
}

#[derive(Debug, PartialEq, Eq)]
pub struct FileSnapshot {
    pub bytes: Vec<u8>,
    pub modified: std::time::SystemTime,
}
