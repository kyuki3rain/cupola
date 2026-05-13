//! Integration coverage for `cupola init --upgrade` rewriting bundled
//! files under `.cupola/settings/rules/` and `.cupola/settings/templates/`.
//!
//! Authoritative for: the `.cupola/settings/rules/*` and
//! `.cupola/settings/templates/*` rows of the `--upgrade` table in
//! `docs/commands/init.md`. Both rows are Cupola-managed, which means
//! on-disk drift from the bundled latest must be rewritten when the
//! operator opts in with `--upgrade`. A regression that left either
//! tree untouched would silently keep agents running against stale
//! prompt material — exactly the failure mode the upgrade path exists
//! to prevent.

mod common;

use common::{TestResult, git_init, run_cmd};
use cupola::application::init::CUPOLA_DIR;
use cupola::application::init::assets::{
    SETTINGS_RULES, SETTINGS_RULES_SUBDIR, SETTINGS_SUBDIR, SETTINGS_TEMPLATES,
    SETTINGS_TEMPLATES_SUBDIR,
};
use tempfile::TempDir;

#[test]
fn upgrade_overwrites_drifted_rule_files() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    // First-run init lays down the bundled rules so the upgrade pass
    // has something to drift from.
    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(first.status.success(), "first init must succeed");

    let rules_dir = tmp
        .path()
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(SETTINGS_RULES_SUBDIR);
    let drifted = "# stale rule — must be replaced by --upgrade\n";
    for rule in SETTINGS_RULES {
        std::fs::write(rules_dir.join(rule.relative_path), drifted)?;
    }

    let upgrade = run_cmd(tmp.path(), &["init", "--upgrade"])?;
    assert!(
        upgrade.status.success(),
        "`cupola init --upgrade` failed: stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&upgrade.stdout),
        String::from_utf8_lossy(&upgrade.stderr),
    );

    for rule in SETTINGS_RULES {
        let after = std::fs::read_to_string(rules_dir.join(rule.relative_path))?;
        assert_eq!(
            after, rule.contents,
            "rule {} was not restored to the embedded bundle by --upgrade",
            rule.relative_path,
        );
    }

    Ok(())
}

#[test]
fn upgrade_overwrites_drifted_template_files() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(first.status.success(), "first init must succeed");

    let templates_dir = tmp
        .path()
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(SETTINGS_TEMPLATES_SUBDIR);
    let drifted = "# stale template — must be replaced by --upgrade\n";
    for template in SETTINGS_TEMPLATES {
        std::fs::write(templates_dir.join(template.relative_path), drifted)?;
    }

    let upgrade = run_cmd(tmp.path(), &["init", "--upgrade"])?;
    assert!(
        upgrade.status.success(),
        "`cupola init --upgrade` failed: stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&upgrade.stdout),
        String::from_utf8_lossy(&upgrade.stderr),
    );

    for template in SETTINGS_TEMPLATES {
        let after = std::fs::read_to_string(templates_dir.join(template.relative_path))?;
        assert_eq!(
            after, template.contents,
            "template {} was not restored to the embedded bundle by --upgrade",
            template.relative_path,
        );
    }

    Ok(())
}

/// Re-running `--upgrade` against an already-current bundle must be
/// idempotent: every file already matches its embedded source, so
/// `create_or_upgrade_file` should return `Existed` and *not* touch
/// the file. A regression that rewrote on byte-equal content would
/// bump mtimes uselessly on every `--upgrade` invocation.
#[test]
fn upgrade_is_a_noop_when_settings_already_match_bundle() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(first.status.success(), "first init must succeed");

    let rules_dir = tmp
        .path()
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(SETTINGS_RULES_SUBDIR);
    let templates_dir = tmp
        .path()
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(SETTINGS_TEMPLATES_SUBDIR);

    let mut paths: Vec<std::path::PathBuf> = SETTINGS_RULES
        .iter()
        .map(|r| rules_dir.join(r.relative_path))
        .collect();
    paths.extend(
        SETTINGS_TEMPLATES
            .iter()
            .map(|t| templates_dir.join(t.relative_path)),
    );

    let before_mtimes: Vec<_> = paths
        .iter()
        .map(|p| std::fs::metadata(p).and_then(|m| m.modified()))
        .collect::<std::io::Result<_>>()?;

    let upgrade = run_cmd(tmp.path(), &["init", "--upgrade"])?;
    assert!(upgrade.status.success(), "--upgrade noop must succeed");

    for (path, before) in paths.iter().zip(before_mtimes.iter()) {
        let after = std::fs::metadata(path)?.modified()?;
        assert_eq!(
            after,
            *before,
            "no-op --upgrade rewrote {} despite byte-equal content",
            path.display(),
        );
    }

    Ok(())
}
