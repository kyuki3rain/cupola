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

#![allow(dead_code)]

pub mod child;
pub mod env;
pub mod prereqs;
pub mod repo;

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
