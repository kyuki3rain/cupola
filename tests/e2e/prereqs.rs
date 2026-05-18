//! Preflight checks for E2E scenarios.
//!
//! Each check returns `Ok(())` when satisfied, `Err(E2eError::Skip)`
//! when the scenario should be skipped, and `Err(E2eError::Fail)`
//! only for genuinely broken environments (e.g. `gh` exits non-zero
//! for a reason other than auth state).

use std::process::Command;

use anyhow::{Context, anyhow};

use super::{E2eError, E2eResult};

/// Confirm `gh` is on `PATH` and the user is authenticated.
/// Returns `Skip` otherwise so a solo developer without `gh` set up
/// is not blocked by E2E tests in unrelated PRs.
pub fn require_gh_authenticated() -> E2eResult<()> {
    if Command::new("gh").arg("--version").output().is_err() {
        return Err(E2eError::Skip(
            "`gh` CLI not found on PATH; install from https://cli.github.com/".into(),
        ));
    }

    let status = Command::new("gh")
        .args(["auth", "status"])
        .output()
        .context("failed to invoke `gh auth status`")?;

    if !status.status.success() {
        return Err(E2eError::Skip(format!(
            "`gh auth status` exited {}; run `gh auth login --scopes 'repo,workflow,delete_repo'`",
            status.status.code().unwrap_or(-1),
        )));
    }

    Ok(())
}

/// Confirm the active `gh` token has the `delete_repo` scope so the
/// runner can drop ephemeral repos on success. Without it, repos
/// would leak after every E2E session.
pub fn require_delete_repo_scope() -> E2eResult<()> {
    let out = Command::new("gh")
        .args(["auth", "status"])
        .output()
        .context("failed to invoke `gh auth status`")?;

    // `gh auth status` writes its detailed report to stderr; tolerate
    // both streams across gh versions.
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );

    if combined.contains("delete_repo") {
        Ok(())
    } else {
        Err(E2eError::Skip(
            "active `gh` token is missing the `delete_repo` scope; \
             run `gh auth refresh -h github.com -s delete_repo`"
                .into(),
        ))
    }
}

/// Resolve the GitHub login the ephemeral repo will be owned by.
/// Honours `CUPOLA_E2E_OWNER` when set so CI / shared accounts can
/// pin a specific owner.
pub fn resolve_owner() -> E2eResult<String> {
    if let Ok(forced) = std::env::var("CUPOLA_E2E_OWNER")
        && !forced.is_empty()
    {
        return Ok(forced);
    }

    let out = Command::new("gh")
        .args(["api", "user", "--jq", ".login"])
        .output()
        .context("failed to invoke `gh api user`")?;

    if !out.status.success() {
        return Err(E2eError::Fail(anyhow!(
            "`gh api user` exited {}; stderr=`{}`",
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stderr),
        )));
    }

    let login = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if login.is_empty() {
        return Err(E2eError::Fail(anyhow!(
            "`gh api user` returned an empty login"
        )));
    }
    Ok(login)
}

/// Confirm `git` is on `PATH`. Treat absence as `Fail` rather than
/// `Skip` — every harness operation needs git, and the devbox shell
/// guarantees it.
pub fn require_git() -> E2eResult<()> {
    Command::new("git")
        .arg("--version")
        .output()
        .context("`git` not found on PATH")?;
    Ok(())
}
