//! Integration test for `cupola init`'s live-daemon refusal (#133 / M37).
//!
//! Counterpart to `tests/init_stale_pid.rs`: when the PID file points
//! at a process that the OS *does* report as alive, `init` must still
//! refuse with exit 3 and leave the file in place. The new stale-PID
//! gate must not regress the "daemon really is running" branch.

mod common;

use common::{TestResult, git_init, run_cmd};
use tempfile::TempDir;

#[test]
fn init_returns_exit_3_when_pid_file_names_live_process() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    // The current test process is provably alive, so its PID is the
    // most reliable "definitely-alive" signal the test can use. Any
    // hand-picked literal PID risks being either dead (stale-cleanup
    // path) or genuinely held by an unrelated process — neither is
    // what this test wants to assert.
    let cupola = tmp.path().join(".cupola");
    std::fs::create_dir_all(&cupola)?;
    let pid_path = cupola.join("cupola.pid");
    let live_pid = std::process::id();
    std::fs::write(&pid_path, format!("{live_pid}\nforeground\n").as_bytes())?;

    let output = run_cmd(tmp.path(), &["init"])?;
    assert_eq!(
        output.status.code(),
        Some(3),
        "expected exit 3 when daemon PID is alive; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );

    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("running") && stderr.contains("cupola stop"),
        "expected daemon-running error pointing the user at `cupola stop`; got: {stderr}",
    );

    // The PID file must remain on disk — the daemon is alive, so the
    // gate has nothing to clean up.
    assert!(
        pid_path.exists(),
        "live PID file must NOT be removed by the daemon-running gate",
    );

    Ok(())
}
