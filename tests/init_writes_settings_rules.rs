//! Integration coverage for `cupola init` writing bundled rule files
//! under `.cupola/settings/rules/`.
//!
//! Authoritative for: `docs/commands/init.md` step 7 and the
//! `.cupola/settings/rules/*` row of the `--upgrade` table in the same
//! document. The bytes on disk must match `SETTINGS_RULES` exactly so a
//! future asset edit cannot silently drift between the embedded bundle
//! and what `init` materialises.

mod common;

use common::{TestResult, git_init, run_cmd};
use cupola::application::init::CUPOLA_DIR;
use cupola::application::init::assets::{SETTINGS_RULES, SETTINGS_RULES_SUBDIR, SETTINGS_SUBDIR};
use tempfile::TempDir;

#[test]
fn init_installs_every_bundled_rule_with_embedded_contents() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let output = run_cmd(tmp.path(), &["init"])?;
    assert!(
        output.status.success(),
        "expected `cupola init` to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let rules_dir = tmp
        .path()
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(SETTINGS_RULES_SUBDIR);
    assert!(
        rules_dir.is_dir(),
        "expected rules directory at {}",
        rules_dir.display(),
    );

    // Acceptance criterion: every bundled file exists under
    // `.cupola/settings/rules/` after a fresh init, with bytes equal
    // to the embedded bundle.
    for rule in SETTINGS_RULES {
        let path = rules_dir.join(rule.relative_path);
        let on_disk = std::fs::read_to_string(&path)?;
        assert_eq!(
            on_disk, rule.contents,
            "rule {} on disk diverges from the embedded bundle",
            rule.relative_path,
        );
    }

    Ok(())
}

/// Without `--upgrade`, a user-customised rule file must survive a
/// re-init. The bundled rules ship "best-practice" defaults but the
/// `--upgrade` table classifies them as Cupola-managed *only on
/// upgrade* — first-run-only init still respects the operator's local
/// edits.
#[test]
fn second_init_preserves_user_edits_to_rules() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(first.status.success(), "first init must succeed");

    let rules_dir = tmp
        .path()
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(SETTINGS_RULES_SUBDIR);
    let custom = "# customised rule — must not be overwritten by re-init\n";
    for rule in SETTINGS_RULES {
        std::fs::write(rules_dir.join(rule.relative_path), custom)?;
    }

    let second = run_cmd(tmp.path(), &["init"])?;
    assert!(second.status.success(), "second init must succeed");

    for rule in SETTINGS_RULES {
        let after = std::fs::read_to_string(rules_dir.join(rule.relative_path))?;
        assert_eq!(
            after, custom,
            "user-edited rule {} was overwritten by re-init",
            rule.relative_path,
        );
    }

    Ok(())
}
