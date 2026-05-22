//! Ephemeral GitHub repository management for E2E scenarios.
//!
//! Mirrors the cupola-old pattern (`cupola-old/scripts/e2e/lib/repo.sh`):
//! create a fresh `cupola-e2e-<ts>-<rand>` private repo, run a
//! scenario against it, delete it on success.
//!
//! `EphemeralRepo::drop` runs the delete on a best-effort basis so a
//! panic mid-scenario still cleans up the remote. Tests that need to
//! preserve the repo for debugging call `preserve()` before returning.

use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, anyhow};

use super::{E2eError, E2eResult, prereqs};

/// A GitHub repository created for the lifetime of one E2E scenario.
///
/// Wraps the `gh repo create` / `gh repo delete` plumbing and keeps
/// the owner / name / clone-URL together. `Drop` triggers
/// `gh repo delete` unless `preserve()` was called.
pub struct EphemeralRepo {
    owner: String,
    name: String,
    delete_on_drop: bool,
}

impl EphemeralRepo {
    /// Create a new private repo under the resolved owner. Returns
    /// `Skip` if `gh` is missing, unauthenticated, or lacking the
    /// `delete_repo` scope (so a developer without GitHub set up
    /// is not blocked from running unrelated tests).
    pub fn create() -> E2eResult<Self> {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;
        let owner = prereqs::resolve_owner()?;

        let name = pick_unique_name(&owner)?;
        let full = format!("{owner}/{name}");

        let out = Command::new("gh")
            .args([
                "repo",
                "create",
                &full,
                "--private",
                "--add-readme",
                "--description",
                "cupola E2E ephemeral sandbox (auto-created, auto-deleted)",
            ])
            .output()
            .context("failed to invoke `gh repo create`")?;

        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh repo create {full}` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }

        Ok(Self {
            owner,
            name,
            delete_on_drop: true,
        })
    }

    pub fn owner(&self) -> &str {
        &self.owner
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn full(&self) -> String {
        format!("{}/{}", self.owner, self.name)
    }

    /// Skip auto-delete on drop. Useful when a scenario fails and the
    /// operator wants to inspect the repo via the GitHub UI.
    pub fn preserve(&mut self) {
        self.delete_on_drop = false;
        eprintln!(
            "PRESERVED: repo {} kept for inspection (use `gh repo delete {} --yes` to clean up)",
            self.full(),
            self.full(),
        );
    }

    /// Create a GitHub issue via `gh issue create` and return its
    /// number. `labels` is the comma-joined string `gh` accepts (e.g.
    /// `"agent:ready,weight:light"`). Used by every polling scenario
    /// that needs a fresh issue to drive the daemon against.
    pub fn create_issue(&self, title: &str, body: &str, labels: &str) -> E2eResult<u64> {
        let out = Command::new("gh")
            .args([
                "issue",
                "create",
                "--repo",
                &self.full(),
                "--title",
                title,
                "--body",
                body,
                "--label",
                labels,
            ])
            .output()
            .context("failed to invoke `gh issue create`")?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh issue create` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }
        // `gh issue create` prints the issue URL on stdout, e.g.
        // `https://github.com/owner/repo/issues/42`. Parse the trailing
        // number rather than guessing at JSON-mode flags (older gh
        // versions handle `--json` for create differently).
        let url = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let number = url
            .rsplit('/')
            .next()
            .ok_or_else(|| anyhow!("`gh issue create` returned empty URL"))?
            .parse::<u64>()
            .map_err(|e| anyhow!("could not parse issue number from `{url}`: {e}"))?;
        Ok(number)
    }

    /// Close an issue via `gh issue close`. Used by S11 to drive an
    /// issue to the terminal `Closed` state.
    pub fn close_issue(&self, issue_number: u64) -> E2eResult<()> {
        let out = Command::new("gh")
            .args([
                "issue",
                "close",
                &issue_number.to_string(),
                "--repo",
                &self.full(),
            ])
            .output()
            .context("failed to invoke `gh issue close`")?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh issue close {issue_number}` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }
        Ok(())
    }

    /// Reopen a previously closed issue via `gh issue reopen`. Used by
    /// S11 to verify that the reopen path is a no-op for the
    /// `R-SM.10` "only `cupola reset` re-enters the loop" invariant.
    pub fn reopen_issue(&self, issue_number: u64) -> E2eResult<()> {
        let out = Command::new("gh")
            .args([
                "issue",
                "reopen",
                &issue_number.to_string(),
                "--repo",
                &self.full(),
            ])
            .output()
            .context("failed to invoke `gh issue reopen`")?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh issue reopen {issue_number}` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }
        Ok(())
    }

    /// Merge a pull request via `gh pr merge $PR --squash --auto=false`.
    /// `--auto=false` forces an immediate merge rather than queueing
    /// against branch protection rules, which is what S06 / S07 / S11
    /// rely on so the daemon's next cycle sees a settled `MERGED`
    /// state.
    pub fn merge_pr(&self, pr_number: u64) -> E2eResult<()> {
        let out = Command::new("gh")
            .args([
                "pr",
                "merge",
                &pr_number.to_string(),
                "--repo",
                &self.full(),
                "--squash",
                "--auto=false",
            ])
            .output()
            .context("failed to invoke `gh pr merge`")?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh pr merge {pr_number} --squash` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }
        Ok(())
    }

    /// Read the `state` field of a GitHub issue via `gh issue view
    /// --json state`. Used by S07 / S11 to assert that the issue
    /// reached `CLOSED` after cupola completed it.
    pub fn issue_state(&self, issue_number: u64) -> E2eResult<String> {
        let out = Command::new("gh")
            .args([
                "issue",
                "view",
                &issue_number.to_string(),
                "--repo",
                &self.full(),
                "--json",
                "state",
                "--jq",
                ".state",
            ])
            .output()
            .context("failed to invoke `gh issue view --json state`")?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh issue view {issue_number}` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    }

    /// Seed the three labels that `cupola start` looks for. Idempotent
    /// because `--force` re-applies an existing label without error.
    pub fn create_default_labels(&self) -> E2eResult<()> {
        for (label, color) in [
            ("agent:ready", "0075ca"),
            ("weight:light", "e4e669"),
            ("weight:heavy", "d93f0b"),
        ] {
            let out = Command::new("gh")
                .args([
                    "label",
                    "create",
                    label,
                    "--repo",
                    &self.full(),
                    "--color",
                    color,
                    "--force",
                ])
                .output()
                .context("failed to invoke `gh label create`")?;
            if !out.status.success() {
                return Err(E2eError::Fail(anyhow!(
                    "`gh label create {label}` exited {}; stderr=`{}`",
                    out.status.code().unwrap_or(-1),
                    String::from_utf8_lossy(&out.stderr),
                )));
            }
        }
        Ok(())
    }
}

impl Drop for EphemeralRepo {
    fn drop(&mut self) {
        if !self.delete_on_drop {
            return;
        }
        // Best-effort: a failure here is logged but does not panic
        // (we may already be unwinding from a scenario failure).
        let full = self.full();
        let out = Command::new("gh")
            .args(["repo", "delete", &full, "--yes"])
            .output();
        match out {
            Ok(o) if o.status.success() => {}
            Ok(o) => eprintln!(
                "WARN: `gh repo delete {full}` exited {}; stderr=`{}`",
                o.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&o.stderr),
            ),
            Err(e) => eprintln!("WARN: failed to invoke `gh repo delete {full}`: {e}"),
        }
    }
}

/// Generate a `cupola-e2e-<YYYYMMDD-HHMMSS>-<rand3>` name and confirm
/// it does not collide with an existing repo. Up to 3 attempts.
fn pick_unique_name(owner: &str) -> E2eResult<String> {
    for attempt in 0..3 {
        let candidate = format!(
            "cupola-e2e-{ts}-{rand}",
            ts = utc_timestamp_compact(),
            rand = rand3(attempt),
        );
        let exists = Command::new("gh")
            .args(["repo", "view", &format!("{owner}/{candidate}")])
            .output()
            .context("failed to invoke `gh repo view`")?;
        if !exists.status.success() {
            return Ok(candidate);
        }
    }
    Err(E2eError::Fail(anyhow!(
        "could not generate a unique ephemeral repo name after 3 attempts"
    )))
}

fn utc_timestamp_compact() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    // YYYYMMDD-HHMMSS without pulling chrono into the harness for one
    // formatter. The arithmetic is small and well-bounded.
    let seconds_in_day = 86_400;
    let day_of_epoch = now / seconds_in_day;
    let time_of_day = now % seconds_in_day;
    let (h, rest) = (time_of_day / 3600, time_of_day % 3600);
    let (m, s) = (rest / 60, rest % 60);

    // Days since 1970-01-01 → civil date via Howard Hinnant's algorithm.
    let z = day_of_epoch as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mo <= 2 { y + 1 } else { y };

    format!("{y:04}{mo:02}{d:02}-{h:02}{m:02}{s:02}")
}

/// Three-character `[a-z0-9]` suffix. The attempt counter is mixed
/// into the seed so two consecutive collisions still produce distinct
/// candidates.
fn rand3(attempt: u32) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let mut seed = nanos.wrapping_add(attempt.wrapping_mul(0x9E37_79B9));
    let alphabet = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let mut out = String::with_capacity(3);
    for _ in 0..3 {
        // xorshift32 step.
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        let idx = (seed as usize) % alphabet.len();
        out.push(alphabet[idx] as char);
    }
    out
}
