//! Integration tests for `cupola init`.
//!
//! Each test runs the compiled `cupola` binary against a freshly initialised
//! temp git repository so the surface that real users hit (clap parsing,
//! filesystem layout, exit codes) is exercised end-to-end. See
//! `docs/commands/init.md` for the authoritative behaviour.

use std::path::Path;
use std::process::{Command, Output};

use tempfile::TempDir;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn cupola_bin() -> &'static str {
    env!("CARGO_BIN_EXE_cupola")
}

fn run_init(repo: &Path) -> std::io::Result<Output> {
    Command::new(cupola_bin())
        .arg("init")
        .current_dir(repo)
        .output()
}

fn git_init(repo: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let status = Command::new("git")
        .arg("init")
        .arg("--quiet")
        .arg(repo)
        .status()?;
    if !status.success() {
        return Err(format!("git init failed: {status}").into());
    }
    Ok(())
}

#[test]
fn init_creates_required_artifacts_in_temp_git_repo() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let output = run_init(tmp.path())?;
    assert!(
        output.status.success(),
        "expected `cupola init` to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let cupola = tmp.path().join(".cupola");
    assert!(
        cupola.is_dir(),
        "expected .cupola directory at {}",
        cupola.display(),
    );
    assert!(
        cupola.join("cupola.db").is_file(),
        "expected SQLite database at .cupola/cupola.db",
    );
    assert!(
        cupola.join("cupola.toml").is_file(),
        "expected config template at .cupola/cupola.toml",
    );
    assert!(
        cupola.join(".gitignore").is_file(),
        "expected runtime ignore file at .cupola/.gitignore",
    );
    assert!(
        cupola.join("specs").is_dir(),
        "expected specs directory at .cupola/specs/",
    );

    Ok(())
}

#[test]
fn init_is_idempotent_and_preserves_user_owned_files() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let first = run_init(tmp.path())?;
    assert!(
        first.status.success(),
        "first `cupola init` failed: {}",
        String::from_utf8_lossy(&first.stderr),
    );

    // Simulate the user editing the generated config; init must not stomp it.
    let config_path = tmp.path().join(".cupola/cupola.toml");
    std::fs::write(&config_path, "language = \"ja\"\n")?;
    let user_config = std::fs::read_to_string(&config_path)?;

    let second = run_init(tmp.path())?;
    assert!(
        second.status.success(),
        "second `cupola init` failed: {}",
        String::from_utf8_lossy(&second.stderr),
    );

    let after = std::fs::read_to_string(&config_path)?;
    assert_eq!(
        after, user_config,
        "user-owned config must not be overwritten on re-run",
    );

    Ok(())
}

#[test]
fn init_does_not_eagerly_create_logs_directory() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    let output = run_init(tmp.path())?;
    assert!(output.status.success(), "init must succeed");

    // Per docs/commands/init.md: runtime log directories are created lazily by
    // `cupola start`, not eagerly by init.
    let logs = tmp.path().join(".cupola/logs");
    assert!(
        !logs.exists(),
        "init must not eagerly create the logs directory",
    );

    Ok(())
}

#[test]
fn init_fails_outside_a_git_repository() -> TestResult {
    let tmp = TempDir::new()?;
    // No `git init` here.

    let output = run_init(tmp.path())?;
    // Per docs/commands/init.md: "Not inside a git repository → Exit 1".
    // Asserting the exact code (rather than just `!success()`) prevents
    // future refactors from silently switching to a different non-zero
    // code that callers / shell scripts might be reading.
    assert_eq!(
        output.status.code(),
        Some(1),
        "expected exit code 1 outside a git repo; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.to_lowercase().contains("git"),
        "expected stderr to mention git, got: {stderr}",
    );

    let cupola = tmp.path().join(".cupola");
    assert!(
        !cupola.exists(),
        "init must not create .cupola when refusing to run",
    );

    Ok(())
}

#[test]
fn init_refuses_when_a_managed_path_is_the_wrong_kind() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    // Plant a directory where `cupola.toml` is expected. A naive existence
    // check would silently treat this as "already there" and `cupola init`
    // would report success, leaving the daemon to crash later when it tries
    // to read a non-file. We expect init to refuse up front.
    let cupola = tmp.path().join(".cupola");
    std::fs::create_dir_all(&cupola)?;
    std::fs::create_dir_all(cupola.join("cupola.toml"))?;

    let output = run_init(tmp.path())?;
    assert!(
        !output.status.success(),
        "expected init to refuse when .cupola/cupola.toml is a directory; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("cupola.toml"),
        "expected stderr to mention the offending path, got: {stderr}",
    );

    Ok(())
}

#[test]
fn init_refuses_to_run_when_daemon_pid_file_is_present() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;

    // Simulate a daemon already running by hand-placing the pid file.
    // Per docs/commands/init.md this must exit 3 and ask the user to stop
    // the daemon first.
    let cupola = tmp.path().join(".cupola");
    std::fs::create_dir_all(&cupola)?;
    std::fs::write(cupola.join("cupola.pid"), b"12345\nforeground\n")?;

    let output = run_init(tmp.path())?;
    assert!(
        !output.status.success(),
        "expected init to refuse to run while daemon pid file exists",
    );
    assert_eq!(
        output.status.code(),
        Some(3),
        "expected exit code 3 when daemon is presumed running",
    );

    Ok(())
}

#[test]
fn init_works_from_a_subdirectory_of_the_git_repo() -> TestResult {
    let tmp = TempDir::new()?;
    git_init(tmp.path())?;
    let nested = tmp.path().join("src/feature");
    std::fs::create_dir_all(&nested)?;

    let output = run_init(&nested)?;
    assert!(
        output.status.success(),
        "expected init to walk up to the repo root from a subdirectory; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );

    // .cupola lives at the repo root, not next to the cwd we invoked from.
    assert!(
        tmp.path().join(".cupola").is_dir(),
        ".cupola must be created at the git repo root",
    );
    assert!(
        !nested.join(".cupola").exists(),
        "no .cupola should be placed in the subdirectory we ran from",
    );

    Ok(())
}
