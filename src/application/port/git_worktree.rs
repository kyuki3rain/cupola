//! Git worktree port consumed by [`crate::application::workspace`].
//!
//! Authoritative for: the subset of git plumbing that
//! `LocalAction::InitializeWorkspace` (T4.1+) needs to create
//! `.cupola/worktrees/{feature_name}` plus the `cupola/{feature}/main` and
//! `cupola/{feature}/design` branches.
//!
//! The trait is intentionally narrow: T4.2 only needs to create a worktree
//! tied to a new branch and then create a second branch inside that
//! worktree. Later init-flow slices (push, fetch, pull, merge, checkout,
//! delete) extend this contract one method at a time as their use cases
//! land — see the analogous narrow-then-grow shape used by
//! [`crate::application::port::tracker::Tracker`].

use std::path::Path;

use anyhow::Result;

/// Local git operations needed by the workspace initialization use case.
///
/// All paths are passed in absolute form by callers; the adapter resolves
/// them against its configured repository root if needed.
pub trait GitWorktree: Send + Sync {
    /// Create a new git worktree at `path`, checked out on a freshly created
    /// `branch` that points at `start_point`.
    ///
    /// Mirrors `git worktree add -b {branch} {path} {start_point}`. The
    /// adapter is responsible for surfacing a meaningful error if `path`
    /// already exists or if `branch` already exists; T4.2's caller relies on
    /// the freshly-created semantics so existing-path re-use is left to the
    /// resume slices that introduce it.
    fn create_worktree(&self, path: &Path, branch: &str, start_point: &str) -> Result<()>;

    /// Create `branch` inside an existing `worktree_path` and check it out.
    ///
    /// Mirrors `git checkout -b {branch}` executed with `worktree_path` as
    /// the working directory. The adapter must reject the call if the
    /// branch already exists so the use case sees a clean failure rather
    /// than silently switching to a stale ref.
    fn create_branch(&self, worktree_path: &Path, branch: &str) -> Result<()>;
}
