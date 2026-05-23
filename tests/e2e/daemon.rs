//! Daemon supervisor for E2E scenarios.
//!
//! `cupola start` (no flags) is the daemon entry point: the parent
//! re-execs itself with `--daemon-child`, the child overwrites
//! `.cupola/cupola.pid` with its own pid, and the parent exits 0 once
//! that hand-off is observable. From a scenario's perspective this
//! means the supervisor only needs to:
//!
//! 1. Run `cupola start` to completion and assert it succeeded.
//! 2. Read the pid file once to capture the live child's pid.
//! 3. On teardown, call `cupola stop` (SIGTERM + ≤30 s grace +
//!    SIGKILL fallback per `cupola stop`'s own contract).
//! 4. As a `Drop` safety net, SIGKILL the pid directly and wipe the
//!    pid file if `cupola stop` was never called or failed.
//!
//! Per `docs/testing/e2e-strategy.md §5.8`, the supervisor never owns
//! a `std::process::Child` for the daemon — the daemon detaches via
//! `setsid()` and `Child::drop` would have no kill effect anyway.
//! Pid-file-driven supervision is the canonical pattern.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use anyhow::{Context, anyhow};

use super::E2eResult;
use super::env::TestEnv;

/// Options passed to `DaemonSupervisor::start`.
#[derive(Debug, Default)]
pub struct DaemonOpts {
    /// Override `cupola.toml`'s `polling_interval_secs` via the
    /// `--polling-interval-secs` CLI flag. Useful for E2E scenarios
    /// that want faster cycles than the production default.
    pub polling_interval_secs: Option<u64>,
    /// Override `cupola.toml`'s `log.level` via `--log-level`.
    pub log_level: Option<String>,
    /// Token injected as `GITHUB_TOKEN` on the daemon child.
    /// Required for scenarios that drive the real GitHub API.
    pub github_token: Option<String>,
    /// Directory prepended to the daemon's `PATH`. Used by S08 to
    /// inject `fake_claude_fail.sh` ahead of any real `claude` on
    /// the operator's PATH.
    pub path_prefix: Option<PathBuf>,
    /// Symlink the operator's `~/.claude/` into the daemon's
    /// isolated `HOME` so the real claude CLI can reach its
    /// credential store. Implements the §5.10 carve-out for
    /// claude-using scenarios.
    pub bind_claude_credentials: bool,
}

/// A live cupola daemon spawned by `cupola start`. Owns the pid for
/// shutdown; does NOT own a `std::process::Child` (the daemon
/// detaches).
#[derive(Debug)]
pub struct DaemonSupervisor {
    cupola_bin: PathBuf,
    work_dir: PathBuf,
    home: PathBuf,
    extra_env: Vec<(OsString, OsString)>,
    pid_path: PathBuf,
    pid: u32,
    /// Set once `cupola stop` returned 0. After that the supervisor's
    /// `Drop` is a no-op.
    stopped: bool,
}

impl DaemonSupervisor {
    /// Spawn the daemon for `env`. Blocks until the pid file is
    /// populated (the daemon's first observable signal of liveness).
    /// Returns `Fail` on any startup error so the scenario sees the
    /// real failure mode rather than a generic timeout.
    pub fn start(env: &TestEnv, opts: DaemonOpts) -> E2eResult<Self> {
        // Materialize the §5.10 credential carve-out before starting
        // the daemon so the runner can reach `~/.claude/` from inside
        // the isolated HOME. Idempotent — re-running a scenario keeps
        // the symlink in place.
        if opts.bind_claude_credentials {
            bind_claude_credentials(env.home_dir())?;
        }

        let pid_path = env.work_dir().join(".cupola").join("cupola.pid");

        let mut extra_env: Vec<(OsString, OsString)> = Vec::new();
        if let Some(t) = opts.github_token.as_ref() {
            extra_env.push(("GITHUB_TOKEN".into(), t.clone().into()));
        }
        if let Some(prefix) = opts.path_prefix.as_ref() {
            let cur = std::env::var_os("PATH").unwrap_or_default();
            let mut new_path = OsString::new();
            new_path.push(prefix);
            if !cur.is_empty() {
                new_path.push(":");
                new_path.push(&cur);
            }
            extra_env.push(("PATH".into(), new_path));
        }

        let mut cmd = env.cupola();
        for (k, v) in &extra_env {
            cmd.env(k, v);
        }
        cmd.arg("start");
        if let Some(s) = opts.polling_interval_secs {
            cmd.arg("--polling-interval-secs").arg(s.to_string());
        }
        if let Some(level) = opts.log_level.as_ref() {
            cmd.arg("--log-level").arg(level);
        }

        let out = cmd.output().context("failed to invoke `cupola start`")?;
        if !out.status.success() {
            return Err(anyhow!(
                "`cupola start` exited {}; stdout=`{}` stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr),
            )
            .into());
        }

        // `cupola start --daemon` (the no-flag default) blocks in the
        // parent until the child overwrites the pid file with its own
        // pid, so the file is guaranteed to be readable by the time
        // we get here. Short retry loop anyway in case the runner
        // observes the file mid-write (rare but cheap to harden).
        let pid = read_pid_with_retry(&pid_path, Duration::from_secs(2))
            .context("read .cupola/cupola.pid after `cupola start`")?;

        Ok(Self {
            cupola_bin: env.cupola_bin().to_path_buf(),
            work_dir: env.work_dir().to_path_buf(),
            home: env.home_dir().to_path_buf(),
            extra_env,
            pid_path,
            pid,
            stopped: false,
        })
    }

    /// Current daemon pid (set at startup; does not re-read the file).
    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Repo root the daemon is running against. Convenience for tests
    /// that want to read the daemon's DB.
    pub fn work_dir(&self) -> &Path {
        &self.work_dir
    }

    /// Drive the daemon down via `cupola stop`. Returns the captured
    /// `Output` so the caller can assert on it (S12 checks exit 0 +
    /// stdout wording).
    pub fn stop(&mut self) -> E2eResult<std::process::Output> {
        let mut cmd = Command::new(&self.cupola_bin);
        cmd.current_dir(&self.work_dir)
            .env_remove("CUPOLA_HOME")
            .env_remove("GH_TOKEN")
            .env_remove("GITHUB_TOKEN")
            .env("HOME", &self.home);
        for (k, v) in &self.extra_env {
            cmd.env(k, v);
        }
        cmd.arg("stop");
        let out = cmd.output().context("failed to invoke `cupola stop`")?;
        if out.status.success() {
            self.stopped = true;
        }
        Ok(out)
    }

    /// SIGKILL the daemon directly and wipe the pid file. Used by S13
    /// (orphan recovery): the test simulates a crash by hitting the
    /// recorded pid with SIGKILL, then `rm`'ing the pid file.
    ///
    /// Failure to signal is surfaced as `Fail` (rather than silently
    /// flipping `stopped = true`). The one benign case — the daemon
    /// has already exited and the pid is gone — collapses to
    /// `KillOutcome::AlreadyGone` and proceeds. Any other error
    /// (permission, `/bin/kill` missing, etc.) propagates: leaving a
    /// supervisor that thinks it's stopped while the daemon is still
    /// alive would cascade into confusing failures in later
    /// scenarios.
    pub fn kill_and_clear_pid(&mut self) -> E2eResult<()> {
        match signal_kill(self.pid) {
            Ok(KillOutcome::Signalled) | Ok(KillOutcome::AlreadyGone) => {}
            Err(e) => {
                return Err(anyhow!("SIGKILL pid {}: {e}", self.pid).into());
            }
        }
        // Brief wait so the next-start orphan-recovery sees a clean
        // pid-file absence rather than racing the kernel reaping.
        std::thread::sleep(Duration::from_millis(200));
        if self.pid_path.exists() {
            std::fs::remove_file(&self.pid_path)
                .with_context(|| format!("rm {}", self.pid_path.display()))?;
        }
        self.stopped = true;
        Ok(())
    }
}

impl Drop for DaemonSupervisor {
    fn drop(&mut self) {
        if self.stopped {
            return;
        }
        // Best-effort: try `cupola stop` for a clean teardown; if it
        // fails or hangs, fall through to SIGKILL so we don't leak
        // daemons across scenarios.
        let stop_attempt = self.stop();
        if matches!(&stop_attempt, Ok(out) if out.status.success()) {
            return;
        }
        let _ = signal_kill(self.pid);
        if self.pid_path.exists() {
            let _ = std::fs::remove_file(&self.pid_path);
        }
    }
}

/// Symlink the operator's real Claude credential surface into
/// `isolated_home` so the spawned claude CLI can locate its
/// credential store. Required per `docs/testing/e2e-strategy.md
/// §5.10` for any scenario that runs real claude under the
/// harness's HOME isolation.
///
/// Three artifacts make up the credential surface for Claude CLI
/// 2.x (verified empirically against 2.1.123 on macOS):
///
/// 1. `~/.claude/` — the directory holding plugins, backups, etc.
/// 2. `~/.claude.json` — OAuth account metadata (account UUID,
///    org info). Without this file the CLI cannot identify which
///    Keychain entry to read.
/// 3. `~/Library/Keychains/` *(macOS only)* — the user's login
///    keychain, which holds the `"Claude Code-credentials"` entry
///    where the OAuth access/refresh tokens live. macOS resolves
///    the login keychain via `$HOME/Library/Keychains/login.keychain-db`,
///    so HOME isolation alone hides it. Without this symlink the
///    CLI emits the JSON result `"Not logged in · Please run
///    /login"` with `is_error: true` and exits non-zero — three
///    consecutive Design failures then walk the issue to `Paused`
///    and the polling assertion times out.
///
/// No-op for items already in place so re-running a scenario
/// remains idempotent. Errors when any required real artifact is
/// missing — the developer hasn't run `claude login` yet.
pub fn bind_claude_credentials(isolated_home: &Path) -> E2eResult<()> {
    let real_home = dirs_home()?;

    let dir_src = real_home.join(".claude");
    if !dir_src.exists() {
        return Err(anyhow!(
            "no `{}` directory; run `claude login` before invoking claude-using E2E scenarios",
            dir_src.display(),
        )
        .into());
    }
    let dir_dst = isolated_home.join(".claude");
    if !dir_dst.exists() {
        std::os::unix::fs::symlink(&dir_src, &dir_dst)
            .with_context(|| format!("symlink {} -> {}", dir_dst.display(), dir_src.display()))?;
    }

    let json_src = real_home.join(".claude.json");
    if !json_src.exists() {
        return Err(anyhow!(
            "no `{}` file; the Claude CLI needs its auth-config JSON in HOME — re-run \
             `claude login` from your real shell",
            json_src.display(),
        )
        .into());
    }
    let json_dst = isolated_home.join(".claude.json");
    if !json_dst.exists() {
        std::os::unix::fs::symlink(&json_src, &json_dst)
            .with_context(|| format!("symlink {} -> {}", json_dst.display(), json_src.display()))?;
    }

    #[cfg(target_os = "macos")]
    bind_macos_keychain(&real_home, isolated_home)?;

    Ok(())
}

/// Symlink the macOS login keychain into `isolated_home` so the
/// spawned claude CLI can read the `"Claude Code-credentials"`
/// entry that holds its OAuth tokens. See `bind_claude_credentials`
/// for context.
#[cfg(target_os = "macos")]
fn bind_macos_keychain(real_home: &Path, isolated_home: &Path) -> E2eResult<()> {
    let kc_src = real_home.join("Library").join("Keychains");
    if !kc_src.exists() {
        return Err(anyhow!(
            "no `{}` directory; macOS Keychain is required for Claude CLI 2.x OAuth tokens",
            kc_src.display(),
        )
        .into());
    }
    let library_dst = isolated_home.join("Library");
    if !library_dst.exists() {
        std::fs::create_dir_all(&library_dst)
            .with_context(|| format!("create {}", library_dst.display()))?;
    }
    let kc_dst = library_dst.join("Keychains");
    if !kc_dst.exists() {
        std::os::unix::fs::symlink(&kc_src, &kc_dst)
            .with_context(|| format!("symlink {} -> {}", kc_dst.display(), kc_src.display()))?;
    }
    Ok(())
}

fn dirs_home() -> E2eResult<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("HOME env var not set in the test harness").into())
}

/// Resolve a GitHub token via `gh auth token`. Used by daemon
/// scenarios that need to inject `GITHUB_TOKEN` into the cupola
/// child's env (HOME isolation otherwise hides the developer's
/// keyring-stored credential).
pub fn gh_auth_token() -> E2eResult<String> {
    let out = Command::new("gh")
        .args(["auth", "token"])
        .output()
        .context("`gh auth token` failed to invoke")?;
    if !out.status.success() {
        return Err(anyhow!(
            "`gh auth token` exited {}; stderr=`{}`",
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stderr),
        )
        .into());
    }
    let token = String::from_utf8(out.stdout)
        .context("`gh auth token` produced non-utf8")?
        .trim()
        .to_string();
    if token.is_empty() {
        return Err(anyhow!("`gh auth token` returned an empty string").into());
    }
    Ok(token)
}

fn read_pid_with_retry(path: &Path, deadline: Duration) -> E2eResult<u32> {
    let start = Instant::now();
    loop {
        if let Ok(body) = std::fs::read_to_string(path)
            && let Some(pid) = parse_pid_line(&body)
        {
            return Ok(pid);
        }
        if start.elapsed() >= deadline {
            let body = std::fs::read_to_string(path).unwrap_or_default();
            return Err(anyhow!(
                "could not parse pid from {} within {:?}; body=`{}`",
                path.display(),
                deadline,
                body,
            )
            .into());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn parse_pid_line(body: &str) -> Option<u32> {
    // Pid file shape per src/application/start.rs: first line is the
    // pid (number), subsequent lines carry mode metadata. We only
    // care about the pid.
    body.lines().next()?.trim().parse::<u32>().ok()
}

/// Outcome of attempting to SIGKILL the daemon's recorded pid.
/// `AlreadyGone` is the benign "the process exited between the test's
/// observation and the kill" case — the supervisor's caller should
/// proceed as if SIGKILL succeeded.
#[derive(Debug, PartialEq, Eq)]
pub enum KillOutcome {
    Signalled,
    AlreadyGone,
}

/// SIGKILL `pid` via the `/bin/kill` CLI. Shelling out avoids pulling
/// `libc` (or `nix`) into the dev-dependency set just for one signal —
/// the dev-deps stay aligned with the production crate's `nix`-under-
/// `cfg(unix)` policy.
///
/// Stderr is inspected to distinguish "process already gone" (BSD /
/// GNU `kill` both emit `No such process`) from real failures
/// (`Operation not permitted`, missing `kill`, etc.). The "already
/// gone" path is benign so callers can collapse it; everything else
/// propagates as `io::Error`.
fn signal_kill(pid: u32) -> std::io::Result<KillOutcome> {
    let out = Command::new("kill")
        .args(["-KILL", &pid.to_string()])
        .output()?;
    if out.status.success() {
        return Ok(KillOutcome::Signalled);
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.contains("No such process") {
        return Ok(KillOutcome::AlreadyGone);
    }
    Err(std::io::Error::other(format!(
        "`kill -KILL {pid}` exited {:?}; stderr=`{}`",
        out.status.code(),
        stderr.trim(),
    )))
}
