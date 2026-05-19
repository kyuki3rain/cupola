//! Integration tests for the `cupola reset --hard` CLI binding (T7.8 CLI half).
//!
//! T7.7 / T7.8 landed the application-layer `reset::run` and
//! `reset::run_hard` use cases respectively, but only `reset::run` had
//! a CLI entry point. This test crate pins that the `--hard` flag is
//! plumbed through `clap`, that the per-step output documented in
//! `docs/commands/reset.md` ("Output" → "Hard reset") renders, and that
//! the soft path remains addressable when `--hard` is omitted.
//!
//! No-PRs / no-worktree fixtures keep the test runtime independent of
//! GitHub credentials: `Tracker::close_pr` is only invoked when the
//! issue has recorded PR numbers, and the default `cupola init`-bootstrapped
//! config wires the GitHub backend without requiring auth at construction
//! time. Asserting on the rendered per-step lines exercises the full
//! happy path through the `--hard` half of `run_reset_from_cwd` without
//! pulling in an octocrab mock.

mod common;

use std::path::Path;
use std::process::Command;

use common::{TestResult, init_repo, run_cmd};
use rusqlite::{Connection, params};

/// Materialise a real git worktree at `path` checked out at `branch`.
///
/// Issue #205 routed `reset --hard` worktree removal through
/// `git.cleanup_worktree` (= `git worktree remove --force <path>`),
/// which refuses to operate on paths git does not recognise as
/// worktrees. The earlier "just mkdir the dir" fixture no longer
/// stands in for a real worktree; this helper sets up the same
/// on-disk + `.git/worktrees/<name>` shape the workspace-init flow
/// would have produced.
fn init_worktree(repo: &Path, path: &Path, branch: &str) -> TestResult {
    // Capture stderr (not just exit status) so a regression in git's
    // worktree handling — across git versions or repo states — produces
    // a diagnosable CI failure instead of a bare "exited with status 1".
    fn run(repo: &Path, args: &[&str]) -> TestResult {
        let out = Command::new("git").current_dir(repo).args(args).output()?;
        if !out.status.success() {
            return Err(format!(
                "git {args:?} failed: {}; stderr=`{}`",
                out.status,
                String::from_utf8_lossy(&out.stderr).trim(),
            )
            .into());
        }
        Ok(())
    }
    // `git worktree add` needs an existing commit to point at. The
    // tempdir from `init_repo` has only run `git init`, so seed a
    // throwaway commit + branch before forking the worktree.
    run(repo, &["config", "user.email", "test@cupola.local"])?;
    run(repo, &["config", "user.name", "Cupola Test"])?;
    run(repo, &["commit", "--allow-empty", "-m", "seed"])?;
    run(repo, &["branch", branch])?;
    let out = Command::new("git")
        .current_dir(repo)
        .args(["worktree", "add", "--force"])
        .arg(path)
        .arg(branch)
        .output()?;
    if !out.status.success() {
        return Err(format!(
            "git worktree add --force {} {} failed: {}; stderr=`{}`",
            path.display(),
            branch,
            out.status,
            String::from_utf8_lossy(&out.stderr).trim(),
        )
        .into());
    }
    Ok(())
}

/// Insert one issue row directly so the test can stage a `Paused` /
/// `Closed` row that Discover would never produce on its own. Mirrors
/// the helper in `tests/reset_command.rs` but adds the `worktree_path`
/// slot so tests for the hard-reset filesystem step can stage either a
/// recorded path or NULL.
#[allow(clippy::too_many_arguments)]
fn seed_issue(
    db_path: &Path,
    issue_number: u64,
    state: &str,
    run_generation: i64,
    ci_fix_count: i64,
    init_failure_count: i64,
    last_init_error: Option<&str>,
    worktree_path: Option<&Path>,
) -> TestResult {
    let issue_number_i64 = i64::try_from(issue_number)
        .map_err(|_| format!("issue_number {issue_number} does not fit in i64"))?;
    let conn = Connection::open(db_path)?;
    let worktree_path_str = worktree_path
        .map(|p| {
            p.to_str()
                .ok_or_else(|| format!("worktree_path {} is not UTF-8", p.display()))
                .map(str::to_owned)
        })
        .transpose()?;
    conn.execute(
        "INSERT INTO issues (
            tracker_issue_number, state, feature_name, weight,
            worktree_path, init_failure_count, last_init_error,
            run_generation, ci_fix_count,
            frozen_issue_title, frozen_issue_body, frozen_issue_labels_json,
            created_at, updated_at
         ) VALUES (?1, ?2, ?3, 'medium', ?4, ?5, ?6, ?7, ?8,
                   '', '', '[]', ?9, ?9)",
        params![
            issue_number_i64,
            state,
            format!("issue-{issue_number}"),
            worktree_path_str,
            init_failure_count,
            last_init_error,
            run_generation,
            ci_fix_count,
            "2026-05-03T00:00:00Z",
        ],
    )?;
    Ok(())
}

/// Overwrite the `cupola init`-bootstrapped `.cupola/cupola.toml`
/// template with values that pass `Config::validate`. The template ships
/// with `language = ""` and empty `tracker.owner` / `tracker.repo`
/// placeholders the operator is expected to fill in; the soft-reset
/// integration tests never load the config so they never tripped on
/// this, but `cupola reset --hard` needs a tracker and therefore a
/// loadable config. Writing this here keeps the tracker plumbing
/// honest while leaving the production validation rules untouched.
fn write_valid_config(repo: &Path) -> TestResult {
    std::fs::write(
        repo.join(".cupola/cupola.toml"),
        r#"language = "en"

[tracker]
kind = "github"
owner = "test-owner"
repo = "test-repo"
default_branch = "main"

[[agent.runners]]
id = "primary"
kind = "claude-code"
priority = 100
max_concurrent = 2
"#,
    )?;
    Ok(())
}

/// Read back the `state` column so each test can assert the soft-state
/// transition the `--hard` path runs after its cleanup steps complete.
fn read_state(db_path: &Path, issue_number: u64) -> Result<String, Box<dyn std::error::Error>> {
    let issue_number_i64 = i64::try_from(issue_number)
        .map_err(|_| format!("issue_number {issue_number} does not fit in i64"))?;
    let conn = Connection::open(db_path)?;
    let state: String = conn.query_row(
        "SELECT state FROM issues WHERE tracker_issue_number = ?1",
        params![issue_number_i64],
        |row| row.get(0),
    )?;
    Ok(state)
}

/// Happy path: `--hard` against a `Paused` issue with a worktree on
/// disk and zero recorded PRs renders the per-step output documented
/// in `docs/commands/reset.md` and resets the row to `Idle`.
///
/// Zero PRs keeps the test independent of GitHub auth — the close_pr
/// loop in `reset::run_hard` simply never iterates. The on-disk
/// worktree directory exercises the `worktree: removed` branch of the
/// renderer.
#[test]
fn reset_hard_cli_renders_per_step_output_and_resets_state() -> TestResult {
    let tmp = init_repo()?;
    write_valid_config(tmp.path())?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Canonicalize so the seeded `worktree_path` matches whatever
    // `env::current_dir()` resolves to inside the spawned binary. On
    // macOS `tmp.path()` lives under `/var/folders/...` which symlinks
    // to `/private/var/...`; without canonicalization the seeded path
    // and the binary's `repo_root.join(WORKTREES_SUBDIR)` disagree on
    // prefix, and `is_safe_worktree_path` rejects the cleanup as
    // unsafe — the safety guard is doing its job, but the test fixture
    // would be fighting it instead of exercising it.
    let canonical_root = tmp.path().canonicalize()?;
    let worktree_path = canonical_root.join(".cupola/worktrees/issue-42");
    // Real git worktree so `git.cleanup_worktree` has a valid target
    // (issue #205 — see init_worktree's doc-comment).
    init_worktree(&canonical_root, &worktree_path, "cupola/issue-42/design")?;
    seed_issue(&db_path, 42, "Paused", 0, 0, 0, None, Some(&worktree_path))?;

    let output = run_cmd(tmp.path(), &["reset", "42", "--hard"])?;
    assert!(
        output.status.success(),
        "expected `cupola reset 42 --hard` to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    // Header line — distinguishes the hard form's per-step block from
    // the soft form's `reset issue #N: …` single line.
    assert!(
        stdout.contains("issue #42:"),
        "expected hard-form header `issue #42:`; got:\n{stdout}",
    );
    // Per-step lines per `docs/commands/reset.md`. Each is asserted
    // independently so a renderer regression on one row is reported in
    // isolation rather than collapsed into a multi-line diff.
    assert!(
        stdout.contains("worktree: removed"),
        "expected `worktree: removed` line; got:\n{stdout}",
    );
    assert!(
        stdout.contains("branches:"),
        "expected `branches:` line; got:\n{stdout}",
    );
    assert!(
        stdout.contains("prs:      closed (0)"),
        "expected `prs:      closed (0)` line for an issue with no recorded PRs; got:\n{stdout}",
    );
    assert!(
        stdout.contains("db:       cleared"),
        "expected `db:       cleared` line; got:\n{stdout}",
    );
    assert!(
        stdout.contains("state:    Paused → Idle"),
        "expected `state:    Paused → Idle` transition line; got:\n{stdout}",
    );

    // Filesystem cleanup must have run: the worktree directory is gone.
    assert!(
        !worktree_path.exists(),
        "worktree directory {} must be removed by `--hard`",
        worktree_path.display(),
    );

    // The state-reset transaction at the end of `run_hard` must land
    // the row back on `Idle` even though the cleanup primitive ran first.
    assert_eq!(
        read_state(&db_path, 42)?,
        "Idle",
        "issue #42 must end in Idle after `--hard`",
    );

    Ok(())
}

/// `--hard` against an issue with no recorded `worktree_path` renders
/// `worktree: not present` rather than claiming a removal that did not
/// happen. The DB-clear and state-reset steps still run.
#[test]
fn reset_hard_cli_renders_not_present_when_no_worktree_path() -> TestResult {
    let tmp = init_repo()?;
    write_valid_config(tmp.path())?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    seed_issue(&db_path, 7, "Closed", 5, 0, 0, None, None)?;

    let output = run_cmd(tmp.path(), &["reset", "7", "--hard"])?;
    assert!(
        output.status.success(),
        "expected `cupola reset 7 --hard` to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("worktree: not present"),
        "expected `worktree: not present` for an issue with NULL worktree_path; got:\n{stdout}",
    );
    assert!(
        stdout.contains("state:    Closed → Idle"),
        "expected `state:    Closed → Idle` transition line; got:\n{stdout}",
    );

    Ok(())
}

/// Without `--hard`, the soft path is still addressable: the renderer
/// emits the documented `reset issue #N: <prev> → Idle` single line
/// instead of the hard form's per-step block. Pins that adding the
/// `--hard` flag did not regress the soft default.
#[test]
fn reset_without_hard_flag_uses_soft_path_renderer() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    seed_issue(&db_path, 13, "Paused", 0, 0, 0, None, None)?;

    let output = run_cmd(tmp.path(), &["reset", "13"])?;
    assert!(
        output.status.success(),
        "expected `cupola reset 13` (no --hard) to succeed; stdout=`{}` stderr=`{}`",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("reset issue #13: Paused → Idle"),
        "expected soft-form single-line output; got:\n{stdout}",
    );
    // Header for the hard form must not appear when `--hard` is absent.
    assert!(
        !stdout.contains("issue #13:\n"),
        "soft path must not render the hard-form per-step block; got:\n{stdout}",
    );

    Ok(())
}

/// `--hard` shares the daemon-running guard with the soft path: a PID
/// file present means exit 3 with the same wording, before any cleanup
/// step runs. Pins that the new code path did not bypass the guard.
#[test]
fn reset_hard_cli_refuses_with_exit_3_when_daemon_pid_file_is_present() -> TestResult {
    let tmp = init_repo()?;
    write_valid_config(tmp.path())?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let worktree_path = tmp.path().join(".cupola/worktrees/issue-42");
    std::fs::create_dir_all(&worktree_path)?;
    seed_issue(&db_path, 42, "Paused", 0, 0, 0, None, Some(&worktree_path))?;
    // Simulate a live daemon by writing the *current* process's PID
    // into the file. The new stale-PID gate (see
    // `src/application/daemon_gate.rs`) only blocks when the PID maps
    // to a running process; a fictional PID like `12345` would now be
    // treated as stale and cleaned up rather than refused.
    let live_pid = std::process::id();
    std::fs::write(
        tmp.path().join(".cupola/cupola.pid"),
        format!("{live_pid}\nforeground\n").as_bytes(),
    )?;

    let output = run_cmd(tmp.path(), &["reset", "42", "--hard"])?;
    assert_eq!(
        output.status.code(),
        Some(3),
        "expected exit 3 when the daemon pid file is present; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );

    // Cleanup must not have run.
    assert!(
        worktree_path.exists(),
        "worktree directory must survive when the daemon-running guard refuses",
    );
    assert_eq!(
        read_state(&db_path, 42)?,
        "Paused",
        "row must remain Paused when the daemon-running guard refuses",
    );

    Ok(())
}
