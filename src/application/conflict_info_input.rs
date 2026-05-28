//! Frozen-input materialization for the `impl-fix` skill's
//! `conflict_info.txt`.
//!
//! Authoritative for: the conflict-cause half of `*Fix`'s per-skill
//! input contract in `docs/architecture/agent-runner.md`. When Decide
//! emits an `ImplFix` spawn whose `causes` carry
//! [`FixingCause::Conflict`][cause], the cycle dispatcher
//! [`build_inputs_for_spawn`][build] writes this file alongside
//! `review_threads.json` / `ci_errors.txt` so the agent can identify
//! which branches participated in the merge it is about to resolve.
//!
//! Like the sibling modules ([`super::fix_input`] /
//! [`super::ci_errors_input`]), this is the **pure** transformation
//! step: structured input (`head_branch`, `base_branch`,
//! `default_branch`) → byte payload the runner adapter writes to
//! `{worktree}/.cupola/inputs/conflict_info.txt`. The pre-merge git
//! plumbing (`worktree.fetch()` + `worktree.merge()`) is owned by the
//! cycle dispatcher — the worktree carries the conflict markers, and
//! this file carries the metadata the agent needs to reason about
//! them.
//!
//! ## Format
//!
//! Ported verbatim from cupola-old's `write_conflict_info_input`
//! (`cupola-old/src/application/io.rs:181-196`):
//!
//! ```text
//! # Conflict Information
//!
//! head_branch: <head>
//! base_branch: <base>
//! default_branch: <default>
//! ```
//!
//! The trailing newline is included so the rendered file is a POSIX
//! text file. The byte shape is stable: every call produces the same
//! four-line structure regardless of input contents.
//!
//! [build]: crate::application::cycle
//! [cause]: crate::domain::process_run::FixingCause::Conflict

/// Branch metadata the agent uses to describe the merge it is about
/// to resolve. Mirrors `cupola-old`'s `ConflictInfo` so the field
/// names line up with the rendered file's body.
///
/// - `head_branch`: the PR's head ref (the branch the fix-skill is
///   working on, e.g. `cupola/issue-123/main`).
/// - `base_branch`: the PR's base ref (typically the repo's
///   `default_branch`, but separate so a non-default base PR also
///   renders meaningfully).
/// - `default_branch`: the repo's default branch (the ref we just
///   fetched + tried to merge into the worktree).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictInfo {
    pub head_branch: String,
    pub base_branch: String,
    pub default_branch: String,
}

/// Render `conflict_info.txt` from a [`ConflictInfo`] record.
///
/// Pure function: no I/O, no clock, no DB. The byte payload is what
/// `application::cycle::build_inputs_for_spawn` puts into the
/// [`InputBundle`][bundle] under `conflict_info.txt`.
///
/// [bundle]: crate::application::port::agent_runner::InputBundle
pub fn materialize_conflict_info_txt(info: &ConflictInfo) -> Vec<u8> {
    format!(
        "# Conflict Information\n\nhead_branch: {}\nbase_branch: {}\ndefault_branch: {}\n",
        info.head_branch, info.base_branch, info.default_branch,
    )
    .into_bytes()
}

#[cfg(test)]
mod tests {
    //! Tests return `anyhow::Result<()>` so the repo-wide
    //! `unwrap_used = "deny"` / `expect_used = "deny"` lints stay
    //! happy without sprinkling `.expect(...)` over the UTF-8 decode
    //! step — mirroring the convention in `fix_input.rs::tests`.
    use anyhow::Result;

    use super::*;

    #[test]
    fn renders_the_documented_four_line_shape() -> Result<()> {
        let info = ConflictInfo {
            head_branch: "cupola/issue-7/main".to_string(),
            base_branch: "main".to_string(),
            default_branch: "main".to_string(),
        };
        let bytes = materialize_conflict_info_txt(&info);
        let s = String::from_utf8(bytes)?;
        assert_eq!(
            s,
            "# Conflict Information\n\nhead_branch: cupola/issue-7/main\nbase_branch: main\ndefault_branch: main\n",
            "rendered body must match the cupola-old format byte-for-byte",
        );
        Ok(())
    }

    #[test]
    fn distinct_base_and_default_branches_render_separately() -> Result<()> {
        // A PR that targets a non-default base (e.g. a release branch)
        // must still surface both refs so the agent can tell them
        // apart. `base_branch == default_branch` is the common case
        // but not the only one.
        let info = ConflictInfo {
            head_branch: "feature/x".to_string(),
            base_branch: "release/1.2".to_string(),
            default_branch: "main".to_string(),
        };
        let bytes = materialize_conflict_info_txt(&info);
        let s = String::from_utf8(bytes)?;
        assert!(s.contains("base_branch: release/1.2"));
        assert!(s.contains("default_branch: main"));
        Ok(())
    }
}
