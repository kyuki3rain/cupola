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

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use anyhow::{Context, anyhow};
use tempfile::TempDir;

use super::{E2eError, E2eResult, repo::EphemeralRepo};

pub struct TestEnv {
    _tmp: TempDir,
    work: PathBuf,
    home: PathBuf,
    cupola_bin: PathBuf,
    ephemeral_repo: Option<EphemeralRepo>,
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
            _tmp: tmp,
            work,
            home,
            cupola_bin: cupola_bin_path(),
            ephemeral_repo: None,
        })
    }

    /// Create an env with an ephemeral GitHub repo cloned into the
    /// working directory. Returns `Skip` when `gh` is not configured
    /// (see `prereqs`).
    pub fn with_ephemeral_repo() -> E2eResult<Self> {
        let tmp = TempDir::new().context("failed to create tempdir")?;
        let work_parent = tmp.path().join("clone_parent");
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&work_parent).context("failed to create clone parent")?;
        std::fs::create_dir_all(&home).context("failed to create home dir")?;

        let repo = EphemeralRepo::create()?;
        let work = work_parent.join(repo.name());

        let out = Command::new("gh")
            .args(["repo", "clone", &repo.full(), &work.display().to_string()])
            .output()
            .context("failed to invoke `gh repo clone`")?;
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
            _tmp: tmp,
            work,
            home,
            cupola_bin: cupola_bin_path(),
            ephemeral_repo: Some(repo),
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

    /// Build a `cupola` command pre-configured with the env's working
    /// directory and isolated HOME. The caller appends arguments.
    pub fn cupola(&self) -> Command {
        let mut cmd = Command::new(&self.cupola_bin);
        cmd.current_dir(&self.work)
            .env_remove("CUPOLA_HOME")
            // Isolate HOME so `gh-token` / `~/.config/gh/hosts.yml`
            // lookups inside cupola do not pick up the developer's
            // real auth — scenarios that need GitHub auth set
            // GITHUB_TOKEN explicitly.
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
    let _ = Command::new("git")
        .args(["-C", &at.display().to_string(), "branch", "-M", "main"])
        .output();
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
