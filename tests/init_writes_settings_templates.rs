//! Integration coverage for `cupola init` writing bundled template
//! files under `.cupola/settings/templates/`.
//!
//! Authoritative for: `docs/commands/init.md` step 7 and the
//! `.cupola/settings/templates/*` row of the `--upgrade` table in the
//! same document. Templates are nested (`specs/`, `steering/`,
//! `steering-custom/`) so this test also doubles as coverage that
//! `install_assets` creates the intermediate subdirectories.

mod common;

use common::{TestResult, git_init, run_cmd};
use cupola::application::init::CUPOLA_DIR;
use cupola::application::init::assets::{
    SETTINGS_SUBDIR, SETTINGS_TEMPLATES, SETTINGS_TEMPLATES_SUBDIR,
};
use tempfile::TempDir;

#[test]
fn init_installs_every_bundled_template_with_embedded_contents() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let output = run_cmd(tmp.path(), &["init"])?;
    assert!(
        output.status.success(),
        "expected `cupola init` to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let templates_dir = tmp
        .path()
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(SETTINGS_TEMPLATES_SUBDIR);
    assert!(
        templates_dir.is_dir(),
        "expected templates directory at {}",
        templates_dir.display(),
    );

    // Acceptance criterion: every bundled file exists under
    // `.cupola/settings/templates/<subdir>/<name>` after a fresh
    // init, with bytes equal to the embedded bundle.
    for template in SETTINGS_TEMPLATES {
        let path = templates_dir.join(template.relative_path);
        let on_disk = std::fs::read_to_string(&path)?;
        assert_eq!(
            on_disk, template.contents,
            "template {} on disk diverges from the embedded bundle",
            template.relative_path,
        );
    }

    Ok(())
}

/// Templates ship with nested subdirectories (`specs/`, `steering/`,
/// `steering-custom/`). A regression that ran the file-write loop
/// without first creating the intermediate dirs would surface as a
/// `NotFound` write error here.
#[test]
fn init_creates_nested_template_subdirectories() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let output = run_cmd(tmp.path(), &["init"])?;
    assert!(output.status.success(), "init must succeed");

    let templates_dir = tmp
        .path()
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(SETTINGS_TEMPLATES_SUBDIR);
    for sub in ["specs", "steering", "steering-custom"] {
        let path = templates_dir.join(sub);
        assert!(
            path.is_dir(),
            "expected templates subdirectory at {}",
            path.display(),
        );
    }

    Ok(())
}

/// A hostile checkout that pre-seeds `.cupola/settings/templates/specs`
/// as a symlink pointing outside the repository must not coax `cupola
/// init` into writing template bytes through the symlink target. The
/// flat `init_rejects_symlinked_dot_claude_and_does_not_write_through_target`
/// case in `tests/init_assets.rs` already covers the top-level
/// `.claude` symlink; this case covers the nested-subdir variant the
/// templates layout introduces — a regression that fell back to
/// `fs::create_dir_all` on intermediate template components would
/// silently materialise `specs/design.md` etc. inside the symlink
/// target.
#[cfg(unix)]
#[test]
fn init_rejects_symlinked_templates_subdir_and_does_not_write_through_target() -> TestResult {
    use std::os::unix::fs::symlink;

    let repo = TempDir::new()?;
    let target = TempDir::new()?;
    git_init(repo.path())?;

    // Pre-seed `.cupola/settings/templates/specs` as a symlink. We have
    // to create the parent chain by hand because `cupola init` would
    // otherwise create `.cupola/settings/templates` itself and the
    // symlink would land inside that fresh directory.
    let templates_dir = repo
        .path()
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(SETTINGS_TEMPLATES_SUBDIR);
    std::fs::create_dir_all(&templates_dir)?;
    symlink(target.path(), templates_dir.join("specs"))?;

    let output = run_cmd(repo.path(), &["init"])?;
    assert!(
        !output.status.success(),
        "init must fail when a nested template subdir is a symlink; \
         stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    // The symlink target must be untouched. A regression that re-introduced
    // `fs::create_dir_all` on the nested chain would silently create
    // `design.md` and the other `specs/*` template files inside `target`.
    for leaked in ["design.md", "init.json", "requirements.md", "tasks.md"] {
        let path = target.path().join(leaked);
        assert!(
            !path.exists(),
            "template bytes were written through the templates/specs symlink to {}",
            path.display(),
        );
    }

    Ok(())
}
