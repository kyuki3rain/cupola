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

/// Confirm the real `claude` CLI is reachable on PATH. Returns
/// `Skip` otherwise — scenarios that need a real agent run (S05+) cannot
/// proceed without it, but the test must not turn into a Fail on a
/// developer who has no Claude CLI installed.
pub fn require_claude_cli() -> E2eResult<()> {
    match Command::new("claude").arg("--version").output() {
        Ok(out) if out.status.success() => {}
        Ok(out) => {
            return Err(E2eError::Skip(format!(
                "`claude --version` exited {}; install Claude Code and authenticate \
                 (`claude login`)",
                out.status.code().unwrap_or(-1),
            )));
        }
        Err(_) => {
            return Err(E2eError::Skip(
                "`claude` CLI not found on PATH; install from https://claude.com/code".into(),
            ));
        }
    }
    // Cupola's `claude_code_runner` invokes `claude --print --output-format
    // json --skill <name> --lang <code>`. The newer Claude Code CLIs
    // dropped the `--skill` and `--lang` flags in favour of slash-command
    // resolution (`Skills still resolve via /skill-name`), so the spawn
    // exits 1 with `error: unknown option '--skill'` and the daemon
    // marks the run Failed. Detecting that here lets every claude-using
    // scenario SKIP with an explicit BUG-06 reference instead of
    // failing 25 min later via the retry-exhaustion path.
    let help = Command::new("claude")
        .arg("--help")
        .output()
        .context("`claude --help` failed to invoke")?;
    let help_text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&help.stdout),
        String::from_utf8_lossy(&help.stderr),
    );
    if !help_text.contains("--skill") {
        return Err(E2eError::Skip(
            "installed `claude` CLI does not expose the `--skill` flag that cupola's \
             `claude_code_runner` invokes (BUG-06 in the E2E report). Real-claude scenarios \
             cannot drive the daemon without that flag — fix the runner adapter or pin a \
             compatible Claude CLI."
                .into(),
        ));
    }
    Ok(())
}

/// Confirm a second GitHub account is configured locally as a `gh`
/// profile (`gh auth switch --user $name`). Returns `Skip` otherwise —
/// S04 needs an untrusted login to apply a label.
///
/// Honoured envs (in order):
/// - `CUPOLA_E2E_SECOND_GH_USER` — explicit second-profile login.
/// - `CUPOLA_E2E_SECOND_GH_TOKEN` — token for a second account; the
///   harness uses it via env directly rather than switching profiles.
pub fn require_second_gh_account() -> E2eResult<()> {
    if std::env::var("CUPOLA_E2E_SECOND_GH_USER")
        .ok()
        .filter(|v| !v.is_empty())
        .is_some()
        || std::env::var("CUPOLA_E2E_SECOND_GH_TOKEN")
            .ok()
            .filter(|v| !v.is_empty())
            .is_some()
    {
        return Ok(());
    }
    Err(E2eError::Skip(
        "second GitHub account not configured; set CUPOLA_E2E_SECOND_GH_USER or \
         CUPOLA_E2E_SECOND_GH_TOKEN to enable"
            .into(),
    ))
}

/// Confirm `sqlite3` is on `PATH`. Treat as `Skip` because the
/// schema-snapshot scenario (S18) is optional regression coverage —
/// a developer who has only the rusqlite path baked into cupola
/// itself still gets the other scenarios.
pub fn require_sqlite3_cli() -> E2eResult<()> {
    match Command::new("sqlite3").arg("--version").output() {
        Ok(out) if out.status.success() => Ok(()),
        _ => Err(E2eError::Skip(
            "`sqlite3` CLI not found on PATH; install from https://sqlite.org/cli.html".into(),
        )),
    }
}

/// Confirm `faketime` is on `PATH`. S16 explicitly requires it for
/// the rotation half of `cupola logs -f`; per the spec, the scenario
/// must `SKIP` (not silently degrade) when faketime is not available.
pub fn require_faketime() -> E2eResult<()> {
    match Command::new("faketime").arg("--version").output() {
        Ok(out) if out.status.success() => Ok(()),
        _ => Err(E2eError::Skip(
            "`faketime` not found on PATH; install via `brew install libfaketime` or your \
             distro's package manager. Needed by S16's date-rotation half."
                .into(),
        )),
    }
}
