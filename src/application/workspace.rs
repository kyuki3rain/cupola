//! Workspace initialization use case.
//!
//! Authoritative for: the worktree+branch+spec-scaffold portion of
//! `LocalAction::InitializeWorkspace` per `docs/architecture/polling-loop.md`
//! Phase 6 ("create `.cupola/worktrees/{feature_name}/`" + "create local
//! branches" + "scaffold spec files"). `Issue.worktree_path` persistence
//! and init-error bookkeeping (T4.4+) are handled by their own slices and
//! intentionally stay out of this module.
//!
//! ## Branch naming
//!
//! Branch names follow the `cupola/{feature_name}/{role}` convention used
//! by `cupola-old` and re-affirmed by the docs:
//!
//! - `cupola/{feature}/main`  — the integration branch for this feature,
//!   created off `start_point` (typically the repo's default branch ref).
//! - `cupola/{feature}/design` — the design-phase working branch, created
//!   off `cupola/{feature}/main` inside the new worktree and left checked
//!   out so the first design spawn (Slice 5+) starts on the right ref
//!   without an extra checkout.
//!
//! ## Worktree path
//!
//! The worktree path is `{repo_root}/.cupola/worktrees/{feature_name}`,
//! per `docs/commands/init.md`'s `.cupola/.gitignore` (which already
//! excludes `worktrees/` so the per-feature checkouts never leak into the
//! parent repo's index).
//!
//! ## Spec scaffold path
//!
//! The spec scaffold lives **inside** the worktree at
//! `{worktree_path}/.cupola/specs/{feature_name}/`. That placement is
//! deliberate: the design agent (Slice 5+) commits these files on the
//! `cupola/{feature}/design` branch, the design PR carries them into the
//! parent repo's `.cupola/specs/` tree, and the impl agent reads them as
//! ordinary worktree input per `docs/architecture/agent-runner.md`.
//! Scaffolding directly into the parent repo root would either bypass the
//! design branch (and skip review) or require a separate copy step, both
//! of which the current architecture intentionally avoids.
//!
//! ## Production wiring is deferred on purpose
//!
//! As with the other Slice 4 surfaces, `initialize_workspace` has no
//! production caller in this slice — Execute is not yet wired to dispatch
//! `LocalAction::InitializeWorkspace`. Today this use case is exercised
//! end-to-end only by `tests/initialize_workspace.rs`. The Execute
//! integration is the explicit job of the next slices.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, Result, bail};

use crate::application::init::CUPOLA_DIR;
use crate::application::port::git_worktree::GitWorktree;

/// Subdirectory under `.cupola/` that hosts every per-feature worktree.
/// Centralised so future slices (cleanup, doctor, reset) and tests refer
/// to the same constant rather than re-duplicating the string literal.
pub const WORKTREES_SUBDIR: &str = "worktrees";

/// Subdirectory under `.cupola/` that hosts every per-feature spec
/// scaffold. Mirrors the `.cupola/specs/` constant used by `cupola init`
/// (`crate::application::init::SPECS_DIR`); kept as a separate constant
/// here because the workspace use case writes specs *inside the worktree*
/// (`{worktree}/.cupola/specs/`), not at the repo root.
pub const SPECS_SUBDIR: &str = "specs";

/// Files written by the spec scaffold step, in
/// `(file_name, default_contents)` form. The list mirrors
/// `docs/architecture/data-model.md`'s `.cupola/specs/{feature_name}/`
/// layout: `spec.json` carries machine-readable metadata; the three
/// markdown files are minimal section headers that the design / impl
/// agents fill in on later cycles. Default contents are intentionally
/// terse because no consumer in the current MVP reads them — what matters
/// is that the files exist on the design branch so the agents have stable
/// paths to write to.
const SCAFFOLD_FILES: &[(&str, &str)] = &[
    ("spec.json", SPEC_JSON_TEMPLATE),
    ("requirements.md", "# Requirements\n"),
    ("design.md", "# Design\n"),
    ("tasks.md", "# Tasks\n"),
];

/// Default contents for `spec.json`. Carries `feature_name` so a future
/// schema reader can identify the scaffold without re-deriving the name
/// from the directory; everything else stays out of MVP scope.
const SPEC_JSON_TEMPLATE: &str = "{\n  \"feature_name\": \"{{FEATURE_NAME}}\"\n}\n";

/// Successful outcome of [`initialize_workspace`].
///
/// The struct intentionally only carries the artifacts the workspace use
/// case commits to today (T4.2 worktree+branches and T4.3 spec scaffold).
/// `Issue.worktree_path` persistence (T4.4) reads `worktree_path` from
/// here when it lands; frozen-issue snapshot writes belong to their own
/// slice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InitializedWorkspace {
    /// Absolute path of the new worktree
    /// (`{repo_root}/.cupola/worktrees/{feature_name}`).
    pub worktree_path: PathBuf,
    /// Name of the feature's integration branch
    /// (`cupola/{feature_name}/main`).
    pub main_branch: String,
    /// Name of the design-phase working branch
    /// (`cupola/{feature_name}/design`), checked out inside the new
    /// worktree on success.
    pub design_branch: String,
    /// Absolute path of the per-feature spec scaffold
    /// (`{worktree_path}/.cupola/specs/{feature_name}`). The four files
    /// listed in `docs/architecture/data-model.md` are guaranteed to
    /// exist under this directory on success.
    pub spec_dir: PathBuf,
}

/// Create the worktree and the main / design branches for one feature.
///
/// `start_point` is the git ref the `cupola/{feature_name}/main` branch is
/// created from. Callers pass a plain ref name — typically the repository's
/// default branch (e.g. `"main"`) or its remote-tracking equivalent
/// (e.g. `"origin/main"`). Computing that value from `Config` is the
/// caller's responsibility so this use case stays decoupled from the config
/// layer.
///
/// On success the worktree exists at
/// `{repo_root}/.cupola/worktrees/{feature_name}` with
/// `cupola/{feature_name}/design` checked out, and both branches are
/// available locally. The function returns the resulting paths so the
/// future Execute wiring (T4.4) can persist `Issue.worktree_path` without
/// re-deriving it.
///
/// On failure the partial state is left in place (e.g. a created
/// worktree but a failed second-branch checkout); cleanup is the
/// responsibility of the future retry / `cupola reset --hard` paths,
/// which is consistent with the polling-loop spec's "increment
/// `init_failure_count` and stop this issue's Execute path immediately"
/// failure semantics.
pub fn initialize_workspace<W>(
    worktree: &W,
    repo_root: &Path,
    feature_name: &str,
    start_point: &str,
) -> Result<InitializedWorkspace>
where
    W: GitWorktree + ?Sized,
{
    validate_feature_name(feature_name)?;

    let worktree_path = worktree_path_for(repo_root, feature_name);
    let main_branch = format!("cupola/{feature_name}/main");
    let design_branch = format!("cupola/{feature_name}/design");

    // Step 1: create the worktree on the new main branch. `git worktree
    // add -b` both creates the branch off `start_point` and checks it out
    // in the new worktree directory in one atomic command, so we do not
    // have to undo a half-created branch if the worktree creation fails.
    worktree.create_worktree(&worktree_path, &main_branch, start_point)?;

    // Step 2: branch the design ref off the freshly created main and
    // leave it checked out. Running `checkout -b` inside the worktree
    // means the new branch starts at the worktree's HEAD, which is the
    // commit `start_point` resolved to in step 1 — i.e. exactly the same
    // tip as `cupola/{feature_name}/main`.
    worktree.create_branch(&worktree_path, &design_branch)?;

    // Step 3: scaffold the spec files inside the worktree on the design
    // branch. Done last because the worktree must already exist for the
    // path to resolve, and on the design branch so the design agent's
    // first commit owns the scaffold.
    let spec_dir = scaffold_specs(&worktree_path, feature_name)?;

    Ok(InitializedWorkspace {
        worktree_path,
        main_branch,
        design_branch,
        spec_dir,
    })
}

/// Create `.cupola/specs/{feature_name}/` inside `worktree_path` and
/// populate it with the files listed by [`SCAFFOLD_FILES`].
///
/// Idempotent: an existing directory is left in place, and existing files
/// are preserved (not overwritten). This matters because the polling
/// loop's init-failure semantics may re-enter Execute after a partial
/// success — for example, the worktree and branches were created on a
/// previous cycle but the loop crashed before persisting
/// `Issue.worktree_path`. Re-running the scaffold step in that situation
/// must not stomp anything the design agent (or a manual user edit)
/// already wrote.
///
/// Errors propagate as `anyhow::Error` so the caller can record them via
/// the future `Issue.last_init_error` field (T4.5+) without translating a
/// custom error enum.
pub fn scaffold_specs(worktree_path: &Path, feature_name: &str) -> Result<PathBuf> {
    validate_feature_name(feature_name)?;

    let spec_dir = spec_dir_for(worktree_path, feature_name);
    fs::create_dir_all(&spec_dir).with_context(|| {
        format!(
            "failed to create spec scaffold directory at {}",
            spec_dir.display(),
        )
    })?;

    for (file_name, template) in SCAFFOLD_FILES {
        let path = spec_dir.join(file_name);
        write_if_absent(&path, &render_template(template, feature_name))?;
    }

    Ok(spec_dir)
}

fn worktree_path_for(repo_root: &Path, feature_name: &str) -> PathBuf {
    repo_root
        .join(CUPOLA_DIR)
        .join(WORKTREES_SUBDIR)
        .join(feature_name)
}

fn spec_dir_for(worktree_path: &Path, feature_name: &str) -> PathBuf {
    worktree_path
        .join(CUPOLA_DIR)
        .join(SPECS_SUBDIR)
        .join(feature_name)
}

/// Substitute `{{FEATURE_NAME}}` placeholders in scaffold templates.
/// Kept as a tiny inline helper instead of pulling in a templating crate
/// because the substitution surface today is a single token; if the
/// scaffold grows more variables this is the place to expand.
fn render_template(template: &str, feature_name: &str) -> String {
    template.replace("{{FEATURE_NAME}}", feature_name)
}

/// Write `contents` to `path` only if no entry exists there yet. Mirrors
/// the behaviour of `application::init::create_file_if_absent` so the
/// scaffold step composes the same idempotency contract as the rest of
/// the init surface, but kept as a private helper here to avoid leaking
/// `InitError` into the workspace use case.
fn write_if_absent(path: &Path, contents: &str) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => fs::write(path, contents)
            .with_context(|| format!("failed to write spec scaffold file at {}", path.display())),
        Err(err) => Err(anyhow::Error::from(err).context(format!(
            "failed to stat spec scaffold path {}",
            path.display(),
        ))),
    }
}

/// Reject `feature_name` values that would either escape
/// `.cupola/worktrees/` on disk or be misread by `git`'s argument parser
/// once they appear inside the derived branch names. Path-component checks
/// catch absolute paths, parent-dir traversal, current-dir, and per-host
/// drive prefixes in one pass; the explicit separator/NUL guard handles
/// hosts whose component parser keeps backslashes as a normal character;
/// the leading-dash guard prevents a name like `-rf` from being parsed as
/// a flag by `git checkout -b` or `git worktree add -b`.
fn validate_feature_name(name: &str) -> Result<()> {
    if name.is_empty() {
        bail!("feature_name must not be empty");
    }
    if name.starts_with('-') {
        bail!("feature_name must not start with '-': {name:?}");
    }
    if name.contains('/') || name.contains('\\') || name.contains('\0') {
        bail!("feature_name must not contain path separators or NUL: {name:?}");
    }
    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(()),
        _ => bail!("feature_name must be a single normal path segment: {name:?}"),
    }
}

#[cfg(test)]
mod tests {
    //! Unit tests for the use case's orchestration contract.
    //!
    //! The `tests/initialize_workspace.rs` integration test pins the
    //! end-to-end shape against a real git repo; the unit tests below
    //! lock in the half of the contract that integration cannot reach
    //! without ambiguity:
    //!
    //! - the exact ordering of port calls (so a future regression that
    //!   reorders `create_worktree` and `create_branch` would surface
    //!   here, not just downstream when the design branch ends up
    //!   pointed at the wrong commit), and
    //! - propagation of port errors as plain `Err` (Execute relies on
    //!   this for the init-failure bookkeeping wired by T4.4+).
    use std::path::Path;
    use std::sync::Mutex;

    use anyhow::anyhow;
    use tempfile::TempDir;

    use super::*;

    /// Records every port call so the orchestration contract can be
    /// asserted by ordering instead of by side-effect inspection.
    #[derive(Default)]
    struct RecordingWorktree {
        calls: Mutex<Vec<String>>,
        fail_create_branch: bool,
        fail_create_worktree: bool,
    }

    impl RecordingWorktree {
        fn calls(&self) -> Vec<String> {
            self.calls
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_default()
        }
    }

    impl GitWorktree for RecordingWorktree {
        fn create_worktree(&self, path: &Path, branch: &str, start_point: &str) -> Result<()> {
            if let Ok(mut guard) = self.calls.lock() {
                guard.push(format!(
                    "create_worktree:{}:{branch}:{start_point}",
                    path.display(),
                ));
            }
            if self.fail_create_worktree {
                return Err(anyhow!("simulated worktree failure"));
            }
            Ok(())
        }

        fn create_branch(&self, worktree_path: &Path, branch: &str) -> Result<()> {
            if let Ok(mut guard) = self.calls.lock() {
                guard.push(format!(
                    "create_branch:{}:{branch}",
                    worktree_path.display(),
                ));
            }
            if self.fail_create_branch {
                return Err(anyhow!("simulated branch failure"));
            }
            Ok(())
        }
    }

    #[test]
    fn calls_create_worktree_then_create_branch_with_expected_arguments() {
        // Use a real temp dir for `repo_root` because the spec-scaffold step
        // (T4.3) writes into `{worktree}/.cupola/specs/{feature}/`. A stub
        // `Path::new("/repo")` would let the recording mock pass but the
        // scaffold's `fs::create_dir_all` would fail with EACCES/ENOENT and
        // mask the orchestration assertion below.
        let Ok(tmp) = TempDir::new() else {
            panic!("temp dir for repo_root must succeed");
        };
        let repo_root = tmp.path();
        let worktree = RecordingWorktree::default();

        let Ok(outcome) = initialize_workspace(&worktree, repo_root, "issue-7", "main") else {
            panic!("recording worktree must return Ok");
        };

        let expected_wt = repo_root.join(".cupola/worktrees/issue-7");
        assert_eq!(outcome.worktree_path, expected_wt);
        assert_eq!(outcome.main_branch, "cupola/issue-7/main");
        assert_eq!(outcome.design_branch, "cupola/issue-7/design");
        assert_eq!(
            outcome.spec_dir,
            expected_wt.join(".cupola/specs/issue-7"),
            "outcome must report the worktree-internal spec dir",
        );

        assert_eq!(
            worktree.calls(),
            vec![
                format!(
                    "create_worktree:{}:cupola/issue-7/main:main",
                    expected_wt.display(),
                ),
                format!(
                    "create_branch:{}:cupola/issue-7/design",
                    expected_wt.display(),
                ),
            ],
            "main branch must be created via worktree add first, design branch second",
        );
    }

    #[test]
    fn surfaces_create_worktree_error_without_attempting_create_branch() {
        let worktree = RecordingWorktree {
            fail_create_worktree: true,
            ..RecordingWorktree::default()
        };

        let result = initialize_workspace(&worktree, Path::new("/repo"), "issue-7", "main");

        assert!(
            result.is_err(),
            "create_worktree failure must propagate as Err",
        );
        let calls = worktree.calls();
        assert_eq!(
            calls.len(),
            1,
            "design branch must NOT be attempted when worktree creation fails: {calls:?}",
        );
    }

    #[test]
    fn surfaces_create_branch_error_after_successful_worktree_creation() {
        let worktree = RecordingWorktree {
            fail_create_branch: true,
            ..RecordingWorktree::default()
        };

        let result = initialize_workspace(&worktree, Path::new("/repo"), "issue-7", "main");

        assert!(
            result.is_err(),
            "create_branch failure must propagate as Err so Execute can record init failure",
        );
        let calls = worktree.calls();
        assert_eq!(
            calls.len(),
            2,
            "create_branch must run after a successful create_worktree: {calls:?}",
        );
    }

    #[test]
    fn rejects_feature_names_that_could_escape_or_be_misread() {
        // Each input either escapes `.cupola/worktrees/` on disk (absolute
        // path, parent-dir, embedded separator) or would be re-parsed by
        // `git`'s argument splitter (leading dash) once it lands in a
        // branch-name argument. The use case must reject all of them
        // before any port call is attempted.
        let worktree = RecordingWorktree::default();
        let bad_names = [
            "",
            ".",
            "..",
            "/abs",
            "../escape",
            "feat/sub",
            "feat\\sub",
            "-rf",
            "with\0nul",
        ];

        for name in bad_names {
            let result = initialize_workspace(&worktree, Path::new("/repo"), name, "main");
            assert!(
                result.is_err(),
                "feature_name {name:?} must be rejected before any port call",
            );
        }

        assert!(
            worktree.calls().is_empty(),
            "validation must short-circuit before the port is touched: {:?}",
            worktree.calls(),
        );
    }

    #[test]
    fn passes_caller_supplied_start_point_through_to_port() {
        // Real temp dir so the post-orchestration scaffold step does not
        // error out before the recording mock has a chance to capture the
        // start_point argument we are asserting on.
        let Ok(tmp) = TempDir::new() else {
            panic!("temp dir for repo_root must succeed");
        };
        let worktree = RecordingWorktree::default();

        if let Err(error) = initialize_workspace(&worktree, tmp.path(), "issue-9", "origin/develop")
        {
            panic!("recording worktree must return Ok, got error: {error}");
        }

        let calls = worktree.calls();
        assert!(
            calls
                .iter()
                .any(|call| call.contains(":cupola/issue-9/main:origin/develop")),
            "start_point must reach the port verbatim, got: {calls:?}",
        );
    }

    /// Lock the precise file list of the spec scaffold at the unit-test
    /// layer so a future rename surfaces here without needing the real git
    /// CLI integration test to run. Mirrors the file names asserted by
    /// `tests/initialize_workspace.rs::initialize_workspace_scaffolds_spec_directory_inside_worktree`.
    #[test]
    fn scaffold_specs_writes_the_documented_files_under_the_worktree() {
        let Ok(tmp) = TempDir::new() else {
            panic!("temp dir for worktree must succeed");
        };
        let worktree_path = tmp.path();

        let Ok(spec_dir) = scaffold_specs(worktree_path, "issue-42") else {
            panic!("scaffold must succeed on temp dir");
        };

        assert_eq!(
            spec_dir,
            worktree_path.join(".cupola/specs/issue-42"),
            "scaffold must report the canonical worktree-internal spec dir",
        );
        for file in ["spec.json", "requirements.md", "design.md", "tasks.md"] {
            assert!(
                spec_dir.join(file).is_file(),
                "missing scaffolded file: {file}",
            );
        }

        // `spec.json` must include the rendered feature_name so a future
        // schema reader can identify the scaffold without re-deriving it
        // from the directory layout.
        let Ok(spec_json) = std::fs::read_to_string(spec_dir.join("spec.json")) else {
            panic!("spec.json must be readable after scaffold");
        };
        assert!(
            spec_json.contains("\"feature_name\": \"issue-42\""),
            "spec.json must render the feature_name placeholder, got: {spec_json}",
        );
    }
}
