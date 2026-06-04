//! `TestEnv` — the hermetic workspace each E2E scenario runs inside.
//!
//! The env owns:
//! - a `tempfile::TempDir` that holds the working git repo and the
//!   isolated `HOME`,
//! - the path to the `cupola` binary cargo built for this test crate
//!   (release if `cargo test --release`, debug otherwise),
//! - optionally, an `EphemeralRepo` cloned into the working dir.
//!
//! Dropping the env removes the tempdir; dropping the ephemeral repo
//! removes the GitHub side.
//!
//! Scenarios that need post-mortem access to daemon logs / sqlite /
//! worktrees on a failed run can call
//! [`TestEnv::arm_artifact_preservation`] up-front and
//! [`TestEnv::mark_success`] on the happy path; on Drop the env then
//! copies the tempdir contents to
//! `/tmp/cupola-e2e-failed-<label>-<unix_ts>/` so the operator can
//! inspect them after the harness has wiped the original.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, anyhow};
use tempfile::TempDir;

use super::repo::{EphemeralRepo, run_gh_with_retry};
use super::{E2eError, E2eResult};

pub struct TestEnv {
    tmp_dir: TempDir,
    work: PathBuf,
    home: PathBuf,
    cupola_bin: PathBuf,
    ephemeral_repo: Option<EphemeralRepo>,
    /// `Some(label)` means the env will copy its tempdir contents to
    /// `/tmp/cupola-e2e-failed-<label>-<ts>/` on Drop. Cleared by
    /// `mark_success()` on the happy path. See
    /// [`Self::arm_artifact_preservation`].
    preserve_artifacts_label: Option<String>,
}

impl TestEnv {
    /// Create an env with a local `git init` repo and an isolated
    /// HOME. Does not touch GitHub.
    pub fn local() -> E2eResult<Self> {
        let tmp = TempDir::new().context("failed to create tempdir")?;
        let work = tmp.path().join("work");
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&work).context("failed to create work dir")?;
        std::fs::create_dir_all(&home).context("failed to create home dir")?;

        git_init(&work)?;

        Ok(Self {
            tmp_dir: tmp,
            work,
            home,
            cupola_bin: cupola_bin_path(),
            ephemeral_repo: None,
            preserve_artifacts_label: None,
        })
    }

    /// Create an env with an ephemeral GitHub repo cloned into the
    /// working directory. Returns `Skip` when `gh` is not configured
    /// (see `prereqs`).
    ///
    /// When `CUPOLA_E2E_REUSE_REPO=<owner>/<name>:<seed_sha>` is set,
    /// the existing repo is reused (reset to its seed state) instead of
    /// creating a fresh one.
    pub fn with_ephemeral_repo() -> E2eResult<Self> {
        let tmp = TempDir::new().context("failed to create tempdir")?;
        let work_parent = tmp.path().join("clone_parent");
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&work_parent).context("failed to create clone parent")?;
        std::fs::create_dir_all(&home).context("failed to create home dir")?;

        let repo = match std::env::var("CUPOLA_E2E_REUSE_REPO").ok() {
            Some(full) => EphemeralRepo::reuse(&full)?,
            None => EphemeralRepo::create()?,
        };
        let work = work_parent.join(repo.name());

        let out = run_gh_with_retry(
            "gh repo clone",
            &["repo", "clone", &repo.full(), &work.display().to_string()],
        )?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh repo clone {}` exited {}; stderr=`{}`",
                repo.full(),
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }

        // Pin commit identity inside the clone so subsequent git
        // operations do not depend on the developer's global config.
        set_local_git_identity(&work)?;

        Ok(Self {
            tmp_dir: tmp,
            work,
            home,
            cupola_bin: cupola_bin_path(),
            ephemeral_repo: Some(repo),
            preserve_artifacts_label: None,
        })
    }

    pub fn work_dir(&self) -> &Path {
        &self.work
    }

    pub fn home_dir(&self) -> &Path {
        &self.home
    }

    pub fn cupola_bin(&self) -> &Path {
        &self.cupola_bin
    }

    pub fn ephemeral_repo(&self) -> Option<&EphemeralRepo> {
        self.ephemeral_repo.as_ref()
    }

    /// Preserve the ephemeral repo (if any) on drop. Call this in a
    /// failure branch when you want the operator to inspect the
    /// remote state via the GitHub UI.
    pub fn preserve_repo(&mut self) {
        if let Some(repo) = self.ephemeral_repo.as_mut() {
            repo.preserve();
        }
    }

    /// Arm automatic preservation of the env's tempdir contents on
    /// Drop. After this is called, the env's `Drop` impl copies the
    /// tempdir to `/tmp/cupola-e2e-failed-<label>-<unix_ts>/` unless
    /// the scenario calls [`Self::mark_success`] first.
    ///
    /// Use this at the top of a scenario that needs post-mortem
    /// access to daemon logs, the sqlite DB, and any worktrees the
    /// daemon produced — these all live inside the tempdir, which
    /// `TempDir::drop` otherwise wipes before the test harness
    /// prints the failure. Without this, scenarios driving the real
    /// `claude` CLI (S05+) leave the operator with only the
    /// stdout/stderr captured in the test runner — not enough to
    /// distinguish a hang inside `claude` from a hang inside cupola.
    pub fn arm_artifact_preservation(&mut self, label: impl Into<String>) {
        self.preserve_artifacts_label = Some(label.into());
    }

    /// Clear the preservation arm. Call this on the happy path so
    /// `Drop` does not copy a passing scenario's tempdir to `/tmp`.
    pub fn mark_success(&mut self) {
        self.preserve_artifacts_label = None;
    }

    /// Copy the env's tempdir contents to
    /// `/tmp/cupola-e2e-failed-<sanitized_label>-<unix_ts_nanos>/`.
    /// Returns the preserved path on success.
    ///
    /// Exposed for explicit calls; the `Drop` impl invokes this when
    /// preservation is armed and `mark_success` was not called.
    /// Symlinks (notably the `.claude` credential symlinks bound
    /// under the isolated HOME per §5.10) are skipped — they point
    /// outside the tempdir at the operator's real credentials and
    /// must not be copied into `/tmp`.
    ///
    /// `label` is sanitized (see [`sanitize_label_for_path`]) so a
    /// stray `/` or `..` cannot escape `/tmp`, and the suffix uses
    /// nanosecond resolution so back-to-back failures in the same
    /// scenario do not collide on the same directory name.
    pub fn preserve_local_artifacts(&self, label: &str) -> std::io::Result<PathBuf> {
        let ts_nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let safe_label = sanitize_label_for_path(label);
        let dest = PathBuf::from(format!("/tmp/cupola-e2e-failed-{safe_label}-{ts_nanos}"));
        copy_dir_recursive(self.tmp_dir.path(), &dest)?;
        eprintln!(
            "preserved E2E artifacts for `{label}` at {}",
            dest.display(),
        );
        Ok(dest)
    }

    /// Build a `cupola` command pre-configured with the env's working
    /// directory and isolated HOME. The caller appends arguments.
    ///
    /// Per `docs/testing/e2e-strategy.md §5.10`, the child must not
    /// inherit the operator's GitHub auth. HOME isolation handles the
    /// `~/.config/gh/hosts.yml` and keyring paths; explicit
    /// `env_remove` on `GH_TOKEN`/`GITHUB_TOKEN` covers the env-var
    /// path. Scenarios that need auth re-inject the token explicitly
    /// via `env.cupola().env("GITHUB_TOKEN", &token)`, or pass it via
    /// `DaemonOpts::github_token` for daemon-driven scenarios.
    pub fn cupola(&self) -> Command {
        let mut cmd = Command::new(&self.cupola_bin);
        cmd.current_dir(&self.work)
            .env_remove("CUPOLA_HOME")
            .env_remove("GH_TOKEN")
            .env_remove("GITHUB_TOKEN")
            .env("HOME", &self.home);
        cmd
    }

    /// Convenience: run `cupola <args>` to completion and capture
    /// stdout / stderr / exit code.
    pub fn run_cupola(&self, args: &[&str]) -> E2eResult<Output> {
        let out = self
            .cupola()
            .args(args)
            .output()
            .with_context(|| format!("failed to invoke `cupola {}`", args.join(" ")))?;
        Ok(out)
    }
}

/// Locate the `cupola` binary cargo produced for the calling test
/// crate. `CARGO_BIN_EXE_cupola` is set at compile time by cargo so
/// the resolution is profile-aware: a `cargo test --release` build
/// hands us the release binary automatically.
fn cupola_bin_path() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_cupola"))
}

fn git_init(at: &Path) -> E2eResult<()> {
    let out = Command::new("git")
        .args(["init", "--quiet"])
        .arg(at)
        .output()
        .context("failed to invoke `git init`")?;
    if !out.status.success() {
        return Err(E2eError::Fail(anyhow!(
            "`git init` exited {}; stderr=`{}`",
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stderr),
        )));
    }
    set_local_git_identity(at)?;
    // Modern `git init` already picks `main` on most installs; pin it
    // anyway so older `git` versions do not stick the new repo on
    // `master`, which several config defaults assume to be absent.
    //
    // `git branch -M main` on a brand-new repo with zero commits is a
    // no-op-or-success on git ≥2.30 (an unborn HEAD can be retargeted)
    // and exits non-zero with "fatal: invalid reference: main" on
    // older builds where the rename is rejected. The harness needs
    // `main` to exist so checking the exit code as a soft assertion
    // surfaces the mismatch loudly instead of letting a `master` repo
    // silently break downstream branch-name assertions.
    let rename = Command::new("git")
        .args(["-C", &at.display().to_string(), "branch", "-M", "main"])
        .output()
        .context("invoke `git branch -M main`")?;
    if !rename.status.success() {
        let stderr = String::from_utf8_lossy(&rename.stderr);
        // git ≥2.30 emits this when the repo has no commits yet but
        // already had `init.defaultBranch=main`. Benign: HEAD is
        // already on the right branch.
        if !stderr.contains("not a valid branch name") {
            eprintln!(
                "WARN: `git branch -M main` exited {:?}; downstream branch-name assertions \
                 may fail. stderr=`{stderr}`",
                rename.status.code(),
            );
        }
    }
    Ok(())
}

impl Drop for TestEnv {
    fn drop(&mut self) {
        if let Some(label) = self.preserve_artifacts_label.take()
            && let Err(e) = self.preserve_local_artifacts(&label)
        {
            // Best-effort: don't panic in Drop or the panic will mask
            // the original scenario failure with an unwind-from-Drop
            // double-fault.
            eprintln!("WARN: failed to preserve E2E artifacts for `{label}`: {e}");
        }
    }
}

/// Reduce an arbitrary scenario label to a single safe path component
/// for use in [`TestEnv::preserve_local_artifacts`]. Keeps ASCII
/// alphanumerics, `.`, `_`, and `-`; replaces everything else with
/// `_`. Strips leading dots so the result is never a hidden directory
/// and never resolves to `.` / `..` on its own. Empty inputs collapse
/// to `unlabeled` so the destination path is always well-formed.
///
/// Defense-in-depth: today's callers pass scenario-name string
/// literals (e.g. `"S05.init_and_design"`), but a future caller could
/// thread a dynamic value (issue title, branch name) into the label
/// and a path-separator-bearing input must not escape `/tmp`.
fn sanitize_label_for_path(label: &str) -> String {
    let mut out: String = label
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = out.trim_start_matches('.');
    if trimmed.len() != out.len() {
        out = trimmed.to_string();
    }
    if out.is_empty() {
        out = "unlabeled".to_string();
    }
    out
}

/// Recursive copy used by [`TestEnv::preserve_local_artifacts`].
/// Skips symlinks so the credential symlinks bound under the isolated
/// HOME (`~/.claude`, `~/.claude.json`) do not leak the operator's
/// real credentials into `/tmp`.
fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let to = dst.join(entry.file_name());
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            copy_dir_recursive(&entry.path(), &to)?;
        } else {
            std::fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

fn set_local_git_identity(at: &Path) -> E2eResult<()> {
    for (key, value) in [
        ("user.email", "e2e@cupola.local"),
        ("user.name", "cupola-e2e"),
    ] {
        let out = Command::new("git")
            .args(["-C", &at.display().to_string(), "config", key, value])
            .output()
            .with_context(|| format!("failed to set git config {key}"))?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`git config {key}` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }
    }
    Ok(())
}
