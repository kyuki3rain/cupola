//! `cupola init --upgrade` against an already-current tree must be a
//! true no-op: managed files whose on-disk contents already match the
//! embedded bundle must not be rewritten.
//!
//! Authoritative for: `docs/commands/init.md` "--upgrade" section's
//! implicit "overwrite only when different" rule. Without this guard,
//! every `--upgrade` invocation would bump mtimes on the entire managed
//! file set, creating spurious churn for any operator tooling that
//! watches for change events (editors, file-sync daemons, CI caches).
//!
//! Mtime preservation is the strongest signal we have that the
//! application layer chose to skip the write. Content equality alone is
//! weaker — a regression that re-wrote every file with the same bytes
//! would still satisfy a content check but break the no-op contract.

mod common;

use std::fs::{self, File};
use std::time::{Duration, SystemTime};

use common::{TestResult, git_init, run_cmd};
use cupola::application::init::assets::{
    SETTINGS_SUBDIR, SKILLS, SKILLS_RELATIVE_DIR, VERSION_FILE,
};
use cupola::application::init::{CUPOLA_DIR, GITIGNORE_FILE};
use tempfile::TempDir;

/// Stamp `path`'s modification time to one hour ago so a subsequent
/// `--upgrade` write would be detectable as a freshly bumped mtime even
/// on filesystems with second-granularity timestamps (HFS+, ext4 with
/// `relatime`). One hour is far larger than any plausible test runtime.
fn backdate(path: &std::path::Path) -> TestResult {
    let an_hour_ago = SystemTime::now()
        .checked_sub(Duration::from_secs(3600))
        .ok_or("system clock cannot represent one hour ago")?;
    let file = File::options().write(true).open(path)?;
    file.set_modified(an_hour_ago)?;
    Ok(())
}

/// All managed files installed by a fresh `cupola init` must keep their
/// mtimes after `cupola init --upgrade` runs against the same tree.
/// This is the strict no-op guarantee — re-running `--upgrade` against
/// an already-current bundle must produce zero writes.
#[test]
fn upgrade_is_a_no_op_when_every_managed_file_matches_bundle() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let first = run_cmd(tmp.path(), &["init"])?;
    assert!(
        first.status.success(),
        "first `cupola init` failed: {}",
        String::from_utf8_lossy(&first.stderr),
    );

    // Collect every managed file path: skill files under
    // `.claude/commands/cupola/`, `.cupola/.gitignore`, and the
    // `.cupola/settings/.version` marker. These are exactly the rows
    // listed in the `--upgrade` table of `docs/commands/init.md`.
    let skills_dir = tmp.path().join(SKILLS_RELATIVE_DIR);
    let mut managed: Vec<std::path::PathBuf> = SKILLS
        .iter()
        .map(|s| skills_dir.join(s.relative_path))
        .collect();
    managed.push(tmp.path().join(CUPOLA_DIR).join(GITIGNORE_FILE));
    managed.push(
        tmp.path()
            .join(CUPOLA_DIR)
            .join(SETTINGS_SUBDIR)
            .join(VERSION_FILE),
    );

    // Backdate every managed file and capture the resulting mtime. A
    // post-upgrade rewrite would bump the mtime to "now", which is at
    // least an hour newer than the backdated value.
    let mut before: Vec<SystemTime> = Vec::with_capacity(managed.len());
    for path in &managed {
        backdate(path)?;
        before.push(fs::metadata(path)?.modified()?);
    }

    let upgrade = run_cmd(tmp.path(), &["init", "--upgrade"])?;
    assert!(
        upgrade.status.success(),
        "`cupola init --upgrade` failed: {}",
        String::from_utf8_lossy(&upgrade.stderr),
    );

    for (path, before_mtime) in managed.iter().zip(before.iter()) {
        let after_mtime = fs::metadata(path)?.modified()?;
        assert_eq!(
            after_mtime,
            *before_mtime,
            "mtime of {} changed after a no-op --upgrade; the file was rewritten despite matching the bundle",
            path.display(),
        );
    }

    Ok(())
}
