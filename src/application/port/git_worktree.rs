//! Git worktree port consumed by [`crate::application::workspace`].
//!
//! Authoritative for: the subset of git plumbing that
//! `LocalAction::InitializeWorkspace` (T4.1+) needs to create
//! `.cupola/worktrees/{feature_name}` plus the `cupola/{feature}/main` and
//! `cupola/{feature}/design` branches.
//!
//! The trait grows narrow-then-grow per the analogous shape used by
//! [`crate::application::port::tracker::Tracker`]: T4.2 added
//! `create_worktree` + `create_branch`; later slices have layered on
//! `push`, `commit_all_if_dirty`, `checkout_branch`, `cleanup_worktree`,
//! and `delete_{local,remote}_branch`. Issue #253 adds `fetch` so the
//! worktree-init step can anchor `cupola/{feature}/main` to the latest
//! published `origin/main` instead of a possibly-stale local `main`.
//! Issue #254 adds `merge` so the ImplFix pre-spawn step can re-base
//! the worktree onto the latest `origin/{default}` and either complete
//! cleanly or leave conflict markers in place for the agent to resolve.

use std::path::Path;

use anyhow::Result;

/// Returned by [`GitWorktree::merge`] when `git merge` exits with status
/// 1 — the canonical "merge conflict" exit code.
///
/// Other merge failures (fatal errors, missing ref, signal-termination,
/// exit code ≥ 2) are represented as plain [`anyhow::Error`] values so
/// callers can pattern-match on this distinct type via
/// [`anyhow::Error::downcast_ref`] / [`anyhow::Error::is`] and treat
/// conflict-on-merge as "expected, leave markers for the agent" while
/// surfacing other failures as genuine errors.
///
/// Ported from the legacy `src/application/port/git_worktree.rs`'s
/// `MergeConflictError`; per `docs/architecture/state-machine.md`'s
/// `ImplementationReviewWaiting -> ImplementationFixing` row, conflict
/// is one of the three causes for that transition and the Execute
/// layer is responsible for getting the worktree into a state the
/// fix-skill can act on.
#[derive(Debug, thiserror::Error)]
#[error("merge conflict detected")]
pub struct MergeConflictError;

/// Local git operations needed by the workspace initialization use case.
///
/// All paths are passed in absolute form by callers; the adapter resolves
/// them against its configured repository root if needed.
pub trait GitWorktree: Send + Sync {
    /// Fetch refs from `origin` so subsequent `create_worktree` /
    /// `checkout_branch` calls see up-to-date remote-tracking refs.
    ///
    /// Mirrors `git fetch origin` executed at the repository root. Used
    /// by Execute right before a workspace-init worktree is created so
    /// `cupola/{feature}/main` branches off the latest published
    /// `origin/main` rather than a possibly-stale local `main` (issue
    /// #253). Without this, a long-running daemon whose local `main`
    /// is days behind would seed every new feature worktree at an old
    /// base and rebase the design / impl PR head into the same drift,
    /// reproducing the GitHub-side rebase loop described in the issue.
    ///
    /// Fail-fast: a non-zero exit (network outage, auth rejection,
    /// missing remote) surfaces as `Err` so Execute records the init
    /// failure and the next cycle retries. A stale local `main` is
    /// far less recoverable than a failed fetch — silently swallowing
    /// the failure here would defeat the entire purpose of the call.
    fn fetch(&self) -> Result<()>;

    /// Merge `origin/{branch}` into the worktree's current HEAD.
    ///
    /// `branch` must be a plain branch name (e.g. `"main"`); the
    /// adapter prepends `origin/` itself. Passing a pre-prefixed name
    /// (`"origin/main"`) is rejected up-front with an error that is
    /// **not** a [`MergeConflictError`] — without the guard,
    /// `git merge origin/origin/main` would fail with exit code 1 and
    /// be indistinguishable from a real conflict (legacy issue
    /// #248 regression).
    ///
    /// Mirrors `git merge --no-edit origin/{branch}` run inside
    /// `worktree_path`. Used by Execute right before an ImplFix spawn
    /// (issue #254) so the worktree carries either the merged tip
    /// (clean fast-forward or merge commit) or conflict markers the
    /// fix-skill resolves. DesignFix does **not** call this — per
    /// `docs/architecture/state-machine.md`'s "Design PR CI/conflict
    /// are intentionally ignored" rule, the design PR has no
    /// conflict-driven `*Fixing` row.
    ///
    /// Error contract:
    /// - exit 0 → `Ok(())` (merge applied or already up-to-date).
    /// - exit 1 → `Err` whose root cause downcasts to
    ///   [`MergeConflictError`]. Callers treat this as "expected,
    ///   delegate to the agent" and leave the in-progress merge state
    ///   in the worktree (markers + index entries) for the fix-skill
    ///   to resolve.
    /// - exit ≥ 2 / signal / spawn failure → plain `Err`. Callers log
    ///   and continue per the best-effort contract — a fatal `git`
    ///   error must not block the spawn, since the agent may still be
    ///   able to drive the fix on the un-merged HEAD.
    fn merge(&self, worktree_path: &Path, branch: &str) -> Result<()>;

    /// Create a new git worktree at `path`, checked out on a freshly created
    /// `branch` that points at `start_point`.
    ///
    /// Mirrors `git worktree add -b {branch} {path} {start_point}`. The
    /// adapter is responsible for surfacing a meaningful error if `path`
    /// already exists or if `branch` already exists; T4.2's caller relies on
    /// the freshly-created semantics so existing-path re-use is left to the
    /// resume slices that introduce it.
    ///
    /// `start_point` accepts any ref the underlying `git` resolves —
    /// callers typically pass a remote-tracking ref like `origin/main`
    /// so the worktree is anchored to the published tip and not to a
    /// stale local branch. See [`Self::fetch`] for the contract a
    /// caller should pair with this when freshness matters.
    fn create_worktree(&self, path: &Path, branch: &str, start_point: &str) -> Result<()>;

    /// Create `branch` inside an existing `worktree_path` and check it out.
    ///
    /// Mirrors `git checkout -b {branch}` executed with `worktree_path` as
    /// the working directory. The adapter must reject the call if the
    /// branch already exists so the use case sees a clean failure rather
    /// than silently switching to a stale ref.
    fn create_branch(&self, worktree_path: &Path, branch: &str) -> Result<()>;

    /// Check out an existing `branch` inside `worktree_path`.
    ///
    /// Mirrors `git checkout {branch}` executed with `worktree_path` as
    /// the working directory. Used by Execute to carry out
    /// [`crate::domain::decision::LocalAction::CheckoutBranch`] so the
    /// worktree advances to the branch the upcoming spawn / post-processing
    /// chain expects (typically `cupola/{feature_name}/main` after a
    /// design PR merge).
    ///
    /// Adapters must succeed when `branch` is already current — Decide
    /// re-emits `CheckoutBranch` defensively each cycle that drives an
    /// Impl spawn, so a non-idempotent error would block the steady
    /// state.
    fn checkout_branch(&self, worktree_path: &Path, branch: &str) -> Result<()>;

    /// Stage every change in `worktree_path` (`git add -A`) and create a
    /// single commit with `message`. No-op when the worktree is already
    /// clean (no staged / unstaged / untracked changes).
    ///
    /// Used by Execute to materialise any spec / code output the agent
    /// wrote to the worktree but did not commit before its spawn returned
    /// `Succeeded`. Without this step, real-`claude` Design / Impl runs
    /// frequently leave their `.cupola/specs/...` writes untracked; the
    /// follow-on `push` then publishes a branch identical to `main` and
    /// `gh pr create` fails with "no commits between base and head".
    ///
    /// Adapters must commit with author/committer identity passed via
    /// `git -c user.email=... -c user.name=...` so the worktree's local
    /// or global git config is never modified — the daemon may be
    /// pointed at a repo the operator also uses interactively, and we
    /// must not surprise their next `git commit`.
    ///
    /// The "clean worktree" no-op branch is mandatory: an agent that
    /// already committed (the fake-claude shim, or a real claude run
    /// that explicitly committed) must not produce a second empty
    /// commit on top, both because empty commits muddy the design PR's
    /// changelog and because the call is on a hot retry path.
    fn commit_all_if_dirty(&self, worktree_path: &Path, message: &str) -> Result<()>;

    /// Push `branch` from `worktree_path` to its configured `origin` remote
    /// so the upcoming tracker-side action (PR creation, review-thread
    /// reply) observes the worktree's commits.
    ///
    /// Mirrors `git push -u origin {branch}` executed with `worktree_path`
    /// as the working directory; the `-u` flag sets upstream tracking on
    /// the first push so subsequent operator-side `git pull` / `git status`
    /// in the worktree behave normally.
    ///
    /// Per `docs/architecture/decision.md`, `Push` is fail-fast within the
    /// `post_processing` chain: a non-zero exit (auth failure, network
    /// outage, non-fast-forward, etc.) must surface as `Err` so Execute
    /// stops the chain and `acted_on_output` stays `false` for retry on
    /// the next cycle.
    fn push(&self, worktree_path: &Path, branch: &str) -> Result<()>;

    /// Remove the worktree at `path` from disk, including the git-side
    /// metadata in `.git/worktrees/`. Used by Execute to carry out
    /// [`crate::domain::decision::GitAction::CleanupWorktree`] for
    /// `Completed` issues.
    ///
    /// Adapters mirror `git worktree remove --force {path}`. The
    /// `--force` flag matches the legacy implementation's contract: a Completed-state
    /// cleanup must succeed even if the worktree carries
    /// agent-introduced uncommitted changes that would otherwise block
    /// `git worktree remove`. Adapters must treat a missing path as
    /// success (idempotent removal) so a redundant cycle does not
    /// error: per `docs/architecture/decision.md` the persistent
    /// `CleanupWorktree` action keeps re-firing until the row's
    /// `worktree_path` is cleared, and a transient failure between
    /// disk removal and the DB write must be safe to retry.
    ///
    /// `git_actions` are best-effort per
    /// `docs/architecture/decision.md`'s "Fail-fast vs best-effort"
    /// table: an `Err` here is logged and the dispatcher continues to
    /// the next action, leaving `Issue.worktree_path` populated so the
    /// next cycle re-emits `CleanupWorktree`.
    fn cleanup_worktree(&self, path: &Path) -> Result<()>;

    /// Force-delete the local branch `branch_name` from the parent
    /// repository. Mirrors `git branch -D {branch_name}` executed at
    /// the repo root the adapter is configured against.
    ///
    /// Used by `cupola reset --hard` to remove the
    /// `cupola/{feature_name}/{main,design}` branches that the workspace
    /// init flow created. Per `docs/commands/reset.md`'s "What `--hard`
    /// does" → "Branches" step, the call is best-effort: a non-existent
    /// branch is *not* an error the caller needs to abort on. Adapters
    /// surface the underlying `git` failure verbatim so the caller can
    /// log it as a warning and continue.
    ///
    /// `-D` (force) rather than `-d` (safe) matches the documented
    /// semantics — a hard reset is precisely the case where the
    /// operator wants the branch gone regardless of whether its tip is
    /// merged into an upstream. Leaving a stale branch around would
    /// also defeat the purpose of the cleanup, because smart-routing on
    /// the next `cupola init` for the same feature could pick it up.
    fn delete_local_branch(&self, branch_name: &str) -> Result<()>;

    /// Delete the remote branch `branch_name` from `origin`. Mirrors
    /// `git push origin --delete {branch_name}`.
    ///
    /// Used by `cupola reset --hard` to clean up the remote
    /// `cupola/{feature_name}/{main,design}` branches that the
    /// workspace init flow + post-processing chain published. Before
    /// issue #232 the remote side was unspecified; now that
    /// `initialize_workspace` pushes `cupola/{feature}/main` at init
    /// time (issue #230 / PR #231) and the post-processing chain
    /// pushes the design branch, hard reset must clear both remote
    /// refs to keep the documented "no trace left" semantic of
    /// `--hard`.
    ///
    /// Same best-effort contract as [`Self::delete_local_branch`]:
    /// the call is `Err` on any non-zero exit from `git`, and the
    /// `cupola reset --hard` use case is responsible for absorbing
    /// the "remote ref does not exist" / "unmatched refspec" case
    /// as benign (the branch was already deleted out-of-band, or
    /// was never pushed). Keeping the classification at the use-case
    /// layer mirrors how [`Self::delete_local_branch`] composes with
    /// `is_branch_not_found` in `src/application/reset.rs`, so a
    /// future git wording change only has to be patched in one place.
    /// Genuine adapter failures (network outage, auth rejection)
    /// propagate verbatim so the reset dispatcher can log them as
    /// warnings and continue with the rest of the cleanup.
    fn delete_remote_branch(&self, branch_name: &str) -> Result<()>;
}
