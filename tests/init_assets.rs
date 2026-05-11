//! Integration coverage for `cupola init` Claude Code asset installation.
//!
//! Authoritative for: `docs/commands/init.md` step 6/7 and the
//! "Skill installation" table in `docs/architecture/agent-runner.md`.
//!
//! These tests run the compiled `cupola` binary against a freshly
//! `git init`-ed temp directory, so the surface that real users hit
//! (binary entrypoint, file layout, embedded asset bytes) is exercised
//! end-to-end. Per-skill content equality is verified against
//! `cupola::application::init::assets::SKILLS` so a future asset edit
//! cannot silently drift between the embedded bundle and what `init`
//! actually writes to disk.

mod common;

use common::{TestResult, git_init, run_cmd};
use cupola::application::init::assets::{
    BUNDLED_VERSION, SETTINGS_SUBDIR, SKILLS, SKILLS_RELATIVE_DIR, VERSION_FILE,
};
use tempfile::TempDir;

#[test]
fn init_installs_each_claude_code_skill_with_embedded_contents() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let output = run_cmd(tmp.path(), &["init"])?;
    assert!(
        output.status.success(),
        "expected `cupola init` to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let skills_dir = tmp.path().join(SKILLS_RELATIVE_DIR);
    assert!(
        skills_dir.is_dir(),
        "expected skills directory at {}",
        skills_dir.display(),
    );

    // Every bundled skill must be on disk and the bytes must match the
    // embedded `include_str!` content exactly. This protects against
    // regressions where the install path diverges from the bundle.
    for skill in SKILLS {
        let path = skills_dir.join(skill.relative_path);
        let on_disk = std::fs::read_to_string(&path)?;
        assert_eq!(
            on_disk, skill.contents,
            "skill {} on disk diverges from the embedded bundle",
            skill.relative_path,
        );
    }

    Ok(())
}

#[test]
fn init_creates_settings_directory_with_pinned_version() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let output = run_cmd(tmp.path(), &["init"])?;
    assert!(output.status.success(), "init must succeed");

    let settings_dir = tmp.path().join(".cupola").join(SETTINGS_SUBDIR);
    assert!(
        settings_dir.is_dir(),
        "expected settings directory at {}",
        settings_dir.display(),
    );

    // The literal-match contract with `cupola doctor` (per
    // `docs/commands/doctor.md`) means the recorded version must equal
    // `BUNDLED_VERSION` byte-for-byte — no trailing newline, no
    // surrounding whitespace.
    let version_file = settings_dir.join(VERSION_FILE);
    let recorded = std::fs::read_to_string(&version_file)?;
    assert_eq!(
        recorded,
        BUNDLED_VERSION,
        "{} must contain the literal bundled-version string",
        version_file.display(),
    );

    Ok(())
}

#[test]
fn init_renders_assets_line_for_claude_code() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let output = run_cmd(tmp.path(), &["init"])?;
    assert!(output.status.success(), "init must succeed");

    let stdout = String::from_utf8_lossy(&output.stdout);
    // The exact wording is documented in `docs/commands/init.md`'s
    // Output block; pinning it keeps the user-facing line stable across
    // refactors of the rendering helper.
    assert!(
        stdout.contains("assets:     installed (claude-code)"),
        "expected `assets: installed (claude-code)` line in init output, got:\n{stdout}",
    );

    Ok(())
}

/// A hostile checkout that pre-seeds `.claude` as a symlink pointing
/// outside the repository must not coax `cupola init` into writing
/// skill bytes through the symlink target. The init command is expected
/// to fail and leave the symlink target untouched, since plain
/// `create_dir_all` would have happily traversed the link and
/// materialised `.claude/commands/cupola/*.md` into the target dir.
#[cfg(unix)]
#[test]
fn init_rejects_symlinked_dot_claude_and_does_not_write_through_target() -> TestResult {
    use std::os::unix::fs::symlink;

    let repo = TempDir::new()?;
    let target = TempDir::new()?;
    git_init(repo.path())?;

    // Pre-seed `.claude` as a symlink to the (otherwise empty) target.
    symlink(target.path(), repo.path().join(".claude"))?;

    let output = run_cmd(repo.path(), &["init"])?;
    assert!(
        !output.status.success(),
        "init must fail when an intermediate path component is a symlink; \
         stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    // Belt-and-braces: the symlink target must be untouched. A regression
    // that re-introduces `create_dir_all` on the chain would silently
    // create `commands/cupola/*.md` inside `target` here.
    let leaked_skill_dir = target.path().join("commands").join("cupola");
    assert!(
        !leaked_skill_dir.exists(),
        "skill bytes were written through the `.claude` symlink to {}",
        leaked_skill_dir.display(),
    );

    Ok(())
}

#[test]
fn doctor_reports_ok_for_assets_rows_after_init() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let init_output = run_cmd(tmp.path(), &["init"])?;
    assert!(init_output.status.success(), "init must succeed");

    let doctor_output = run_cmd(tmp.path(), &["doctor"])?;
    let stdout = String::from_utf8_lossy(&doctor_output.stdout);

    // The two operational rows owned by this slice both turn green
    // immediately after a fresh init: the `.version` file matches the
    // bundle, and both managed directories exist. Other rows (tracker
    // token, labels) may legitimately Warn in a unit-test environment
    // that has no live `gh` adapter — those are out of scope here.
    assert!(
        stdout.contains(&format!("✅ assets version  {BUNDLED_VERSION}")),
        "expected ✅ assets version row pinned to {BUNDLED_VERSION}, got:\n{stdout}",
    );
    assert!(
        stdout.contains("✅ assets  commands and settings found"),
        "expected ✅ assets row reporting the installed bundle, got:\n{stdout}",
    );

    Ok(())
}
