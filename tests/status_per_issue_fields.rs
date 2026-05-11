//! Integration tests for the per-issue line fields documented in
//! `docs/commands/status.md` (issue #129).
//!
//! The active-issue table grew from the T2.5 minimal `#N  state` two
//! columns to the full per-issue line: design / impl PR references,
//! the per-kind retry counter, the worktree path, the latest `Running`
//! ProcessRun's pid + liveness probe, and the latest `Failed`
//! ProcessRun's `error_message`. These tests pin each field by
//! direct-INSERTing the prerequisite rows into the freshly initialised
//! database and asserting that the rendered output surfaces every
//! piece of information.

mod common;

use common::{TestResult, init_repo, run_cmd};
use rusqlite::{Connection, params};

/// Insert a fully-populated `issues` row plus a small `process_runs`
/// history that exercises every per-issue field the status renderer
/// reads. The fixture mirrors a daemon mid-flight: design PR
/// observed, an earlier Design ProcessRun ran and failed, and a fresh
/// Design ProcessRun is now `Running` with a live pid.
fn seed_issue_in_design_running(
    db_path: &std::path::Path,
    tracker_issue_number: i64,
    worktree_path: &str,
    design_pr: i64,
    running_pid: i64,
    last_error_message: &str,
) -> TestResult {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "INSERT INTO issues ( \
            tracker_issue_number, state, feature_name, weight, \
            worktree_path, init_failure_count, last_init_error, \
            run_generation, ci_fix_count, \
            frozen_issue_title, frozen_issue_body, frozen_issue_labels_json, \
            created_at, updated_at \
         ) VALUES (?1, 'DesignRunning', ?2, 'medium', ?3, 0, NULL, 0, 0, '', '', '[]', ?4, ?4)",
        params![
            tracker_issue_number,
            format!("issue-{tracker_issue_number}"),
            worktree_path,
            "2026-05-12T00:00:00Z",
        ],
    )?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![tracker_issue_number],
        |row| row.get(0),
    )?;

    // Earlier Design ProcessRun: terminal `Failed` with an
    // `error_message`. The status renderer reads the
    // latest-by-`id` Failed row's `error_message` to surface as
    // `error_message:"…"` on the per-issue line.
    conn.execute(
        "INSERT INTO process_runs ( \
            issue_id, kind, idx, run_generation, state, is_stale, \
            pid, pr_number, error_message, \
            causes, acted_on_output, delivered_thread_ids, started_at, finished_at \
         ) VALUES (?1, 'Design', 0, 0, 'Failed', 0, NULL, NULL, ?2, '[]', 0, '[]', ?3, ?3)",
        params![issue_id, last_error_message, "2026-05-12T00:00:00Z"],
    )?;

    // Earlier Design ProcessRun that produced a PR. The doc's
    // `find_latest_pr_numbers` pattern picks the latest non-NULL
    // `pr_number` across `Design`/`DesignFix`; we set it on this row
    // so the same subquery in `list_active_issues` populates the
    // `design_pr:#N` slot.
    conn.execute(
        "INSERT INTO process_runs ( \
            issue_id, kind, idx, run_generation, state, is_stale, \
            pid, pr_number, error_message, \
            causes, acted_on_output, delivered_thread_ids, started_at, finished_at \
         ) VALUES (?1, 'Design', 1, 0, 'Succeeded', 0, NULL, ?2, NULL, '[]', 1, '[]', ?3, ?3)",
        params![issue_id, design_pr, "2026-05-12T00:00:01Z"],
    )?;

    // Current `Running` ProcessRun whose `pid` is the renderer's
    // input to the liveness probe. Tests use `std::process::id()` so
    // the probe is guaranteed to report alive — using an arbitrary
    // hard-coded pid would race against whatever else the OS has
    // running.
    conn.execute(
        "INSERT INTO process_runs ( \
            issue_id, kind, idx, run_generation, state, is_stale, \
            pid, pr_number, error_message, \
            causes, acted_on_output, delivered_thread_ids, started_at \
         ) VALUES (?1, 'Design', 2, 0, 'Running', 0, ?2, NULL, NULL, '[]', 0, '[]', ?3)",
        params![issue_id, running_pid, "2026-05-12T00:00:02Z"],
    )?;

    Ok(())
}

#[test]
fn status_renders_every_per_issue_field_for_design_running_row() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Use the live test pid so the OS-level liveness probe answers
    // `alive`. Any pid that is definitely live works; the running
    // process itself is the most robust choice.
    #[allow(clippy::cast_possible_wrap)]
    let running_pid = std::process::id() as i64;

    seed_issue_in_design_running(
        &db_path,
        42,
        ".cupola/worktrees/issue-42",
        85,
        running_pid,
        "agent exited with code 1",
    )?;

    let output = run_cmd(tmp.path(), &["status"])?;
    assert!(
        output.status.success(),
        "expected `cupola status` to succeed; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);

    let issue_line = stdout
        .lines()
        .find(|line| line.starts_with("  #42"))
        .unwrap_or_else(|| panic!("expected per-issue line for #42 in stdout:\n{stdout}"));

    // Each field documented in `docs/commands/status.md`'s
    // "Per-issue line fields" table must appear somewhere on the
    // line. Order is not asserted — only presence — so the renderer
    // is free to tune the layout without breaking this test.
    for needle in [
        "#42",
        "DesignRunning",
        "design_pr:#85",
        "retry:0",
        ".cupola/worktrees/issue-42",
        &format!("pid:{running_pid} (alive)"),
        "error_message:\"agent exited with code 1\"",
    ] {
        assert!(
            issue_line.contains(needle),
            "expected `{needle}` in per-issue line; got: {issue_line}",
        );
    }

    Ok(())
}

#[test]
fn status_renders_dead_pid_label_for_obviously_dead_running_row() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Reserved PID 0 is never a real process on Unix, so the `kill(pid, 0)`
    // probe reliably returns "dead" without depending on a randomly-picked
    // high pid that some unrelated process might happen to own.
    seed_issue_in_design_running(
        &db_path,
        99,
        ".cupola/worktrees/issue-99",
        12,
        // Use pid=1 (init) which is alive but unlikely to be — wait,
        // init is always alive. Use a clearly-unused high pid by
        // taking max u32 (4294967295). On Unix pids are bounded
        // below by `pid_max` (≤ 4194304 on Linux), so this is a
        // safe choice for "definitely not a live process".
        4_000_000_000,
        "stalled before completion",
    )?;

    let output = run_cmd(tmp.path(), &["status"])?;
    assert!(
        output.status.success(),
        "expected `cupola status` to succeed; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let issue_line = stdout
        .lines()
        .find(|line| line.starts_with("  #99"))
        .unwrap_or_else(|| panic!("expected per-issue line for #99 in stdout:\n{stdout}"));

    assert!(
        issue_line.contains("pid:4000000000 (dead)"),
        "expected `pid:4000000000 (dead)` for a pid that is not running; got: {issue_line}",
    );

    Ok(())
}

#[test]
fn status_renders_idle_row_with_init_error_when_init_is_failing() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Idle row that's hit `init_failure_count = 2` against the
    // documented `max_retries = 3` default — the renderer should
    // produce the doc's `init_retry:N/M` + `init_error:"…"` shape.
    let conn = Connection::open(&db_path)?;
    conn.execute(
        "INSERT INTO issues ( \
            tracker_issue_number, state, feature_name, weight, \
            worktree_path, init_failure_count, last_init_error, \
            run_generation, ci_fix_count, \
            frozen_issue_title, frozen_issue_body, frozen_issue_labels_json, \
            created_at, updated_at \
         ) VALUES (42, 'Idle', 'issue-42', 'medium', NULL, 2, 'worktree add failed', 0, 0, '', '', '[]', ?1, ?1)",
        params!["2026-05-12T00:00:00Z"],
    )?;

    let output = run_cmd(tmp.path(), &["status"])?;
    assert!(
        output.status.success(),
        "expected `cupola status` to succeed; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let issue_line = stdout
        .lines()
        .find(|line| line.starts_with("  #42"))
        .unwrap_or_else(|| panic!("expected per-issue line for #42 in stdout:\n{stdout}"));

    for needle in [
        "#42",
        "Idle",
        "retry:-",
        "init_retry:2/3",
        "init_error:\"worktree add failed\"",
    ] {
        assert!(
            issue_line.contains(needle),
            "expected `{needle}` in per-issue line; got: {issue_line}",
        );
    }

    Ok(())
}

#[test]
fn status_renders_runner_slots_aggregate_when_runners_are_configured() -> TestResult {
    let tmp = init_repo()?;
    let cfg_path = tmp.path().join(".cupola/cupola.toml");

    // Append a runner config so `sum(max_concurrent)` is non-zero
    // and the documented `Runner slots (aggregate): used/total` line
    // surfaces. `cupola init` writes a default config without any
    // runner entries; rewriting the file with an explicit one lets
    // this test pin the rendered line.
    std::fs::write(
        &cfg_path,
        r#"language = "en"
max_retries = 3

[tracker]
kind = "github"
owner = "example"
repo = "example"
default_branch = "main"

[[agent.runners]]
id = "claude-code-primary"
kind = "claude-code"
priority = 1
max_concurrent = 2
"#,
    )?;

    let output = run_cmd(tmp.path(), &["status"])?;
    assert!(
        output.status.success(),
        "expected `cupola status` to succeed; stderr=`{}`",
        String::from_utf8_lossy(&output.stderr),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);

    assert!(
        stdout
            .lines()
            .any(|line| line == "Runner slots (aggregate): 0/2"),
        "expected `Runner slots (aggregate): 0/2` line; got stdout:\n{stdout}",
    );
    Ok(())
}
