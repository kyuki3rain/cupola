//! `git` CLI adapter for [`crate::application::port::git_worktree::GitWorktree`].
//!
//! This adapter shells out to the host `git` binary rather than linking a
//! native library. The trade-off is intentional: every developer machine
//! and CI runner already has `git` available, the workflow only needs a
//! handful of well-defined porcelain commands, and shelling out lets us
//! match the exact behaviour an operator would see on the command line.
//!
//! Runtime safety properties carried forward from the legacy
//! reference adapter, per `AGENTS.md`'s "Notes for Future Work":
//!
//! - **stdout/stderr drain.** Stderr is captured into a background thread
//!   so the child can never block on a full pipe buffer. Without this a
//!   chatty `git` invocation could hang indefinitely while waiting for the
//!   parent to read.
//! - **Subprocess timeout + cleanup.** Every command has a hard deadline;
//!   if the deadline elapses the child is killed and reaped so we never
//!   leak orphan `git` processes into the daemon's process tree.
//!
//! - **Non-interactive child.** Stdin is closed (`Stdio::null()`) and
//!   `GIT_TERMINAL_PROMPT=0` is exported so `git` cannot block waiting for
//!   credentials or a tty prompt in the daemon context. A failure surfaces
//!   immediately as a non-zero exit instead of silently consuming the
//!   subprocess timeout budget.
//!
//! Other safety items from the same note (environment allowlisting,
//! `env_clear`) are not strictly required for `git worktree add` /
//! `git checkout -b`, but the structure here leaves room to add them in a
//! future slice without reshaping the call sites.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow};

use crate::application::port::git_worktree::{GitWorktree, MergeConflictError};

/// Default upper bound on a single `git` invocation. Worktree creation
/// against a clean local checkout completes in well under a second; the
/// 60-second cap is generous on purpose so a one-off slow disk does not
/// trip the timeout while a genuinely hung child is still killed promptly.
const DEFAULT_SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(60);

/// Polling interval used by [`GitCli::run_git_raw`] when waiting for the
/// child to exit. Short enough to react to fast commands; long enough that
/// the busy-wait does not dominate a CPU.
const POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Adapter that runs `git` subcommands as child processes, scoped to a
/// repository root so use cases pass plain feature names instead of full
/// paths.
#[derive(Clone)]
pub struct GitCli {
    repo_root: PathBuf,
    subprocess_timeout: Duration,
}

impl GitCli {
    /// Build a `GitCli` rooted at `repo_root`. The path must already point
    /// at the directory containing `.git`; this constructor does not
    /// validate that, since the integration tests deliberately exercise
    /// fresh repositories where the layout is known.
    pub fn new(repo_root: impl Into<PathBuf>) -> Self {
        Self {
            repo_root: repo_root.into(),
            subprocess_timeout: DEFAULT_SUBPROCESS_TIMEOUT,
        }
    }

    /// Override the default per-command timeout. Mainly useful for tests
    /// that intentionally slow `git` down or for operators tuning a CI
    /// environment.
    pub fn with_subprocess_timeout(mut self, timeout: Duration) -> Self {
        self.subprocess_timeout = timeout;
        self
    }

    /// Spawn `git args...` in `dir`, drain stderr in a background thread,
    /// and either return `(exit_code, stderr)` or kill+reap the child if
    /// the per-command deadline elapses. Stdout is suppressed because none
    /// of the workflows here parse it.
    fn run_git_raw(&self, dir: &Path, args: &[&str]) -> Result<(Option<i32>, String)> {
        let mut child = Command::new("git")
            .args(args)
            .current_dir(dir)
            // Close stdin and disable git's terminal prompts so an
            // unexpected credential/tty prompt fails immediately instead of
            // hanging until the per-command timeout.
            .stdin(std::process::Stdio::null())
            .env("GIT_TERMINAL_PROMPT", "0")
            .stderr(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .with_context(|| format!("failed to spawn git {}", args.join(" ")))?;

        // Drain stderr off-thread so the child cannot block on a full pipe
        // buffer; if it could, the timeout below would fire on what is
        // really our own back-pressure rather than on a genuine hang.
        let stderr_handle = child.stderr.take().map(|mut s| {
            std::thread::spawn(move || {
                let mut buf = String::new();
                let _ = s.read_to_string(&mut buf);
                buf
            })
        });

        let deadline = Instant::now() + self.subprocess_timeout;

        let poll_result = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status.code()),
                Ok(None) => {
                    if Instant::now() >= deadline {
                        // Best-effort cleanup: kill + wait so we do not leak
                        // a zombie. Errors here are intentionally ignored
                        // because we are already on the failure path.
                        let _ = child.kill();
                        let _ = child.wait();
                        break Err(anyhow!(
                            "git {} timed out after {:?}",
                            args.join(" "),
                            self.subprocess_timeout
                        ));
                    }
                    std::thread::sleep(POLL_INTERVAL);
                }
                Err(e) => {
                    break Err(anyhow::Error::from(e)
                        .context(format!("failed to wait for git {}", args.join(" "))));
                }
            }
        };

        let stderr = stderr_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();

        poll_result.map(|exit_code| (exit_code, stderr))
    }

    /// Run `git args...` against `dir`, mapping any non-zero exit (or a
    /// signal-induced termination) into a single `anyhow::Error` carrying
    /// the working directory and trimmed stderr so callers can log it
    /// verbatim without re-formatting. Signal termination is reported
    /// distinctly from a normal non-zero exit so operators can tell
    /// "git rejected this" apart from "git was killed".
    fn run_git_in(&self, dir: &Path, args: &[&str]) -> Result<()> {
        let (exit_code, stderr) = self.run_git_raw(dir, args)?;
        let stderr = stderr.trim();
        match exit_code {
            Some(0) => Ok(()),
            Some(code) => Err(anyhow!(
                "git {} (in {}) exited with status {code}: {stderr}",
                args.join(" "),
                dir.display(),
            )),
            None => Err(anyhow!(
                "git {} (in {}) was terminated by signal: {stderr}",
                args.join(" "),
                dir.display(),
            )),
        }
    }
}

impl GitWorktree for GitCli {
    fn fetch(&self) -> Result<()> {
        // `git fetch origin` run at the repo root: refreshes every
        // remote-tracking ref under `refs/remotes/origin/` so a
        // subsequent `git worktree add -b {b} {p} origin/main` resolves
        // against the latest published tip rather than a stale local
        // `main` (issue #253). `--prune` is intentionally omitted —
        // workspace init only needs `origin/main` to be current, and a
        // prune side effect on every cycle would surprise an operator
        // who is using the same repo interactively.
        //
        // The remote is hard-coded to `origin`; the cupola init flow
        // is the only path that creates the remote, so there is
        // exactly one valid name in the MVP. Same rationale as
        // `push`'s hard-coded `origin`.
        let repo_root = self.repo_root.clone();
        self.run_git_in(&repo_root, &["fetch", "origin"])
            .with_context(|| format!("failed to fetch origin in {}", self.repo_root.display(),))
    }

    fn merge(&self, worktree_path: &Path, branch: &str) -> Result<()> {
        // Reject the `origin/` prefix up-front. The caller contract is
        // a plain branch name; this adapter prepends `origin/`.
        // Passing a pre-prefixed `origin/main` would run
        // `git merge origin/origin/main`, which fails with exit code
        // 1 — the same code as a real merge conflict — and would
        // surface as a spurious `MergeConflictError` in the
        // fixing-spawn path (legacy issue #248 regression).
        //
        // We deliberately do **not** broaden the check to every
        // possible remote prefix (`upstream/`, `fork/`, etc.). Cupola
        // hard-codes `origin` as the only valid remote (see
        // `fetch` / `push` / `delete_remote_branch` above), so a
        // misuse via any other prefix would either resolve to a
        // remote that does not exist (exit code 128, classified as a
        // fatal error not a conflict) or, if the operator
        // hand-configured an extra remote, behave as the operator
        // explicitly asked. The narrow check is what defeats the
        // documented `origin/origin/...` footgun without entangling
        // the adapter with arbitrary multi-remote semantics.
        if branch.starts_with("origin/") {
            return Err(anyhow!(
                "GitWorktree::merge expects a plain branch name, got {branch:?} \
                 (callers must not include the 'origin/' prefix)",
            ));
        }

        let remote_branch = format!("origin/{branch}");
        // Use `run_git_raw` (not `run_git_in`) so we can pattern-match
        // on the exit code. `run_git_in` collapses any non-zero exit
        // into one `anyhow::Error`, which would erase the
        // conflict-vs-fatal distinction the caller needs.
        let (exit_code, stderr) = self
            .run_git_raw(worktree_path, &["merge", "--no-edit", &remote_branch])
            .with_context(|| {
                format!(
                    "failed to spawn git merge {remote_branch} in {}",
                    worktree_path.display(),
                )
            })?;
        match exit_code {
            Some(0) => Ok(()),
            // Exit 1 is git's documented "merge conflict" code. Surface
            // it as the typed sentinel so the fix-spawn path can
            // downcast and treat it as "leave markers, delegate to
            // the agent" without conflating it with fatal failures.
            Some(1) => Err(anyhow::Error::from(MergeConflictError)),
            Some(code) => Err(anyhow!(
                "git merge {remote_branch} (in {}) exited with status {code}: {}",
                worktree_path.display(),
                stderr.trim(),
            )),
            None => Err(anyhow!(
                "git merge {remote_branch} (in {}) was terminated by signal: {}",
                worktree_path.display(),
                stderr.trim(),
            )),
        }
    }

    fn create_worktree(&self, path: &Path, branch: &str, start_point: &str) -> Result<()> {
        // Worktree paths come from the use case, which builds them by
        // joining the repo root with `.cupola/worktrees/{feature_name}`.
        // Passing the absolute path through unchanged keeps `git`'s view
        // of the worktree consistent with what we will later persist as
        // `Issue.worktree_path` (T4.4).
        let path_str = path.to_string_lossy();
        let repo_root = self.repo_root.clone();
        self.run_git_in(
            &repo_root,
            &["worktree", "add", "-b", branch, &path_str, start_point],
        )
        .with_context(|| {
            format!(
                "failed to create worktree at {} on branch {} from {}",
                path.display(),
                branch,
                start_point,
            )
        })
    }

    fn create_branch(&self, worktree_path: &Path, branch: &str) -> Result<()> {
        // `checkout -b` runs inside the worktree directory so the new
        // branch is created against the worktree's HEAD (which the
        // preceding `create_worktree` set to `cupola/{feature}/main`).
        self.run_git_in(worktree_path, &["checkout", "-b", branch])
            .with_context(|| format!("failed to create branch {branch}"))
    }

    fn checkout_branch(&self, worktree_path: &Path, branch: &str) -> Result<()> {
        // Plain `git checkout {branch}` (no `-b`) inside the worktree
        // directory. `git` exits 0 when the requested branch is already
        // current, which matches the port's idempotence contract:
        // `LocalAction::CheckoutBranch` re-fires every cycle that drives
        // an Impl spawn and a no-op switch must not error.
        self.run_git_in(worktree_path, &["checkout", branch])
            .with_context(|| format!("failed to checkout branch {branch}"))
    }

    fn commit_all_if_dirty(&self, worktree_path: &Path, message: &str) -> Result<()> {
        // `add -A` stages every modification, addition and deletion
        // under the worktree root — agents write spec files as
        // untracked, so `add .` (relative to a possibly different
        // cwd) is not a safe substitute.
        self.run_git_in(worktree_path, &["add", "-A"])
            .with_context(|| format!("failed to stage changes in {}", worktree_path.display()))?;

        // Probe whether the index now differs from HEAD. `git diff
        // --cached --quiet` returns 0 when the index matches HEAD
        // (nothing to commit) and 1 when it differs. Going through
        // `run_git_raw` lets us treat exit-1 as a signal rather than
        // collapsing it to an error the way `run_git_in` would.
        //
        // Wrap with `with_context` because `run_git_raw`'s spawn /
        // wait / timeout error paths do not include the working
        // directory in their messages — without this an operator
        // tailing daemon logs would see "git diff timed out" but
        // not which worktree it timed out in, which is the first
        // thing they need to narrow the failure to a single issue.
        let (exit_code, stderr) = self
            .run_git_raw(worktree_path, &["diff", "--cached", "--quiet"])
            .with_context(|| {
                format!(
                    "failed to probe staged diff in {} (git diff --cached --quiet)",
                    worktree_path.display(),
                )
            })?;
        match exit_code {
            Some(0) => {
                // Index matches HEAD — agent already committed (or
                // there was nothing to commit). Per the port contract
                // this is a no-op; emitting an empty commit would
                // muddy the PR changelog and re-fire every retry.
                Ok(())
            }
            Some(1) => {
                // `-c user.email=... -c user.name=...` keeps the
                // identity override scoped to this single git
                // invocation; we must not mutate the worktree's git
                // config because the operator may be using the same
                // checkout interactively. Same pattern as the E2E
                // fake-claude shim.
                //
                // The commit body is intentionally minimal: the PR
                // body (rendered from `ParsedOutput::PrDraft`) is
                // what the human reviewer reads; this commit message
                // exists so `git log` on the branch carries a row
                // pointing at the change source.
                self.run_git_in(
                    worktree_path,
                    &[
                        "-c",
                        "user.email=cupola@local",
                        "-c",
                        "user.name=cupola",
                        "commit",
                        "-m",
                        message,
                    ],
                )
                .with_context(|| {
                    format!(
                        "failed to commit staged changes in {}",
                        worktree_path.display()
                    )
                })
            }
            Some(code) => Err(anyhow!(
                "git diff --cached --quiet (in {}) exited with unexpected status {code}: {}",
                worktree_path.display(),
                stderr.trim(),
            )),
            None => Err(anyhow!(
                "git diff --cached --quiet (in {}) was terminated by signal: {}",
                worktree_path.display(),
                stderr.trim(),
            )),
        }
    }

    fn push(&self, worktree_path: &Path, branch: &str) -> Result<()> {
        // `git push -u origin {branch}` runs inside the worktree directory
        // so the push originates from the same checkout the agent committed
        // on. `-u` sets upstream tracking on the first push so a later
        // operator-side `git status` / `git pull` from the same worktree
        // does not require manual `--set-upstream` plumbing.
        //
        // The remote is hard-coded to `origin` to mirror the legacy
        // implementation's contract; the cupola init flow is the only path that creates the
        // remote, so there is exactly one valid name in the MVP.
        self.run_git_in(worktree_path, &["push", "-u", "origin", branch])
            .with_context(|| format!("failed to push branch {branch}"))
    }

    fn cleanup_worktree(&self, path: &Path) -> Result<()> {
        // `git worktree remove --force {path}` is run from the repo
        // root rather than the worktree itself: `git` refuses to remove
        // the worktree it is currently executing in, so the parent
        // checkout is the only safe cwd here. This matches the legacy
        // `remove` adapter.
        //
        // Idempotent on a missing path: if the worktree directory was
        // deleted out-of-band (e.g. by a previous best-effort cycle that
        // cleaned the disk but failed to clear the DB column, or by an
        // operator `rm -rf`), `git worktree remove` exits non-zero with
        // a "is not a working tree" message. We pre-check
        // `path.exists()` so a missing directory is treated as success
        // per the port contract; that keeps the persistent
        // `CleanupWorktree` action safe to re-fire.
        //
        // The missing-path branch then runs `git worktree prune` so any
        // stale `.git/worktrees/{name}` metadata left behind by the
        // out-of-band deletion is cleared in the same call. Without the
        // prune, Execute would clear `Issue.worktree_path` after this
        // returns Ok and no later cycle would retry the cleanup, so the
        // repo would carry a broken worktree entry indefinitely. Prune
        // is a no-op when no stale entries exist.
        let repo_root = self.repo_root.clone();
        if !path.exists() {
            tracing::info!(
                path = %path.display(),
                "cleanup_worktree: path does not exist, pruning stale worktree metadata",
            );
            return self
                .run_git_in(&repo_root, &["worktree", "prune"])
                .with_context(|| {
                    format!(
                        "failed to prune stale worktree metadata for missing path {}",
                        path.display()
                    )
                });
        }

        let path_str = path.to_string_lossy();
        self.run_git_in(&repo_root, &["worktree", "remove", "--force", &path_str])
            .with_context(|| format!("failed to remove worktree at {}", path.display()))
    }

    fn delete_local_branch(&self, branch_name: &str) -> Result<()> {
        // `git branch -D {name}` from the parent repo root: the
        // worktree these branches were created in has already been
        // removed by `cleanup_worktree` by the time the reset --hard
        // path reaches this call, and `-D` will refuse to delete a
        // branch that is still checked out somewhere. Running from the
        // parent root mirrors `cleanup_worktree`'s contract for the
        // same reason — a `git branch` invocation must not execute
        // inside a worktree that is itself the target.
        let repo_root = self.repo_root.clone();
        self.run_git_in(&repo_root, &["branch", "-D", branch_name])
            .with_context(|| format!("failed to delete local branch {branch_name}"))
    }

    fn delete_remote_branch(&self, branch_name: &str) -> Result<()> {
        // `git push origin --delete {branch_name}` from the parent
        // repo root. Same cwd rationale as `delete_local_branch`:
        // by the time hard reset reaches this step the worktree is
        // gone, so the only safe cwd is the parent checkout.
        //
        // A missing remote ref (the branch was never pushed, or a
        // prior reset already removed it out-of-band) surfaces as a
        // non-zero exit with stderr like "remote ref does not exist"
        // or "unmatched refspec". Per the port docstring, the use-case
        // layer absorbs that case as benign via
        // `is_remote_branch_not_found` in `src/application/reset.rs`,
        // so the adapter just bubbles the error with consistent context
        // wrapping — keeping classification in one place mirrors how
        // `delete_local_branch` composes with `is_branch_not_found`.
        let repo_root = self.repo_root.clone();
        self.run_git_in(&repo_root, &["push", "origin", "--delete", branch_name])
            .with_context(|| format!("failed to delete remote branch {branch_name}"))
    }
}
