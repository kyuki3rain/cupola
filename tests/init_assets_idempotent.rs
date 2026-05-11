//! Re-running `cupola init` must leave already-installed Claude Code
//! assets untouched. Without `--upgrade`, the rule is "create what is
//! missing, never overwrite" so a user editing a skill file (or
//! pinning the bundle to an older version they trust) cannot have
//! their work clobbered by an idle `init` invocation.
//!
//! Authoritative for: `docs/commands/init.md` "Idempotency" section.

mod common;

use common::{TestResult, git_init, run_cmd};
use cupola::application::init::assets::{
    SETTINGS_SUBDIR, SKILLS, SKILLS_RELATIVE_DIR, VERSION_FILE,
};
use tempfile::TempDir;

#[test]
fn second_init_preserves_user_edits_to_installed_skills() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(
        first.status.success(),
        "first `cupola init` failed: {}",
        String::from_utf8_lossy(&first.stderr),
    );

    // Simulate the user customising every installed skill. The body
    // includes a marker the bundled version does not contain so a
    // silent overwrite would be visible by content alone.
    let skills_dir = tmp.path().join(SKILLS_RELATIVE_DIR);
    let custom = "# customised by user — must not be overwritten\n";
    for skill in SKILLS {
        std::fs::write(skills_dir.join(skill.relative_path), custom)?;
    }

    let second = run_cmd(tmp.path(), &["init"])?;
    assert!(
        second.status.success(),
        "second `cupola init` failed: {}",
        String::from_utf8_lossy(&second.stderr),
    );

    for skill in SKILLS {
        let path = skills_dir.join(skill.relative_path);
        let after = std::fs::read_to_string(&path)?;
        assert_eq!(
            after, custom,
            "user-edited skill {} was overwritten by re-init",
            skill.relative_path,
        );
    }

    Ok(())
}

#[test]
fn second_init_preserves_pinned_version_marker() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(first.status.success(), "first init must succeed");

    // Pin a version string that intentionally disagrees with the
    // currently bundled value. A silent overwrite would erase the
    // operator's record of which bundle they last accepted, which is
    // exactly the signal `cupola doctor` consumes to recommend
    // `cupola init --upgrade`.
    let version_path = tmp
        .path()
        .join(".cupola")
        .join(SETTINGS_SUBDIR)
        .join(VERSION_FILE);
    let pinned = "v0.0.1-user-pinned";
    std::fs::write(&version_path, pinned)?;

    let second = run_cmd(tmp.path(), &["init"])?;
    assert!(second.status.success(), "second init must succeed");

    let after = std::fs::read_to_string(&version_path)?;
    assert_eq!(
        after, pinned,
        "user-pinned `.version` was overwritten by re-init",
    );

    Ok(())
}
