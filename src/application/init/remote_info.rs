//! Best-effort inspection of the repo's `origin` remote to seed
//! Phase 2's prompt defaults.
//!
//! Used by `cupola init` (`crate::application::init::configure`) so an
//! operator who already has `origin` set to e.g.
//! `git@github.com:kyuki3rain/cupola.git` gets `kyuki3rain` / `cupola`
//! / `main` pre-filled as the suggested defaults — they just press
//! Enter through the prompts.
//!
//! Every method is best-effort: a missing `origin`, an SSH URL with
//! an unusual port spec, or a HEAD without an `origin/HEAD` symref
//! all collapse to `None`. The use case substitutes a documented
//! fallback (`main` for the default branch; nothing for owner / repo)
//! when this returns `None`, so a partial remote never blocks Phase 2.

use std::path::Path;
use std::process::Command;

/// Snapshot of the local repo's `origin` remote inferred from `git`.
/// Every field is independently optional — the use case mixes the
/// available bits with documented fallbacks per field.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RemoteInfo {
    pub owner: Option<String>,
    pub repo: Option<String>,
    pub default_branch: Option<String>,
}

impl RemoteInfo {
    /// Inspect `repo_root` for an `origin` remote and the local view
    /// of its default branch.
    ///
    /// `git remote get-url origin` provides owner/repo; failure here
    /// is benign (operator may not have set `origin` yet) and yields
    /// `None` for both fields.
    ///
    /// `git symbolic-ref --short refs/remotes/origin/HEAD` provides
    /// the default branch. Failure here is also benign (no remote
    /// tracking refs yet, or `git remote set-head` was never run) and
    /// yields `None`.
    ///
    /// Errors are intentionally swallowed: callers want best-effort
    /// hints, not a hard prereq.
    pub fn detect(repo_root: &Path) -> Self {
        let url = read_git_stdout(repo_root, &["remote", "get-url", "origin"]);
        let (owner, repo) = url.as_deref().and_then(parse_owner_repo).unzip();

        let default_branch = read_git_stdout(
            repo_root,
            &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
        )
        .and_then(|raw| parse_origin_head(&raw));

        Self {
            owner,
            repo,
            default_branch,
        }
    }
}

/// Run `git args...` in `cwd` and return the trimmed stdout on a
/// successful exit. Any non-zero exit, signal termination, or spawn
/// failure collapses to `None` — this is a best-effort helper, not a
/// diagnostic surface.
fn read_git_stdout(cwd: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8(out.stdout).ok()?.trim().to_string();
    if s.is_empty() { None } else { Some(s) }
}

/// Parse `owner` and `repo` out of an `origin` URL.
///
/// Supports the three remote URL shapes a typical operator hits:
///
/// - HTTPS: `https://github.com/owner/repo.git` (with or without `.git`)
/// - SSH classic: `git@github.com:owner/repo.git`
/// - `ssh://` form: `ssh://git@github.com/owner/repo.git`
///
/// Returns `None` when the URL does not match any of those shapes —
/// the caller falls back to "no default" for those two fields and the
/// operator types them by hand. Doing string matching rather than
/// pulling in a URL crate keeps the dep surface flat; the cost is the
/// occasional unusual remote (e.g. a self-hosted instance on a
/// non-standard port) we treat as "unknown shape, ask the operator".
fn parse_owner_repo(url: &str) -> Option<(String, String)> {
    let url = url.trim();
    // Strip an optional `.git` suffix once — `git remote get-url`
    // returns whatever the operator typed, with or without the suffix.
    let url = url.strip_suffix(".git").unwrap_or(url);

    // SSH classic form: `git@host:owner/repo` — split on the literal
    // `:` between host and path. Use `rsplit_once` so a userinfo
    // containing `:` does not confuse the split. The path itself
    // never contains `:` for GitHub.
    if !url.starts_with("http")
        && !url.starts_with("ssh://")
        && let Some((_host_part, path)) = url.rsplit_once(':')
    {
        return split_owner_repo(path);
    }

    // HTTPS / ssh:// — split on `/` and take the trailing two segments.
    // `rsplit` gives them in reverse order, so collect-then-reverse.
    let mut tail: Vec<&str> = url.rsplit('/').take(2).collect();
    tail.reverse();
    if tail.len() == 2 {
        let path = format!("{}/{}", tail[0], tail[1]);
        return split_owner_repo(&path);
    }
    None
}

/// Split `"owner/repo"` into the pair, rejecting empty halves so a
/// stray leading slash or a path like `"/repo"` does not produce a
/// blank owner that Phase 2 would then prompt for with a useless
/// empty default.
fn split_owner_repo(path: &str) -> Option<(String, String)> {
    let mut parts = path.splitn(2, '/');
    let owner = parts.next()?.trim();
    let repo = parts.next()?.trim();
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some((owner.to_string(), repo.to_string()))
}

/// Strip the `origin/` prefix from `git symbolic-ref --short
/// refs/remotes/origin/HEAD`'s output. Modern git prints
/// `origin/main`; older versions print the same thing. If the prefix
/// is missing for any reason (custom remote, format drift), return
/// the raw value — better than swallowing it silently.
fn parse_origin_head(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    Some(raw.strip_prefix("origin/").unwrap_or(raw).to_string())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn parse_owner_repo_handles_https_url_with_dot_git() {
        let (o, r) = parse_owner_repo("https://github.com/kyuki3rain/cupola.git").unwrap();
        assert_eq!(o, "kyuki3rain");
        assert_eq!(r, "cupola");
    }

    #[test]
    fn parse_owner_repo_handles_https_url_without_dot_git() {
        let (o, r) = parse_owner_repo("https://github.com/kyuki3rain/cupola").unwrap();
        assert_eq!(o, "kyuki3rain");
        assert_eq!(r, "cupola");
    }

    #[test]
    fn parse_owner_repo_handles_ssh_classic_form() {
        let (o, r) = parse_owner_repo("git@github.com:kyuki3rain/cupola.git").unwrap();
        assert_eq!(o, "kyuki3rain");
        assert_eq!(r, "cupola");
    }

    #[test]
    fn parse_owner_repo_handles_ssh_scheme_form() {
        let (o, r) = parse_owner_repo("ssh://git@github.com/kyuki3rain/cupola.git").unwrap();
        assert_eq!(o, "kyuki3rain");
        assert_eq!(r, "cupola");
    }

    #[test]
    fn parse_owner_repo_returns_none_for_unparseable_url() {
        // Single-segment URL — no owner/repo split available.
        assert!(parse_owner_repo("https://example.com").is_none());
        // Empty owner half.
        assert!(parse_owner_repo("https://github.com//repo.git").is_none());
        // Empty repo half.
        assert!(parse_owner_repo("https://github.com/owner/").is_none());
    }

    #[test]
    fn parse_origin_head_strips_prefix() {
        assert_eq!(parse_origin_head("origin/main"), Some("main".into()));
        assert_eq!(parse_origin_head("origin/develop"), Some("develop".into()));
        // Trailing whitespace from a real git invocation.
        assert_eq!(parse_origin_head("origin/main\n"), Some("main".into()));
    }

    #[test]
    fn parse_origin_head_passes_through_unexpected_shape() {
        // No `origin/` prefix — return raw rather than silently None.
        // Better to confuse the operator with an unexpected default
        // than to swallow a real value we just don't know the shape of.
        assert_eq!(parse_origin_head("main"), Some("main".into()));
    }

    #[test]
    fn parse_origin_head_empty_is_none() {
        assert_eq!(parse_origin_head(""), None);
        assert_eq!(parse_origin_head("   "), None);
    }
}
