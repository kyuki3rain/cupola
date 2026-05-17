//! Integration coverage for the per-status verb rendered on the
//! `assets:` line of `cupola init` output.
//!
//! Authoritative for: the `assets:` row of the [Idempotency](
//! https://) verb table in `docs/commands/init.md`. The verb must
//! reflect *what the run actually did* to the Cupola-managed bundle —
//! a fixed `installed` would silently mask a `--upgrade` rewrite, and
//! that is exactly the regression issue #193 fixes.
//!
//! The matrix below pins the three documented verbs against the
//! corresponding aggregate over the per-file [`ItemStatus`] values
//! exposed in `InitOutcome::assets`:
//!
//! - `installed` — any file moved from missing to `Created`. First-run
//!   `init` always lands here.
//! - `unchanged` — every status was `Existed`. Re-running `init` (or
//!   `init --upgrade` against an already-current tree) lands here.
//! - `upgraded` — at least one Cupola-managed file moved from
//!   `Existed` to `Upgraded`. Only reachable via `--upgrade` against
//!   drifted content; the detail also reports `N of M files refreshed`
//!   so the operator can distinguish a single-file refresh from a
//!   wholesale bundle migration.

mod common;

use common::{TestResult, git_init, run_cmd};
use cupola::application::init::CUPOLA_DIR;
use cupola::application::init::assets::{
    SETTINGS_RULES, SETTINGS_RULES_SUBDIR, SETTINGS_SUBDIR, SETTINGS_TEMPLATES, SKILLS,
};
use tempfile::TempDir;

/// Total number of assets the verb aggregates over. The arithmetic
/// mirrors `assets_verb` in `src/adapter/inbound/cli.rs`: every
/// bundled file plus the two non-file statuses (`settings_status` for
/// the `.cupola/settings/` directory and `version_status` for the
/// `.version` marker) contribute one count each.
///
/// Computed from the public asset constants so the test stays stable
/// against bundle additions — adding a new rule or template only
/// changes the rendered number, not the verb logic this test is
/// supposed to pin.
fn total_asset_count() -> usize {
    SKILLS.len() + SETTINGS_RULES.len() + SETTINGS_TEMPLATES.len() + 2
}

#[test]
fn first_run_init_reports_installed_with_total_file_count() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let output = run_cmd(tmp.path(), &["init"])?;
    assert!(
        output.status.success(),
        "first-run `cupola init` failed: stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    let expected = format!(
        "assets:     installed (claude-code; {} files)",
        total_asset_count(),
    );
    assert!(
        stdout.contains(&expected),
        "expected stdout to contain `{expected}`, got:\n{stdout}",
    );

    Ok(())
}

#[test]
fn re_running_init_against_current_tree_reports_unchanged() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    // First-run lays the bundle so the second run has nothing to do.
    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(first.status.success(), "first init must succeed");

    let second = run_cmd(tmp.path(), &["init"])?;
    assert!(
        second.status.success(),
        "second `cupola init` failed: stderr=`{}`",
        String::from_utf8_lossy(&second.stderr),
    );

    let stdout = String::from_utf8_lossy(&second.stdout);
    let expected = format!(
        "assets:     unchanged (claude-code; {} files)",
        total_asset_count(),
    );
    assert!(
        stdout.contains(&expected),
        "expected stdout to contain `{expected}`, got:\n{stdout}",
    );

    Ok(())
}

#[test]
fn upgrade_after_drift_reports_upgraded_with_refreshed_count() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(first.status.success(), "first init must succeed");

    // Drift exactly three Cupola-managed rule files so the aggregator
    // has a definite "N of M" to surface — picking a known small N
    // keeps the assertion stable regardless of how many rules the
    // bundle grows to over time. Three is also the example the issue
    // uses, so the test reads as a direct check against the spec.
    let rules_dir = tmp
        .path()
        .join(CUPOLA_DIR)
        .join(SETTINGS_SUBDIR)
        .join(SETTINGS_RULES_SUBDIR);
    let drifted = "# stale rule — must be refreshed by --upgrade\n";
    let drift_count = 3usize;
    assert!(
        SETTINGS_RULES.len() >= drift_count,
        "the test assumes at least {drift_count} bundled rules; bundle has {}",
        SETTINGS_RULES.len(),
    );
    for rule in &SETTINGS_RULES[..drift_count] {
        std::fs::write(rules_dir.join(rule.relative_path), drifted)?;
    }

    let upgrade = run_cmd(tmp.path(), &["init", "--upgrade"])?;
    assert!(
        upgrade.status.success(),
        "`cupola init --upgrade` failed: stderr=`{}`",
        String::from_utf8_lossy(&upgrade.stderr),
    );

    let stdout = String::from_utf8_lossy(&upgrade.stdout);
    let expected = format!(
        "assets:     upgraded (claude-code; {drift_count} of {} files refreshed)",
        total_asset_count(),
    );
    assert!(
        stdout.contains(&expected),
        "expected stdout to contain `{expected}`, got:\n{stdout}",
    );

    Ok(())
}

#[test]
fn upgrade_against_current_tree_still_reports_unchanged() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    // First-run lays the bundle. The follow-up `--upgrade` has nothing
    // to rewrite, so the verb must collapse back to `unchanged` rather
    // than misleading the operator with `upgraded` for a no-op run.
    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(first.status.success(), "first init must succeed");

    let upgrade = run_cmd(tmp.path(), &["init", "--upgrade"])?;
    assert!(
        upgrade.status.success(),
        "no-op `cupola init --upgrade` failed: stderr=`{}`",
        String::from_utf8_lossy(&upgrade.stderr),
    );

    let stdout = String::from_utf8_lossy(&upgrade.stdout);
    let expected = format!(
        "assets:     unchanged (claude-code; {} files)",
        total_asset_count(),
    );
    assert!(
        stdout.contains(&expected),
        "expected stdout to contain `{expected}`, got:\n{stdout}",
    );

    Ok(())
}
