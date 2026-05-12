//! Integration test for `cupola init`'s stale-PID gate (#133 / M37).
//!
//! Before this slice, `init` checked `cupola.pid` only with
//! `Path::exists()` — a stale file from a daemon that died without
//! cleaning up would block every subsequent `init` until the user
//! hand-deleted the file. This test pins the new contract: a PID file
//! that names a definitely-dead PID must be treated as stale, unlinked,
//! and `init` must proceed.

mod common;

use common::{TestResult, git_init, run_cmd};
use tempfile::TempDir;

/// Pick a PID that the OS will not have allocated. The kernel never
/// returns PIDs above `pid_max`; on Linux that defaults to 2^22 and on
/// macOS to 99999. `i32::MAX as u32 + 1` is comfortably above both, and
/// the `daemon_gate` helper rejects any PID strictly greater than
/// `i32::MAX` outright (matching the validity bounds `cupola stop`
/// enforces), so this value is guaranteed to be classified as stale
/// pre-probe rather than ever triggering a real `kill(pid, 0)` against
/// an unrelated process.
const DEFINITELY_DEAD_PID: u32 = i32::MAX as u32 + 1;

#[test]
fn init_treats_definitely_dead_pid_file_as_stale_and_proceeds() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    // Hand-place a stale PID file as if a crashed daemon had left one
    // behind. The .cupola directory is created up-front because init
    // checks the PID file *before* it would create the directory
    // itself.
    let cupola = tmp.path().join(".cupola");
    std::fs::create_dir_all(&cupola)?;
    let pid_path = cupola.join("cupola.pid");
    std::fs::write(
        &pid_path,
        format!("{DEFINITELY_DEAD_PID}\nforeground\n").as_bytes(),
    )?;

    let output = run_cmd(tmp.path(), &["init"])?;
    assert!(
        output.status.success(),
        "expected `cupola init` to succeed with a stale PID file; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    // The contract is that the stale PID file is unlinked, so a
    // follow-up `cupola init` (or `cupola start`) does not have to
    // re-walk the cleanup path.
    assert!(
        !pid_path.exists(),
        "stale PID file must be removed by the daemon-running gate",
    );

    // Init must have done its normal work: `.cupola/cupola.db` etc.
    assert!(
        cupola.join("cupola.db").is_file(),
        "expected SQLite database at .cupola/cupola.db after init",
    );

    Ok(())
}

#[test]
fn init_cleans_up_unparseable_pid_file_and_proceeds() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    // An empty or corrupted PID file is what a crashed
    // `write_pid_file_atomic` can leave behind. `cupola stop` already
    // unlinks such files (see `application::stop::parse_pid` returning
    // `None` then `unlink_pid_file_if_matches(.., None)`); init now
    // agrees so the operator does not have to hand-delete the file.
    // (`cupola status`, being read-only, leaves it on disk — this is a
    // deliberate asymmetry between read-only and write-side commands.)
    let cupola = tmp.path().join(".cupola");
    std::fs::create_dir_all(&cupola)?;
    let pid_path = cupola.join("cupola.pid");
    std::fs::write(&pid_path, b"not-a-pid\nforeground\n")?;

    let output = run_cmd(tmp.path(), &["init"])?;
    assert!(
        output.status.success(),
        "expected `cupola init` to succeed against an unparseable PID file; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    assert!(
        !pid_path.exists(),
        "unparseable PID file must be removed by the daemon-running gate",
    );

    Ok(())
}
