//! Ephemeral GitHub repository management for E2E scenarios.
//!
//! Mirrors the cupola-old pattern (`cupola-old/scripts/e2e/lib/repo.sh`):
//! create a fresh `cupola-e2e-<ts>-<rand>` private repo, run a
//! scenario against it, delete it on success.
//!
//! `EphemeralRepo::drop` runs the delete on a best-effort basis so a
//! panic mid-scenario still cleans up the remote. Tests that need to
//! preserve the repo for debugging call `preserve()` before returning.

use std::process::{Command, Output};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, anyhow};

use super::{E2eError, E2eResult, prereqs};

/// Backoff before retry #N (index `N-1`). Exponential 1s → 2s → 4s,
/// matching the schedule called out in the source issue. The retry
/// count is derived from this array's length so the two cannot drift
/// out of sync — extend or shorten this slice and the loop adjusts.
const GH_RETRY_BACKOFFS: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
];

/// Total number of attempts before surfacing a `gh` failure: 1 initial
/// + one per entry in `GH_RETRY_BACKOFFS`.
const GH_MAX_ATTEMPTS: u32 = GH_RETRY_BACKOFFS.len() as u32 + 1;

/// Lowercase substrings that appear in `gh` output when GitHub
/// returned a transient 5xx. `gh` surfaces these as either a literal
/// `HTTP 5xx` line or a textual status (`Bad gateway`, …) depending on
/// gh version, so matching both shapes catches all the spellings we
/// have seen in S07 / S11 runs against api.github.com.
const GH_5XX_MARKERS: &[&str] = &[
    "http 500",
    "http 502",
    "http 503",
    "http 504",
    "internal server error",
    "bad gateway",
    "service unavailable",
    "gateway timeout",
];

fn output_looks_like_5xx(out: &Output) -> bool {
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout),
    )
    .to_ascii_lowercase();
    GH_5XX_MARKERS.iter().any(|m| combined.contains(m))
}

/// Run `gh <args>` and transparently retry on transient GitHub API 5xx
/// failures with exponential backoff (1s → 2s → 4s, up to 3 retries).
///
/// The returned `Output` is from the final attempt: callers still
/// inspect `.status.success()` and format their own label-specific
/// error message. Non-5xx failures (auth errors, 4xx, invocation
/// failures) return immediately so a real bug is not masked by spurious
/// retries.
///
/// `label` is the human-readable command used in the WARN line logged
/// before each retry — typically the same string the caller will use
/// in its own failure message.
pub fn run_gh_with_retry(label: &str, args: &[&str]) -> E2eResult<Output> {
    let mut attempt: u32 = 0;
    loop {
        let out = Command::new("gh")
            .args(args)
            .output()
            .with_context(|| format!("failed to invoke `{label}`"))?;
        if out.status.success() {
            return Ok(out);
        }
        let retries_left = attempt + 1 < GH_MAX_ATTEMPTS;
        if !retries_left || !output_looks_like_5xx(&out) {
            return Ok(out);
        }
        let backoff = GH_RETRY_BACKOFFS[attempt as usize];
        eprintln!(
            "WARN: `{label}` hit GitHub API 5xx (attempt {}/{}); retrying in {}s. stderr=`{}`",
            attempt + 1,
            GH_MAX_ATTEMPTS,
            backoff.as_secs(),
            String::from_utf8_lossy(&out.stderr).trim(),
        );
        std::thread::sleep(backoff);
        attempt += 1;
    }
}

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

        let out = run_gh_with_retry(
            &format!("gh repo create {full}"),
            &[
                "repo",
                "create",
                &full,
                "--private",
                "--add-readme",
                "--description",
                "cupola E2E ephemeral sandbox (auto-created, auto-deleted)",
            ],
        )?;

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
        let out = run_gh_with_retry(
            "gh issue create",
            &[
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
            ],
        )?;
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
        let out = run_gh_with_retry(
            "gh issue close",
            &[
                "issue",
                "close",
                &issue_number.to_string(),
                "--repo",
                &self.full(),
            ],
        )?;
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
        let out = run_gh_with_retry(
            "gh issue reopen",
            &[
                "issue",
                "reopen",
                &issue_number.to_string(),
                "--repo",
                &self.full(),
            ],
        )?;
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
        let out = run_gh_with_retry(
            "gh pr merge",
            &[
                "pr",
                "merge",
                &pr_number.to_string(),
                "--repo",
                &self.full(),
                "--squash",
                "--auto=false",
            ],
        )?;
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
        let out = run_gh_with_retry(
            "gh issue view --json state",
            &[
                "issue",
                "view",
                &issue_number.to_string(),
                "--repo",
                &self.full(),
                "--json",
                "state",
                "--jq",
                ".state",
            ],
        )?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh issue view {issue_number}` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    }

    /// Create or update a file on the repo's default branch via the
    /// GitHub contents API and return the resulting commit SHA.
    ///
    /// Used by S19 / S20 to land a "competing" commit on `origin/main`
    /// without spinning up a second local clone: `gh api -X PUT
    /// /repos/{owner}/{repo}/contents/{path}` creates or updates a
    /// file on the default branch, returning a JSON envelope whose
    /// `.commit.sha` field is the post-commit tip of `origin/main`.
    ///
    /// `content` is base64-encoded via the system `base64` CLI so the
    /// helper can ship arbitrary bytes (UTF-8 text or otherwise)
    /// without worrying about shell quoting. `path` is the file path
    /// within the repo. `existing_sha` is the blob SHA the file
    /// currently resolves to on the default branch — required when
    /// updating an existing file (pass `None` to create a new one;
    /// the contents API rejects writes that touch existing files
    /// without it).
    pub fn push_default_branch_file(
        &self,
        path: &str,
        message: &str,
        content: &[u8],
        existing_sha: Option<&str>,
    ) -> E2eResult<String> {
        // Shell out to `base64` rather than pulling a base64 crate
        // into [dev-dependencies] for one E2E call. `base64` is in
        // POSIX core utilities on Linux/macOS/BSD; if it's missing
        // the harness surfaces the real failure rather than a quiet
        // skip.
        let mut child = Command::new("base64")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .context("failed to spawn `base64`")?;
        if let Some(mut stdin) = child.stdin.take() {
            use std::io::Write;
            stdin
                .write_all(content)
                .context("failed to write to `base64` stdin")?;
        }
        let b64_out = child
            .wait_with_output()
            .context("failed to wait on `base64`")?;
        if !b64_out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`base64` exited {}; stderr=`{}`",
                b64_out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&b64_out.stderr),
            )));
        }
        // GitHub's contents API expects a single-line base64 payload
        // per JSON-on-the-wire — strip the newlines `base64` (default
        // line-wrap) splatters every 76 chars.
        let b64: String = String::from_utf8_lossy(&b64_out.stdout)
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        let endpoint = format!("/repos/{}/{}/contents/{}", self.owner, self.name, path);
        let message_arg = format!("message={message}");
        let content_arg = format!("content={b64}");
        let sha_arg = existing_sha.map(|s| format!("sha={s}"));
        let mut args: Vec<&str> = vec![
            "api",
            "-X",
            "PUT",
            &endpoint,
            "-f",
            &message_arg,
            "-f",
            &content_arg,
        ];
        if let Some(ref sha) = sha_arg {
            args.push("-f");
            args.push(sha);
        }
        args.push("--jq");
        args.push(".commit.sha");
        let out = run_gh_with_retry("gh api PUT contents", &args)?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh api PUT {endpoint}` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }
        let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if sha.is_empty() {
            return Err(E2eError::Fail(anyhow!(
                "`gh api PUT {endpoint}` returned an empty commit sha"
            )));
        }
        Ok(sha)
    }

    /// Read the blob SHA of `path` on the repo's default branch via
    /// `gh api /repos/{owner}/{repo}/contents/{path}`. Returns `None`
    /// if the file does not exist (HTTP 404). Used by S20 to look up
    /// the existing `feature.txt` SHA before overwriting it via
    /// [`Self::push_default_branch_file`].
    ///
    /// The contents API defaults to the default branch when no
    /// `?ref=` is supplied; S20 only ever reads from the default
    /// branch, so the parameter is intentionally omitted.
    pub fn get_default_branch_file_sha(&self, path: &str) -> E2eResult<Option<String>> {
        let endpoint = format!("/repos/{}/{}/contents/{}", self.owner, self.name, path);
        // Same retry behaviour as every other `gh` call in the
        // harness — a transient 5xx between `gh repo create` and the
        // first observe must not poison the scenario. `run_gh_with_retry`
        // only retries on 5xx markers, so the 404 path below still
        // collapses to `Ok(None)` on the first attempt.
        let out = run_gh_with_retry("gh api contents", &["api", &endpoint, "--jq", ".sha"])?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            if stderr.contains("Not Found") || stderr.contains("HTTP 404") {
                return Ok(None);
            }
            return Err(E2eError::Fail(anyhow!(
                "`gh api {endpoint}` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                stderr,
            )));
        }
        let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if sha.is_empty() {
            Ok(None)
        } else {
            Ok(Some(sha))
        }
    }

    /// Read the `merge_base_commit.sha` of `gh api compare/A...B`.
    /// Used by S19 to verify the impl PR's base SHA descends from a
    /// known competing commit on `origin/main`.
    pub fn merge_base_sha(&self, base: &str, head: &str) -> E2eResult<String> {
        let endpoint = format!(
            "/repos/{}/{}/compare/{}...{}",
            self.owner, self.name, base, head,
        );
        let out = run_gh_with_retry(
            "gh api compare",
            &["api", &endpoint, "--jq", ".merge_base_commit.sha"],
        )?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh api {endpoint}` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }
        let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if sha.is_empty() {
            return Err(E2eError::Fail(anyhow!(
                "`gh api {endpoint}` returned an empty merge_base sha"
            )));
        }
        Ok(sha)
    }

    /// Read `gh pr view --json baseRefOid` for `pr_number`. Used by
    /// S19 to capture the impl PR's base SHA so the test can assert
    /// it descends from the competing commit pushed mid-flight.
    pub fn pr_base_ref_oid(&self, pr_number: u64) -> E2eResult<String> {
        let out = run_gh_with_retry(
            "gh pr view --json baseRefOid",
            &[
                "pr",
                "view",
                &pr_number.to_string(),
                "--repo",
                &self.full(),
                "--json",
                "baseRefOid",
                "--jq",
                ".baseRefOid",
            ],
        )?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh pr view {pr_number} --json baseRefOid` exited {}; stderr=`{}`",
                out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&out.stderr),
            )));
        }
        let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if sha.is_empty() {
            return Err(E2eError::Fail(anyhow!(
                "`gh pr view {pr_number} --json baseRefOid` returned an empty SHA"
            )));
        }
        Ok(sha)
    }

    /// Read `gh pr view --json mergeable` for `pr_number`. GitHub
    /// returns `"MERGEABLE"`, `"CONFLICTING"`, or `"UNKNOWN"` here.
    /// Used by S20 to wait for the impl PR's mergeable status to flip
    /// to `CONFLICTING` after the competing commit, then back to
    /// `MERGEABLE` after the conflict-resolver shim runs.
    pub fn pr_mergeable(&self, pr_number: u64) -> E2eResult<String> {
        let out = run_gh_with_retry(
            "gh pr view --json mergeable",
            &[
                "pr",
                "view",
                &pr_number.to_string(),
                "--repo",
                &self.full(),
                "--json",
                "mergeable",
                "--jq",
                ".mergeable",
            ],
        )?;
        if !out.status.success() {
            return Err(E2eError::Fail(anyhow!(
                "`gh pr view {pr_number} --json mergeable` exited {}; stderr=`{}`",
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
            let out = run_gh_with_retry(
                "gh label create",
                &[
                    "label",
                    "create",
                    label,
                    "--repo",
                    &self.full(),
                    "--color",
                    color,
                    "--force",
                ],
            )?;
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
        // (we may already be unwinding from a scenario failure). The
        // retry helper still applies — a 5xx on the delete path would
        // leak a private repo unnecessarily.
        let full = self.full();
        match run_gh_with_retry(
            &format!("gh repo delete {full}"),
            &["repo", "delete", &full, "--yes"],
        ) {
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
        let exists = run_gh_with_retry(
            "gh repo view",
            &["repo", "view", &format!("{owner}/{candidate}")],
        )?;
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
