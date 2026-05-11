//! Integration coverage for `cupola init --upgrade`.
//!
//! Authoritative for: `docs/commands/init.md` "--upgrade" section, which
//! defines the file classes: Cupola-managed (skill files,
//! `.cupola/.gitignore`, the `.version` marker) are overwritten when
//! their on-disk contents drift from the bundled latest; user-owned
//! files (`.cupola/cupola.toml`, anything under `.cupola/specs/`) are
//! preserved even after the operator explicitly opted into an upgrade.
//!
//! The tests run the compiled `cupola` binary against a freshly
//! `git init`-ed temp directory so the real CLI surface (flag parsing,
//! the embedded asset bundle, the use-case branch picked by the flag)
//! is exercised end-to-end. A unit-level test in
//! `application::init` would only cover the helper functions and miss
//! a regression in the clap → use-case wiring.

mod common;

use common::{TestResult, git_init, run_cmd};
use cupola::application::init::assets::{
    BUNDLED_VERSION, SETTINGS_SUBDIR, SKILLS, SKILLS_RELATIVE_DIR, VERSION_FILE,
};
use cupola::application::init::{CUPOLA_DIR, GITIGNORE_FILE, SPECS_DIR};
use tempfile::TempDir;

/// `cupola init --upgrade` must restore every Cupola-managed skill file
/// whose on-disk content has drifted from the embedded bundle.
///
/// This is the headline contract advertised by `cupola doctor`'s
/// `assets version` warning: telling an operator to run
/// `cupola init --upgrade` means nothing if the command leaves stale
/// skill bodies in place.
#[test]
fn upgrade_overwrites_drifted_skill_files() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    // First-run init lays down the bundled skill files at their canonical
    // paths so the upgrade pass has something to drift from.
    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(
        first.status.success(),
        "first `cupola init` failed: {}",
        String::from_utf8_lossy(&first.stderr),
    );

    // Simulate every skill drifting from the bundle. The marker line is
    // not a substring of any embedded skill, so a silent "leave as-is"
    // regression in `--upgrade` would surface as a content mismatch
    // below.
    let skills_dir = tmp.path().join(SKILLS_RELATIVE_DIR);
    let drifted = "# stale bundle — must be replaced by --upgrade\n";
    for skill in SKILLS {
        std::fs::write(skills_dir.join(skill.relative_path), drifted)?;
    }

    let upgrade = run_cmd(tmp.path(), &["init", "--upgrade"])?;
    assert!(
        upgrade.status.success(),
        "`cupola init --upgrade` failed: stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&upgrade.stdout),
        String::from_utf8_lossy(&upgrade.stderr),
    );

    for skill in SKILLS {
        let path = skills_dir.join(skill.relative_path);
        let after = std::fs::read_to_string(&path)?;
        assert_eq!(
            after, skill.contents,
            "skill {} was not restored to the embedded bundle by --upgrade",
            skill.relative_path,
        );
    }

    Ok(())
}

/// `cupola init --upgrade` must rewrite a drifted `.cupola/.gitignore`
/// to match the bundled template.
///
/// The `.gitignore` is part of the managed-file table in
/// `docs/commands/init.md`'s `--upgrade` row; without this, a stale
/// template (e.g. an older bundle missing `worktrees/`) would silently
/// continue to leak runtime files into git.
#[test]
fn upgrade_overwrites_drifted_cupola_gitignore() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(first.status.success(), "first init must succeed");

    let gitignore_path = tmp.path().join(CUPOLA_DIR).join(GITIGNORE_FILE);
    let original_template = std::fs::read_to_string(&gitignore_path)?;
    // Pre-condition: the marker we're about to inject is not part of the
    // bundled template, otherwise the post-condition below is vacuous.
    let drifted = "# drifted .cupola/.gitignore — must be replaced by --upgrade\n";
    assert!(
        !original_template.contains("must be replaced by --upgrade"),
        "test precondition: bundled gitignore must not contain the drift marker",
    );
    std::fs::write(&gitignore_path, drifted)?;

    let upgrade = run_cmd(tmp.path(), &["init", "--upgrade"])?;
    assert!(
        upgrade.status.success(),
        "`cupola init --upgrade` failed: {}",
        String::from_utf8_lossy(&upgrade.stderr),
    );

    let after = std::fs::read_to_string(&gitignore_path)?;
    assert_eq!(
        after, original_template,
        ".cupola/.gitignore was not restored to the bundled template by --upgrade",
    );

    Ok(())
}

/// `cupola init --upgrade` must restamp `.cupola/settings/.version` to
/// the bundled version string. Without this step the upgrade would
/// succeed silently from the operator's perspective but `cupola doctor`
/// would keep surfacing the `assets version` warning, defeating the
/// reason the operator ran `--upgrade` in the first place.
#[test]
fn upgrade_restamps_version_marker_to_bundled_string() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(first.status.success(), "first init must succeed");

    // Pin an explicitly older string so a silent no-op would be visible
    // as a stale `.version` even when the literal happens to share a
    // semver prefix with the bundle.
    let version_path = tmp
        .path()
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(VERSION_FILE);
    let pinned_old = "v0.0.0-pre-upgrade";
    std::fs::write(&version_path, pinned_old)?;

    let upgrade = run_cmd(tmp.path(), &["init", "--upgrade"])?;
    assert!(
        upgrade.status.success(),
        "`cupola init --upgrade` failed: {}",
        String::from_utf8_lossy(&upgrade.stderr),
    );

    let after = std::fs::read_to_string(&version_path)?;
    assert_eq!(
        after, BUNDLED_VERSION,
        ".cupola/settings/.version was not restamped to the bundled literal by --upgrade",
    );

    Ok(())
}

/// User-owned files must survive `--upgrade`. This covers two distinct
/// classes documented in `docs/commands/init.md`:
///
/// - `.cupola/cupola.toml`: hand-edited tracker config / overrides
/// - `.cupola/specs/<feature>/`: spec scaffolds written by the user
///   and the design agent
///
/// A regression that broadens the upgrade write set to either of these
/// would silently wipe out the operator's work — exactly the failure
/// mode the doc's preservation contract is designed to prevent.
#[test]
fn upgrade_preserves_user_owned_files() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(first.status.success(), "first init must succeed");

    // Drop a sentinel into `cupola.toml` that the bundled template
    // cannot contain (`tracker.owner = "user-owned"` is a value the
    // blank template leaves unset). A silent overwrite would erase this
    // exact line.
    let config_path = tmp
        .path()
        .join(CUPOLA_DIR)
        .join(cupola::application::init::CONFIG_FILE);
    let custom_config = r#"[tracker]
kind = "github"
owner = "user-owned"
repo = "user-owned"
default_branch = "main"

[[agent.runners]]
id = "primary"
kind = "claude-code"
priority = 100
max_concurrent = 2

[log]
level = "info"
"#;
    std::fs::write(&config_path, custom_config)?;

    // Drop a user-authored spec file under `.cupola/specs/` to cover the
    // second class in the preservation table. The directory itself is
    // created by `init` but its contents are user-owned.
    let specs_dir = tmp.path().join(CUPOLA_DIR).join(SPECS_DIR);
    let spec_file = specs_dir.join("issue-127").join("design.md");
    if let Some(parent) = spec_file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let spec_body = "# user-authored design — must not be touched by --upgrade\n";
    std::fs::write(&spec_file, spec_body)?;

    let upgrade = run_cmd(tmp.path(), &["init", "--upgrade"])?;
    assert!(
        upgrade.status.success(),
        "`cupola init --upgrade` failed: {}",
        String::from_utf8_lossy(&upgrade.stderr),
    );

    let config_after = std::fs::read_to_string(&config_path)?;
    assert_eq!(
        config_after, custom_config,
        ".cupola/cupola.toml was overwritten by --upgrade despite being user-owned",
    );

    let spec_after = std::fs::read_to_string(&spec_file)?;
    assert_eq!(
        spec_after, spec_body,
        "user-authored spec under .cupola/specs/ was overwritten by --upgrade",
    );

    Ok(())
}
