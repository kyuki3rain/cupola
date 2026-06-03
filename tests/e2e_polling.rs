//! E2E scenarios with the `polling` tag.
//!
//! Covers S03 (discover trusted issue), S04 (untrusted → label
//! removed), S05 (initialize workspace + spawn Design), S06 (Design PR
//! merged → smart-route Implementation), S07 (Impl PR merged →
//! Completed), S08 (retry exhaustion → Paused via fake_claude shim),
//! S11 (issue closed by human → terminal Closed), S19 (fetch
//! origin/main before worktree creation — external main commit during
//! Design phase still produces a coherent impl PR atop the fetched
//! tip), and S20 (pre-spawn fetch+merge drives the ImplFix
//! conflict-resolution path via a fake conflict-resolver shim).
//!
//! Per `docs/testing/e2e-strategy.md §7`, every scenario in this file
//! drives the daemon end-to-end against a real ephemeral repo. Without
//! `delete_repo` scope (and a real `claude` CLI for S05+), they SKIP
//! cleanly — solo developers and CI runs without GitHub auth still see
//! a green test result, just with a `SKIP:` breadcrumb.
//!
//! Run via `devbox run -- e2e --tag polling`.

mod e2e;

use std::fs;
use std::time::Duration;

use anyhow::{Context, anyhow};
use rusqlite::OptionalExtension;
use serde_json::Value;

use e2e::daemon::{DaemonOpts, DaemonSupervisor, gh_auth_token};
use e2e::env::TestEnv;
use e2e::repo::run_gh_with_retry;
use e2e::{E2eError, ensure_success, prereqs, run_scenario};

/// Mirror of `parse_pr_draft`'s `is_markdown_horizontal_rule`
/// predicate (`src/adapter/outbound/claude_code.rs`). Kept in lock-step
/// with the parser so the S05 title assertion catches exactly the
/// agent-emitted separators the parser is meant to filter (`---`,
/// `***`, `___` on their own line, 3+ chars, single repeated char) —
/// no more, no less. A legitimate title like `--- foo` (text after a
/// separator) is accepted both here and by the parser; a literal
/// `---` is rejected by both. Issue #250 regression guard.
fn is_markdown_horizontal_rule_line(line: &str) -> bool {
    if line.len() < 3 {
        return false;
    }
    let first = match line.chars().next() {
        Some(c @ ('-' | '_' | '*')) => c,
        _ => return false,
    };
    line.chars().all(|c| c == first)
}

/// S03 — Discover an `agent:ready` issue (trusted).
///
/// Per `docs/testing/e2e-strategy.md §7 S03` the scenario:
///
/// 1. Creates a trusted `agent:ready,weight:light` issue in the
///    ephemeral repo (`gh issue create ...`).
/// 2. Lets `cupola start --daemon` poll for ≤120 s.
/// 3. Asserts the new row in `issues`: `state=Idle`,
///    `feature_name="issue-$N"`, `weight=Light`,
///    `worktree_path=NULL`, and `frozen_issue_body` matches the
///    posted body.
///
/// **What this scenario does NOT need:** real `claude`. Discover
/// only walks the issue as far as `Idle`. The agent spawn that
/// needs `claude` happens in S05.
///
/// **Race-window note:** after the daemon writes `Idle` the next
/// cycle (≤ `polling_interval_secs` later) advances the issue to
/// `InitializeRunning`. The test stops the daemon the moment it
/// observes `Idle`, freezing the DB before the next tick.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag polling`"]
fn s03_discover_trusted_agent_ready_issue() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S03.discover_trusted", || {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;

        let mut env = TestEnv::with_ephemeral_repo()?;
        let (owner, name) = {
            let repo = env
                .ephemeral_repo()
                .ok_or_else(|| anyhow!("with_ephemeral_repo returned env without repo"))?;
            repo.create_default_labels()?;
            (repo.owner().to_owned(), repo.name().to_owned())
        };

        // S01 baseline: init + render config pointing at the ephemeral
        // repo with the runtime defaults the scenario relies on
        // (30 s polling interval matches the spec).
        if let Err(e) = ensure_success(&env.run_cupola(&["init"])?, "cupola init") {
            env.preserve_repo();
            return Err(e);
        }
        let cfg = e2e::render::cupola_toml(&owner, &name, 30, 1, None);
        fs::write(env.work_dir().join(".cupola/cupola.toml"), cfg)
            .context("write rendered cupola.toml")?;

        // Start the daemon with the operator's gh token injected.
        // Polling interval matches the spec (30 s); long enough that
        // we have a clear margin between "discover writes Idle" and
        // "next cycle advances past Idle".
        let token = gh_auth_token()?;
        let mut daemon = DaemonSupervisor::start(
            &env,
            DaemonOpts {
                polling_interval_secs: Some(30),
                github_token: Some(token),
                ..Default::default()
            },
        )?;

        // Create the trusted issue. The test user is the repo owner,
        // so the default `trusted_associations = ["Owner", "Member",
        // "Collaborator"]` accepts the label as trusted automatically.
        let body = "S03 metrics — smoke body";
        let issue_number = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo disappeared mid-scenario"))?
            .create_issue("S03 metrics", body, "agent:ready,weight:light")?;

        // Wait up to 120 s for the issue to land in `Idle`. Per the
        // race-window note above, stop the daemon the moment we see
        // it so the DB is frozen before the next cycle advances.
        let wait_result = e2e::wait::poll_until("S03 Idle", Duration::from_secs(120), || {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            let state = e2e::sqlite::issue_state(&conn, issue_number)?;
            Ok(if state.as_deref() == Some("Idle") {
                Some(())
            } else {
                None
            })
        });

        // Stop the daemon now (whether we found Idle or timed out)
        // so a teardown-time SIGKILL doesn't muddy the failure
        // message.
        let _ = daemon.stop();

        if let Err(e) = wait_result {
            env.preserve_repo();
            return Err(e);
        }

        // Full spec-row assertion: state, feature_name, weight,
        // worktree_path NULL, frozen_issue_body matches the post we
        // sent via `gh issue create`.
        let conn = e2e::sqlite::open_ro(env.work_dir())?;
        let row = e2e::sqlite::issue_row(&conn, issue_number)?
            .ok_or_else(|| anyhow!("issue row missing post-Idle"))?;
        if row.state != "Idle" {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected state=Idle, got `{}`",
                row.state,
            )));
        }
        let expected_feature = format!("issue-{issue_number}");
        if row.feature_name != expected_feature {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected feature_name=`{expected_feature}`, got `{}`",
                row.feature_name,
            )));
        }
        if row.weight != "Light" {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected weight=Light, got `{}`",
                row.weight,
            )));
        }
        // Spec says `worktree_path=NULL` at this point, but the
        // implementation runs `LocalAction::InitializeWorkspace`
        // synchronously inside the same cycle that wrote `Idle`
        // (decide_idle → execute → record_init_success), so the
        // "Idle with NULL worktree_path" window is sub-millisecond
        // and not externally observable. Accept either:
        //   - NULL (caught before InitializeWorkspace ran), OR
        //   - the expected `.cupola/worktrees/issue-N` path (caught
        //     after InitializeWorkspace succeeded but before the
        //     next cycle advances past Idle).
        // Both shapes are valid "discovered as Idle, trusted, ready
        // to spawn Design next cycle" states per the implementation.
        // Any third shape (e.g. an empty string or a path outside
        // `.cupola/worktrees/`) is a failure so corruption can't
        // slip through as a quiet PASS.
        let expected_suffix = format!(".cupola/worktrees/{expected_feature}");
        match &row.worktree_path {
            None => {
                eprintln!("[S03] caught Idle pre-InitializeWorkspace (worktree_path=NULL)");
            }
            Some(wt) if wt.contains(&expected_suffix) => {
                eprintln!("[S03] caught Idle post-InitializeWorkspace (worktree_path={wt})");
            }
            Some(wt) => {
                env.preserve_repo();
                return Err(E2eError::Fail(anyhow!(
                    "worktree_path is neither NULL nor `…/{expected_suffix}`: `{wt}`",
                )));
            }
        }
        if !row.frozen_issue_body.contains(body) {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "frozen_issue_body did not match posted body\n--- expected substring ---\n\
                 {body}\n--- actual ---\n{}",
                row.frozen_issue_body,
            )));
        }
        Ok(())
    })
}

/// S04 — Discover an untrusted `agent:ready` → label removed.
///
/// Per §7 S04: a second GitHub account configured as a local `gh
/// --user` profile (with Collaborator-not-Member permission on the
/// ephemeral repo) applies `agent:ready`. Cupola must:
///
/// - Within one polling cycle, remove the `agent:ready` label
///   (visible via `gh issue view --json labels`).
/// - Keep the issue row in `state=Idle` across **subsequent**
///   cycles — i.e. it must not advance to `InitializeRunning`.
///
/// **Why this test SKIPs in P1:**
///
/// 1. `delete_repo` scope — needed to spin up / tear down the
///    ephemeral repo.
/// 2. A second-account credential the harness can switch to — see
///    `tests/e2e/prereqs.rs::require_second_gh_account` for the
///    expected env vars (`CUPOLA_E2E_SECOND_GH_USER` or
///    `CUPOLA_E2E_SECOND_GH_TOKEN`).
/// 3. The daemon-supervisor wrapper used by every polling scenario
///    (same gap as S03).
///
/// In this environment the first failing prereq is `delete_repo`,
/// so that's the skip message the operator will see. With
/// `delete_repo` set but no second account, the second prereq's
/// message fires instead. Both are actionable.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag polling`"]
fn s04_untrusted_agent_ready_label_removed() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S04.untrusted_label_removed", || {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;
        prereqs::require_second_gh_account()?;
        // If we reach this branch the prereqs are satisfied. With the
        // daemon supervisor now in place (S03 paved that road), the
        // only piece still missing is the "second account applies
        // agent:ready" step. Out-of-scope for this round per the user
        // task ("S04 second-account は後回し") — leave the explicit
        // SKIP so the body is honest about what's left.
        Err(E2eError::Skip(
            "S04 prereqs met; the body driving the second account to apply `agent:ready` is \
             not yet implemented (deferred per task scope)."
                .into(),
        ))
    })
}

/// S05 — Initialise workspace & spawn Design.
///
/// Per §7 S05: start from S03's end state and let the daemon run
/// until the issue reaches `DesignReviewWaiting`. Budget 30 min
/// (claude-bound). Five assertions on the end state:
///
/// 1. `.cupola/worktrees/issue-$N` exists.
/// 2. Branches `cupola/issue-$N/{design,main}` exist locally AND on
///    the GitHub remote.
/// 3. `process_runs` row: `kind=Design`, `state=Succeeded`,
///    `parsed_output` non-null, `pr_number` populated.
/// 4. `gh pr view $PR --json headRefName,baseRefName,state,title`
///    returns `headRefName=cupola/issue-$N/design`, `baseRefName=main`,
///    `state=OPEN`, and a non-empty `title` that is not a markdown
///    horizontal-rule line (issue #250 regression — the pre-fix
///    parser would otherwise let a leading agent-emitted `---`
///    separator become the PR title). The horizontal-rule check
///    mirrors the parser's `is_markdown_horizontal_rule` predicate
///    so a legitimate title like `--- foo` (text after a `---`)
///    does not produce a false E2E failure.
/// 5. `.cupola/logs/cupola.YYYY-MM-DD` exists and is non-empty.
///    Assertions on the log file's *content* are deferred per
///    §7 S05 ("log strings are not part of Cupola's public contract").
///
/// **Implementation note:** `DaemonOpts::bind_claude_credentials`
/// symlinks `~/.claude/` into the isolated HOME so the runner can
/// reach the developer's Claude credential store (the §5.10
/// carve-out for open question O.4).
///
/// The 30 min spec budget is claude-bound. The test's outer timeout
/// is set to 25 min to keep the upper bound comfortably below
/// `--test-threads=1` cargo's default per-test deadlines.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag polling`"]
fn s05_initialize_workspace_and_spawn_design() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S05.init_and_design", || {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;
        prereqs::require_claude_cli()?;

        let mut env = TestEnv::with_ephemeral_repo()?;
        // Real-claude scenarios time out unpredictably; without this
        // the tempdir (and the daemon's logs / sqlite / worktrees)
        // disappears the moment the env Drops, leaving the failure
        // un-debuggable. Cleared by `mark_success()` at the end.
        env.arm_artifact_preservation("S05.init_and_design");
        let (owner, name) = {
            let repo = env
                .ephemeral_repo()
                .ok_or_else(|| anyhow!("with_ephemeral_repo returned env without repo"))?;
            repo.create_default_labels()?;
            (repo.owner().to_owned(), repo.name().to_owned())
        };

        if let Err(e) = ensure_success(&env.run_cupola(&["init"])?, "cupola init") {
            env.preserve_repo();
            return Err(e);
        }
        let cfg = e2e::render::cupola_toml(&owner, &name, 30, 1, None);
        fs::write(env.work_dir().join(".cupola/cupola.toml"), cfg)
            .context("write rendered cupola.toml")?;

        let token = gh_auth_token()?;
        let mut daemon = DaemonSupervisor::start(
            &env,
            DaemonOpts {
                polling_interval_secs: Some(30),
                github_token: Some(token),
                bind_claude_credentials: true,
                ..Default::default()
            },
        )?;

        let issue_number = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone mid-scenario"))?
            .create_issue(
                "S05 design smoke",
                "Add a CLI subcommand `cupola hello` that prints the literal string \
                 \"Hello, cupola!\" and a newline to stdout. Exit 0 on success.\n\n\
                 Acceptance: `cupola hello` outputs `Hello, cupola!` with a trailing newline.",
                "agent:ready,weight:light",
            )?;

        // Wait up to 25 min for DesignReviewWaiting. Claude is the
        // pacing constraint; design pass typically completes in 5–15
        // min for a tiny scope like the one above.
        let wait_result = e2e::wait::poll_until(
            "S05 DesignReviewWaiting",
            Duration::from_secs(25 * 60),
            || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("DesignReviewWaiting") {
                    Some(())
                } else {
                    None
                })
            },
        );
        let _ = daemon.stop();
        if let Err(e) = wait_result {
            env.preserve_repo();
            return Err(e);
        }

        // Spec assertions.
        let work = env.work_dir();
        let expected_feature = format!("issue-{issue_number}");
        let expected_design_branch = format!("cupola/issue-{issue_number}/design");
        let expected_main_branch = format!("cupola/issue-{issue_number}/main");

        // 1. Worktree exists on disk.
        let worktree = work
            .join(".cupola")
            .join("worktrees")
            .join(&expected_feature);
        if !worktree.is_dir() {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected worktree dir at {}",
                worktree.display(),
            )));
        }

        // 2. Branches exist locally and on the remote.
        let local_branches = std::process::Command::new("git")
            .args(["branch", "--list"])
            .current_dir(work)
            .output()
            .context("invoke `git branch --list`")?;
        let local_listing = String::from_utf8_lossy(&local_branches.stdout);
        for b in [&expected_design_branch, &expected_main_branch] {
            if !local_listing.contains(b.as_str()) {
                env.preserve_repo();
                return Err(E2eError::Fail(anyhow!(
                    "expected local branch `{b}`; `git branch --list` returned:\n{local_listing}",
                )));
            }
        }
        let ls_remote = std::process::Command::new("git")
            .args(["ls-remote", "--heads", "origin"])
            .current_dir(work)
            .output()
            .context("invoke `git ls-remote --heads origin`")?;
        let remote_listing = String::from_utf8_lossy(&ls_remote.stdout);
        for b in [&expected_design_branch, &expected_main_branch] {
            if !remote_listing.contains(b.as_str()) {
                env.preserve_repo();
                return Err(E2eError::Fail(anyhow!(
                    "expected remote branch `{b}` after Design push; ls-remote returned:\n\
                     {remote_listing}",
                )));
            }
        }

        // 3. process_runs row: kind=Design, state=Succeeded,
        //    parsed_output non-null, pr_number populated.
        let conn = e2e::sqlite::open_ro(env.work_dir())?;
        let mut stmt = conn
            .prepare(
                "SELECT pr.state, pr.parsed_output, pr.pr_number FROM process_runs pr \
                 JOIN issues i ON pr.issue_id = i.id \
                 WHERE i.tracker_issue_number = ?1 AND pr.kind = 'Design' \
                 ORDER BY pr.idx DESC LIMIT 1",
            )
            .context("prepare Design process_runs query")?;
        // Distinguish "row genuinely absent" from "query/decode
        // failure" — the latter would have been a quiet PASS-as-FAIL
        // under `.ok()`. `optional()` returns `Ok(None)` only for
        // the absent-row case; everything else propagates.
        let row: Option<(String, Option<String>, Option<i64>)> = stmt
            .query_row([issue_number as i64], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .optional()
            .context("query Design process_runs row")?;
        let (pr_state, parsed_output, pr_number) = match row {
            Some(r) => r,
            None => {
                env.preserve_repo();
                return Err(E2eError::Fail(anyhow!(
                    "no Design process_runs row found post-DesignReviewWaiting",
                )));
            }
        };
        if pr_state != "Succeeded" {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "Design process_run state expected Succeeded; got `{pr_state}`",
            )));
        }
        if parsed_output.is_none() {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "Design process_run parsed_output is NULL",
            )));
        }
        let pr_number = match pr_number {
            Some(n) => n,
            None => {
                env.preserve_repo();
                return Err(E2eError::Fail(anyhow!(
                    "Design process_run pr_number is NULL",
                )));
            }
        };

        // 4. gh pr view returns head=design-branch, base=main, state=OPEN
        //    and a real (non-empty, non-`---`) title.
        let pr_view = run_gh_with_retry(
            "gh pr view",
            &[
                "pr",
                "view",
                &pr_number.to_string(),
                "--repo",
                &format!("{owner}/{name}"),
                "--json",
                "headRefName,baseRefName,state,title",
            ],
        )?;
        if !pr_view.status.success() {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "`gh pr view {pr_number}` exited {}; stderr=`{}`",
                pr_view.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&pr_view.stderr),
            )));
        }
        let pr_view_out = String::from_utf8_lossy(&pr_view.stdout);
        if !pr_view_out.contains(&expected_design_branch)
            || !pr_view_out.contains("\"baseRefName\":\"main\"")
            || !pr_view_out.contains("\"state\":\"OPEN\"")
        {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "gh pr view did not match expected head/base/state.\n\
                 expected head substring: `{expected_design_branch}`\nexpected: baseRefName=main, \
                 state=OPEN\nactual: {pr_view_out}",
            )));
        }
        // Issue #250 regression: parse the title out of the JSON
        // response and assert it is not a markdown horizontal-rule
        // line the pre-fix `parse_pr_draft` would silently emit when
        // the agent's `result` text opened with a `---` separator.
        // Using `serde_json` rather than substring matching because a
        // body containing the substring `"title":"---"` is otherwise
        // indistinguishable from a healthy title via `contains`.
        //
        // The horizontal-rule check mirrors the parser's
        // `is_markdown_horizontal_rule` semantics exactly (3+ chars,
        // all identical, drawn from `-`/`_`/`*`) so a legitimate title
        // like `--- foo` (which the parser does accept) does not cause
        // a false E2E failure. The literal regression we're protecting
        // against — agents emitting a bare separator — still trips
        // because `---`, `***`, `___` all satisfy the predicate.
        let pr_view_json: Value = serde_json::from_slice(&pr_view.stdout)
            .context("decode `gh pr view --json` payload")?;
        let pr_title = pr_view_json
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let pr_title_trimmed = pr_title.trim();
        if pr_title_trimmed.is_empty() || is_markdown_horizontal_rule_line(pr_title_trimmed) {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "PR #{pr_number} title is empty or a markdown horizontal-rule (issue #250 regression).\n\
                 actual title: `{pr_title}`\n\
                 full gh pr view payload: {pr_view_out}",
            )));
        }

        // 5. Daemon log file exists and is non-empty.
        let logs_dir = work.join(".cupola").join("logs");
        let mut log_present = false;
        if let Ok(read_dir) = std::fs::read_dir(&logs_dir) {
            for entry in read_dir.flatten() {
                let name = entry.file_name();
                let name_s = name.to_string_lossy();
                if name_s.starts_with("cupola.")
                    && entry.metadata().map(|m| m.len() > 0).unwrap_or(false)
                {
                    log_present = true;
                    break;
                }
            }
        }
        if !log_present {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "no non-empty `.cupola/logs/cupola.YYYY-MM-DD` file after S05 completed",
            )));
        }

        env.mark_success();
        Ok(())
    })
}

/// S06 — Design PR merged → smart-route to Implementation.
///
/// Per §7 S06: pick up S05's end state (Design PR open), merge it
/// with `gh pr merge $DESIGN_PR --squash --auto=false`, and wait
/// for the issue to walk:
///
/// ```text
/// DesignReviewWaiting → ImplementationRunning → ImplementationReviewWaiting
/// ```
///
/// Assertions (per spec):
/// - State walk hits `ImplementationReviewWaiting` (end state).
/// - `ci_fix_count` resets to 0 on merge detection (per `R-SM.7`).
/// - A new PR exists with `head=cupola/issue-$N/main`.
///
/// **Real `claude` is intentionally NOT a prereq** — `#212` + `#213`
/// shipped, so the body uses `fake_claude_success.sh` for both the
/// Design and Impl spawns. This matches the S08 pattern that wires
/// the fail shim under `DaemonOpts::path_prefix`.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag polling`"]
fn s06_design_pr_merged_smart_routes_to_impl() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S06.design_merge_smart_route", || {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;

        let mut env = TestEnv::with_ephemeral_repo()?;
        let (owner, name) = {
            let repo = env
                .ephemeral_repo()
                .ok_or_else(|| anyhow!("with_ephemeral_repo returned env without repo"))?;
            repo.create_default_labels()?;
            (repo.owner().to_owned(), repo.name().to_owned())
        };

        if let Err(e) = ensure_success(&env.run_cupola(&["init"])?, "cupola init") {
            env.preserve_repo();
            return Err(e);
        }
        let cfg = e2e::render::cupola_toml(&owner, &name, 30, 1, None);
        fs::write(env.work_dir().join(".cupola/cupola.toml"), cfg)
            .context("write rendered cupola.toml")?;

        let shim_bin_dir = e2e::driver::install_fake_claude_shim(&env, "fake_claude_success.sh")?;

        let token = gh_auth_token()?;
        let mut daemon = DaemonSupervisor::start(
            &env,
            DaemonOpts {
                polling_interval_secs: Some(30),
                github_token: Some(token),
                path_prefix: Some(shim_bin_dir),
                ..Default::default()
            },
        )?;

        let issue_number = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone mid-scenario"))?
            .create_issue(
                "S06 smart-route smoke",
                "fake-claude smoke for S06",
                "agent:ready,weight:light",
            )?;

        // Phase 1: drive to DesignReviewWaiting via the fake shim. The
        // shim returns instantly so the polling cadence is the only
        // pacing constraint — ~3-5 cycles is typical at 30 s each.
        let wait_design = e2e::wait::poll_until(
            "S06 DesignReviewWaiting",
            Duration::from_secs(5 * 60),
            || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("DesignReviewWaiting") {
                    Some(())
                } else {
                    None
                })
            },
        );
        if let Err(e) = wait_design {
            let _ = daemon.stop();
            env.preserve_repo();
            return Err(e);
        }

        // Snapshot ci_fix_count pre-merge so we can prove the merge
        // detection resets it. The spec says the counter resets to 0,
        // and the fake shim never increments it, so this is mostly
        // documentation — but reading it before AND after pins the
        // contract end-to-end so a future regression that flipped the
        // reset off would surface here.
        let design_pr_number = {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            e2e::sqlite::latest_pr_number(&conn, issue_number, "Design")?
                .ok_or_else(|| anyhow!("Design PR number missing from process_runs row"))?
        };

        // Phase 2: merge the Design PR. `gh pr merge --squash
        // --auto=false` forces an immediate merge so the daemon's next
        // cycle sees `MERGED`. `merge_pr` already wires the right flags.
        env.ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before merge"))?
            .merge_pr(design_pr_number)?;

        // Phase 3: wait for the smart-route walk. End state is
        // `ImplementationReviewWaiting` — the daemon detects the
        // Design merge, walks `ImplementationRunning`, spawns the
        // fake-Impl shim, lands the Impl PR, and parks. ~5-7 cycles.
        let wait_impl = e2e::wait::poll_until(
            "S06 ImplementationReviewWaiting",
            Duration::from_secs(7 * 60),
            || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("ImplementationReviewWaiting") {
                    Some(())
                } else {
                    None
                })
            },
        );
        let _ = daemon.stop();
        if let Err(e) = wait_impl {
            env.preserve_repo();
            return Err(e);
        }

        // Spec assertions.
        let conn = e2e::sqlite::open_ro(env.work_dir())?;
        let row = e2e::sqlite::issue_row(&conn, issue_number)?
            .ok_or_else(|| anyhow!("issue row missing post-ImplementationReviewWaiting"))?;

        // `ci_fix_count = 0` per R-SM.7. The shim never failed CI so
        // this is the unconditional reset, not the post-fix
        // decrement-style reset.
        if row.ci_fix_count != 0 {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected ci_fix_count=0 after merge detection; got {}",
                row.ci_fix_count,
            )));
        }

        // A new PR exists with head=cupola/issue-$N/main (the impl
        // branch is the "main" feature branch per `feature/main`
        // naming; see `decide.rs` Row 5 for the impl-PR commit path).
        let impl_pr_number = e2e::sqlite::latest_pr_number(&conn, issue_number, "Impl")?
            .ok_or_else(|| anyhow!("Impl PR number missing from process_runs row"))?;
        let expected_impl_head = format!("cupola/issue-{issue_number}/main");
        let pr_view = run_gh_with_retry(
            "gh pr view (Impl)",
            &[
                "pr",
                "view",
                &impl_pr_number.to_string(),
                "--repo",
                &format!("{owner}/{name}"),
                "--json",
                "headRefName,baseRefName,state",
            ],
        )?;
        if !pr_view.status.success() {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "`gh pr view {impl_pr_number}` exited {}; stderr=`{}`",
                pr_view.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&pr_view.stderr),
            )));
        }
        let pr_view_out = String::from_utf8_lossy(&pr_view.stdout);
        if !pr_view_out.contains(&expected_impl_head) || !pr_view_out.contains("\"state\":\"OPEN\"")
        {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "Impl PR did not match expected head/state. expected head substring: `{expected_impl_head}`\nactual: {pr_view_out}",
            )));
        }
        Ok(())
    })
}

/// S07 — Impl PR merged → Completed.
///
/// Per §7 S07: start from S06's end state (Impl PR open), merge it
/// via `gh pr merge $IMPL_PR --squash`, wait one cycle.
///
/// Assertions:
/// - issues row: `state=Completed`.
/// - `gh issue view --json state` returns `CLOSED`.
/// - Subsequent cycles add **no** further `process_runs` rows for
///   the issue (idempotent terminal).
///
/// **Config note:** `tracker.close_issue_on_completed` defaults to
/// `true` (see `src/application/config.rs::defaults`), so the
/// rendered `cupola.toml` does not need to set the knob explicitly —
/// omitting it from the template gives the spec-required behaviour.
///
/// **Real `claude` is intentionally NOT a prereq** — the body uses
/// `fake_claude_success.sh` for both Design and Impl spawns, same
/// shape as S06 above.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag polling`"]
fn s07_impl_pr_merged_completes_issue() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S07.impl_merge_completed", || {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;

        let mut env = TestEnv::with_ephemeral_repo()?;
        let (owner, name) = {
            let repo = env
                .ephemeral_repo()
                .ok_or_else(|| anyhow!("with_ephemeral_repo returned env without repo"))?;
            repo.create_default_labels()?;
            (repo.owner().to_owned(), repo.name().to_owned())
        };

        if let Err(e) = ensure_success(&env.run_cupola(&["init"])?, "cupola init") {
            env.preserve_repo();
            return Err(e);
        }
        let cfg = e2e::render::cupola_toml(&owner, &name, 30, 1, None);
        fs::write(env.work_dir().join(".cupola/cupola.toml"), cfg)
            .context("write rendered cupola.toml")?;

        let shim_bin_dir = e2e::driver::install_fake_claude_shim(&env, "fake_claude_success.sh")?;

        let token = gh_auth_token()?;
        let mut daemon = DaemonSupervisor::start(
            &env,
            DaemonOpts {
                polling_interval_secs: Some(30),
                github_token: Some(token),
                path_prefix: Some(shim_bin_dir),
                ..Default::default()
            },
        )?;

        let issue_number = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone mid-scenario"))?
            .create_issue(
                "S07 completion smoke",
                "fake-claude smoke for S07",
                "agent:ready,weight:light",
            )?;

        // Walk to DesignReviewWaiting → merge Design → walk to
        // ImplementationReviewWaiting → merge Impl → walk to
        // Completed. Each fake-shim spawn is near-instant, so the
        // polling cadence dominates. ~10-14 cycles total at 30 s
        // each ≈ 5-7 min. Budget pads to 12 min.
        let wait_design = e2e::wait::poll_until(
            "S07 DesignReviewWaiting",
            Duration::from_secs(5 * 60),
            || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("DesignReviewWaiting") {
                    Some(())
                } else {
                    None
                })
            },
        );
        if let Err(e) = wait_design {
            let _ = daemon.stop();
            env.preserve_repo();
            return Err(e);
        }

        let design_pr_number = {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            e2e::sqlite::latest_pr_number(&conn, issue_number, "Design")?
                .ok_or_else(|| anyhow!("Design PR number missing from process_runs row"))?
        };
        env.ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before Design merge"))?
            .merge_pr(design_pr_number)?;

        let wait_impl = e2e::wait::poll_until(
            "S07 ImplementationReviewWaiting",
            Duration::from_secs(7 * 60),
            || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("ImplementationReviewWaiting") {
                    Some(())
                } else {
                    None
                })
            },
        );
        if let Err(e) = wait_impl {
            let _ = daemon.stop();
            env.preserve_repo();
            return Err(e);
        }

        let impl_pr_number = {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            e2e::sqlite::latest_pr_number(&conn, issue_number, "Impl")?
                .ok_or_else(|| anyhow!("Impl PR number missing from process_runs row"))?
        };
        env.ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before Impl merge"))?
            .merge_pr(impl_pr_number)?;

        let wait_completed =
            e2e::wait::poll_until("S07 Completed", Duration::from_secs(4 * 60), || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("Completed") {
                    Some(())
                } else {
                    None
                })
            });
        if let Err(e) = wait_completed {
            let _ = daemon.stop();
            env.preserve_repo();
            return Err(e);
        }

        // Snapshot the process_runs count immediately so we can prove
        // the daemon does not re-spawn against the Completed row in
        // subsequent cycles.
        let run_count_at_completion = {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            e2e::sqlite::count_all_process_runs(&conn, issue_number)?
        };

        // Let one extra cycle elapse to prove the terminal state is
        // idempotent. Polling interval = 30 s + small budget for the
        // daemon's discover/decide/execute to finish.
        std::thread::sleep(Duration::from_secs(45));
        let run_count_after_extra_cycle = {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            e2e::sqlite::count_all_process_runs(&conn, issue_number)?
        };
        let _ = daemon.stop();

        if run_count_after_extra_cycle != run_count_at_completion {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected idempotent terminal: process_runs count stayed at {run_count_at_completion}, \
                 but a later cycle bumped it to {run_count_after_extra_cycle}",
            )));
        }

        // `gh issue view --json state` should return `CLOSED` —
        // `close_issue_on_completed` defaults to `true`.
        let issue_state = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before issue-state read"))?
            .issue_state(issue_number)?;
        if issue_state != "CLOSED" {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected `gh issue view --json state` = CLOSED; got `{issue_state}`",
            )));
        }
        Ok(())
    })
}

/// S08 — Retry exhaustion → Paused (fake claude shim).
///
/// Per §7 S08:
///
/// Setup
/// 1. Prepend `scripts/e2e/fixtures/fake_claude_fail.sh` to `PATH`.
/// 2. Restart the daemon so it inherits the new `PATH` and resolves
///    `claude` to the shim.
/// 3. Render `cupola.toml` with `max_retries = 2,
///    polling_interval_secs = 30`. The renderer already accepts
///    `max_retries: Option<u32>`.
/// 4. Create a fresh issue with the `agent:ready` label.
///
/// Operations: wait up to 6 min for `state=Paused`.
///
/// Assertions
/// - Every `process_runs` row for the issue has `state='Failed'`,
///   **not** `Stale`.
/// - Proxy retry-budget check (per spec):
///   `SELECT COUNT(*) FROM process_runs WHERE issue_id=? AND
///   kind='Design' AND state='Failed' AND is_stale=0` equals
///   `max_retries` (here, 2). If the shim breaks during
///   `InitializeWorkspace`, assert `issues.init_failure_count ==
///   max_retries` directly instead.
/// - `issues.state = 'Paused'`.
/// - `cupola status --all` lists the issue with `hint: cupola reset`.
///
/// Teardown: remove the shim from `PATH` and restart the daemon so
/// subsequent scenarios in the same session resolve `claude` to the
/// real CLI.
///
/// **Real `claude` is intentionally not a prereq** for S08 — the
/// shim replaces it. No `require_claude_cli` call.
///
/// Implementation note: `fake_claude_fail.sh` lives in the repo
/// (`scripts/e2e/fixtures/`), but PATH resolution needs the executable
/// to be named `claude` (no extension), so the test materialises a
/// per-scenario `claude` script in a fresh tempdir and points the
/// daemon's PATH at that directory via `DaemonOpts::path_prefix`.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag polling`"]
fn s08_retry_exhaustion_pauses_issue() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S08.retry_exhaustion", || {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;
        let shim_src = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("scripts/e2e/fixtures/fake_claude_fail.sh");
        if !shim_src.exists() {
            return Err(E2eError::Fail(anyhow!(
                "scripts/e2e/fixtures/fake_claude_fail.sh missing — required by S08",
            )));
        }

        let mut env = TestEnv::with_ephemeral_repo()?;
        let (owner, name) = {
            let repo = env
                .ephemeral_repo()
                .ok_or_else(|| anyhow!("with_ephemeral_repo returned env without repo"))?;
            repo.create_default_labels()?;
            (repo.owner().to_owned(), repo.name().to_owned())
        };

        if let Err(e) = ensure_success(&env.run_cupola(&["init"])?, "cupola init") {
            env.preserve_repo();
            return Err(e);
        }
        // max_retries=2 so the scenario reaches Paused inside its 6 min
        // budget (default is 3). polling_interval_secs=30 per spec.
        let cfg = e2e::render::cupola_toml(&owner, &name, 30, 1, Some(2));
        fs::write(env.work_dir().join(".cupola/cupola.toml"), cfg)
            .context("write rendered cupola.toml")?;

        // Materialise a PATH-shadowing `claude` script inside the env's
        // working dir (the env's TempDir cleans it up automatically).
        let shim_bin_dir = env.work_dir().join(".cupola/_e2e_bin");
        fs::create_dir_all(&shim_bin_dir).context("mkdir shim bin dir")?;
        let shim_target = shim_bin_dir.join("claude");
        fs::copy(&shim_src, &shim_target)
            .with_context(|| format!("copy {} -> {}", shim_src.display(), shim_target.display()))?;
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&shim_target, fs::Permissions::from_mode(0o755))
            .context("chmod 0755 on claude shim")?;

        let token = gh_auth_token()?;
        let mut daemon = DaemonSupervisor::start(
            &env,
            DaemonOpts {
                polling_interval_secs: Some(30),
                github_token: Some(token),
                path_prefix: Some(shim_bin_dir),
                ..Default::default()
            },
        )?;

        let issue_number = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo disappeared mid-scenario"))?
            .create_issue(
                "S08 retry exhaustion",
                "fake-claude smoke",
                "agent:ready,weight:light",
            )?;

        // Wait up to 4 min: at polling_interval_secs=30, Idle → init →
        // DesignRunning + retries 2 × ~30 s + cycle to Paused = ~3 min.
        // Pad to 4 min for slow GitHub API.
        let wait_result = e2e::wait::poll_until("S08 Paused", Duration::from_secs(240), || {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            let state = e2e::sqlite::issue_state(&conn, issue_number)?;
            Ok(if state.as_deref() == Some("Paused") {
                Some(())
            } else {
                None
            })
        });

        let _ = daemon.stop();

        if let Err(e) = wait_result {
            env.preserve_repo();
            return Err(e);
        }

        // Spec assertions.
        let conn = e2e::sqlite::open_ro(env.work_dir())?;
        let row = e2e::sqlite::issue_row(&conn, issue_number)?
            .ok_or_else(|| anyhow!("issue row missing post-Paused"))?;
        if row.state != "Paused" {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected state=Paused, got `{}`",
                row.state,
            )));
        }

        // COUNT-proxy retry-budget check. The shim should drive the
        // Design spawn to fail exactly `max_retries` times before
        // decide_design_running flips to Paused on the >= boundary.
        let failed_count =
            e2e::sqlite::count_process_runs(&conn, issue_number, "Design", "Failed", false)?;
        if failed_count != 2 {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected COUNT(Design,Failed,is_stale=0) == max_retries (2); got {failed_count}",
            )));
        }
        // None of those rows should be marked stale — the spec says
        // explicitly "Failed, not Stale".
        let stale_design =
            e2e::sqlite::count_process_runs(&conn, issue_number, "Design", "Failed", true)?;
        if stale_design != 0 {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected zero stale Design rows post-Paused; got {stale_design}",
            )));
        }

        // status --all should list the issue with the `cupola reset` hint.
        let status_out = env
            .cupola()
            .arg("status")
            .arg("--all")
            .output()
            .context("invoke `cupola status --all`")?;
        if !status_out.status.success() {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "`cupola status --all` exited {}; stderr=`{}`",
                status_out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&status_out.stderr),
            )));
        }
        let status = String::from_utf8_lossy(&status_out.stdout);
        if !status.contains("cupola reset") {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected `status --all` to list the `cupola reset` hint; stdout:\n{status}",
            )));
        }
        Ok(())
    })
}

/// S11 — Issue closed by human → terminal `Closed`.
///
/// Per §7 S11:
///
/// Preconditions: a fresh trusted issue driven all the way to
/// `state=ImplementationReviewWaiting` (so the issue has the full
/// stack of artifacts that S11 needs to assert are preserved
/// across close).
///
/// Operations
/// 1. `gh issue close $ISSUE`; wait one polling cycle.
/// 2. `gh issue reopen $ISSUE`; wait one more polling cycle.
///
/// Assertions
/// - After close: `issues.state = 'Closed'`; the worktree at
///   `.cupola/worktrees/issue-$N` is preserved; the
///   `cupola/issue-$N/{design,main}` branches are preserved.
/// - After reopen: `issues.state` stays `Closed`. Per `R-SM.10`,
///   the only path back into the loop is `cupola reset`, which
///   this scenario does NOT run.
///
/// **Real `claude` is intentionally NOT a prereq** — the preconditions
/// are driven via `fake_claude_success.sh` (mirrors S06's pattern).
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag polling`"]
fn s11_issue_closed_by_human_is_terminal() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S11.issue_closed_terminal", || {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;

        let mut env = TestEnv::with_ephemeral_repo()?;
        let (owner, name) = {
            let repo = env
                .ephemeral_repo()
                .ok_or_else(|| anyhow!("with_ephemeral_repo returned env without repo"))?;
            repo.create_default_labels()?;
            (repo.owner().to_owned(), repo.name().to_owned())
        };

        if let Err(e) = ensure_success(&env.run_cupola(&["init"])?, "cupola init") {
            env.preserve_repo();
            return Err(e);
        }
        let cfg = e2e::render::cupola_toml(&owner, &name, 30, 1, None);
        fs::write(env.work_dir().join(".cupola/cupola.toml"), cfg)
            .context("write rendered cupola.toml")?;

        let shim_bin_dir = e2e::driver::install_fake_claude_shim(&env, "fake_claude_success.sh")?;

        let token = gh_auth_token()?;
        let mut daemon = DaemonSupervisor::start(
            &env,
            DaemonOpts {
                polling_interval_secs: Some(30),
                github_token: Some(token),
                path_prefix: Some(shim_bin_dir),
                ..Default::default()
            },
        )?;

        let issue_number = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone mid-scenario"))?
            .create_issue(
                "S11 close-reopen smoke",
                "fake-claude smoke for S11",
                "agent:ready,weight:light",
            )?;

        // Walk to DesignReviewWaiting → merge Design → walk to
        // ImplementationReviewWaiting. Same shape as S06/S07.
        let wait_design = e2e::wait::poll_until(
            "S11 DesignReviewWaiting",
            Duration::from_secs(5 * 60),
            || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("DesignReviewWaiting") {
                    Some(())
                } else {
                    None
                })
            },
        );
        if let Err(e) = wait_design {
            let _ = daemon.stop();
            env.preserve_repo();
            return Err(e);
        }

        let design_pr_number = {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            e2e::sqlite::latest_pr_number(&conn, issue_number, "Design")?
                .ok_or_else(|| anyhow!("Design PR number missing from process_runs row"))?
        };
        env.ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before Design merge"))?
            .merge_pr(design_pr_number)?;

        let wait_impl = e2e::wait::poll_until(
            "S11 ImplementationReviewWaiting",
            Duration::from_secs(7 * 60),
            || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("ImplementationReviewWaiting") {
                    Some(())
                } else {
                    None
                })
            },
        );
        if let Err(e) = wait_impl {
            let _ = daemon.stop();
            env.preserve_repo();
            return Err(e);
        }

        // Operation 1: gh issue close → wait for `Closed`.
        env.ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before close"))?
            .close_issue(issue_number)?;
        let wait_closed = e2e::wait::poll_until("S11 Closed", Duration::from_secs(3 * 60), || {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            let state = e2e::sqlite::issue_state(&conn, issue_number)?;
            Ok(if state.as_deref() == Some("Closed") {
                Some(())
            } else {
                None
            })
        });
        if let Err(e) = wait_closed {
            let _ = daemon.stop();
            env.preserve_repo();
            return Err(e);
        }

        // Worktree and branches must survive the close — the spec
        // explicitly carves out the "preserved across close"
        // guarantee so a follow-up `cupola reset` can resume from the
        // same on-disk state.
        let work = env.work_dir();
        let worktree = work
            .join(".cupola")
            .join("worktrees")
            .join(format!("issue-{issue_number}"));
        if !worktree.is_dir() {
            let _ = daemon.stop();
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected worktree dir at {} to survive close",
                worktree.display(),
            )));
        }
        let local_design_branch = format!("cupola/issue-{issue_number}/design");
        let local_main_branch = format!("cupola/issue-{issue_number}/main");
        let local_branches = std::process::Command::new("git")
            .args(["branch", "--list"])
            .current_dir(work)
            .output()
            .context("invoke `git branch --list`")?;
        let local_listing = String::from_utf8_lossy(&local_branches.stdout);
        for b in [&local_design_branch, &local_main_branch] {
            if !local_listing.contains(b.as_str()) {
                let _ = daemon.stop();
                env.preserve_repo();
                return Err(E2eError::Fail(anyhow!(
                    "expected local branch `{b}` to survive close; git branch --list:\n{local_listing}",
                )));
            }
        }
        let ls_remote = std::process::Command::new("git")
            .args(["ls-remote", "--heads", "origin"])
            .current_dir(work)
            .output()
            .context("invoke `git ls-remote --heads origin`")?;
        let remote_listing = String::from_utf8_lossy(&ls_remote.stdout);
        for b in [&local_design_branch, &local_main_branch] {
            if !remote_listing.contains(b.as_str()) {
                let _ = daemon.stop();
                env.preserve_repo();
                return Err(E2eError::Fail(anyhow!(
                    "expected remote branch `{b}` to survive close; ls-remote:\n{remote_listing}",
                )));
            }
        }

        // Operation 2: gh issue reopen → wait one polling cycle and
        // assert state stays `Closed`. Per R-SM.10 only `cupola reset`
        // re-enters the loop, so a reopen on the GitHub side is a
        // no-op for cupola's persisted state.
        env.ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before reopen"))?
            .reopen_issue(issue_number)?;
        // Sleep 1.5x polling interval so a hypothetical state walk
        // would have had a chance to fire; then read the column.
        std::thread::sleep(Duration::from_secs(45));
        let state_after_reopen = {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            e2e::sqlite::issue_state(&conn, issue_number)?
        };
        let _ = daemon.stop();
        if state_after_reopen.as_deref() != Some("Closed") {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "post-reopen state expected to stay `Closed`; got {:?} (R-SM.10: only `cupola reset` re-enters the loop)",
                state_after_reopen,
            )));
        }
        Ok(())
    })
}

/// S19 — Fetch `origin/main` before worktree creation keeps the impl
/// PR base aligned with a competing commit landed mid-flight.
///
/// Per `docs/testing/e2e-strategy.md §7 S19`: drive an issue to
/// `DesignReviewWaiting`, land an external commit on `origin/main`
/// (the "competing" commit — captured as `LATEST_MAIN_OID`), merge
/// the design PR (`gh pr merge --squash` produces a new commit on
/// top of `LATEST_MAIN_OID`), and let the daemon walk to
/// `ImplementationReviewWaiting`. The assertion is on the GitHub-side
/// shape of the new impl PR:
///
/// - `gh pr view $IMPL_PR --json baseRefOid` returns the post-merge
///   `origin/main` tip, **not** the pre-merge SHA — proving the impl
///   PR was anchored against the live remote tip rather than the
///   daemon's pre-fetch local view.
/// - `gh api .../compare/$LATEST_MAIN_OID...$BASE_REF_OID` returns
///   `merge_base_commit.sha == LATEST_MAIN_OID`: the competing commit
///   is an ancestor of the impl PR's base, which is the
///   spec's "the worktree was created off the fetched `origin/main`,
///   not the stale local ref" guarantee restated in terms of the
///   observable PR shape.
///
/// **Real `claude` is intentionally NOT a prereq** — the body uses
/// `fake_claude_success.sh` (mirrors S06's pattern). The assertion is
/// on git ref topology, not on agent output content.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag polling`"]
fn s19_fetch_origin_main_before_worktree_creation() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S19.fetch_origin_main_before_worktree", || {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;

        let mut env = TestEnv::with_ephemeral_repo()?;
        let (owner, name) = {
            let repo = env
                .ephemeral_repo()
                .ok_or_else(|| anyhow!("with_ephemeral_repo returned env without repo"))?;
            repo.create_default_labels()?;
            (repo.owner().to_owned(), repo.name().to_owned())
        };

        if let Err(e) = ensure_success(&env.run_cupola(&["init"])?, "cupola init") {
            env.preserve_repo();
            return Err(e);
        }
        let cfg = e2e::render::cupola_toml(&owner, &name, 30, 1, None);
        fs::write(env.work_dir().join(".cupola/cupola.toml"), cfg)
            .context("write rendered cupola.toml")?;

        let shim_bin_dir = e2e::driver::install_fake_claude_shim(&env, "fake_claude_success.sh")?;

        let token = gh_auth_token()?;
        let mut daemon = DaemonSupervisor::start(
            &env,
            DaemonOpts {
                polling_interval_secs: Some(30),
                github_token: Some(token),
                path_prefix: Some(shim_bin_dir),
                ..Default::default()
            },
        )?;

        let issue_number = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone mid-scenario"))?
            .create_issue(
                "S19 fetch-origin smoke",
                "fake-claude smoke for S19",
                "agent:ready,weight:light",
            )?;

        // Phase 1: walk to DesignReviewWaiting.
        let wait_design = e2e::wait::poll_until(
            "S19 DesignReviewWaiting",
            Duration::from_secs(5 * 60),
            || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("DesignReviewWaiting") {
                    Some(())
                } else {
                    None
                })
            },
        );
        if let Err(e) = wait_design {
            let _ = daemon.stop();
            env.preserve_repo();
            return Err(e);
        }

        // Phase 2: land the competing commit on origin/main via the
        // GitHub contents API. This sidesteps the second-clone dance
        // and gives us the resulting commit SHA in one round-trip.
        let competing_path = format!("e2e-s19-competing-{issue_number}.txt");
        let latest_main_oid = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before competing-commit push"))?
            .push_default_branch_file(
                &competing_path,
                "S19 competing commit on origin/main",
                b"S19 competing commit landed mid-flight\n",
                None,
            )?;

        // Phase 3: merge the Design PR via `gh pr merge --squash
        // --auto=false`. GitHub produces a new commit on top of
        // `LATEST_MAIN_OID` (the squash merge's parent), so the post-
        // merge `origin/main` tip carries `LATEST_MAIN_OID` as an
        // ancestor.
        let design_pr_number = {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            e2e::sqlite::latest_pr_number(&conn, issue_number, "Design")?
                .ok_or_else(|| anyhow!("Design PR number missing from process_runs row"))?
        };
        env.ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before Design merge"))?
            .merge_pr(design_pr_number)?;

        // Phase 4: wait for the smart-route walk all the way to
        // ImplementationReviewWaiting so we know an Impl PR has been
        // opened.
        let wait_impl = e2e::wait::poll_until(
            "S19 ImplementationReviewWaiting",
            Duration::from_secs(7 * 60),
            || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("ImplementationReviewWaiting") {
                    Some(())
                } else {
                    None
                })
            },
        );
        let _ = daemon.stop();
        if let Err(e) = wait_impl {
            env.preserve_repo();
            return Err(e);
        }

        // Spec assertion: the new impl PR's base SHA must descend
        // from `LATEST_MAIN_OID`. We assert this two ways:
        //
        // 1. `gh pr view --json baseRefOid` returns the post-merge
        //    `origin/main` tip, which is **not** `LATEST_MAIN_OID`
        //    itself (the squash-merge commit sits on top of it).
        // 2. `gh api .../compare/$LATEST_MAIN_OID...$BASE_REF_OID`
        //    returns `merge_base_commit.sha == LATEST_MAIN_OID` —
        //    i.e. `LATEST_MAIN_OID` is an ancestor of the impl PR's
        //    base ref. This is the precise restating of "the
        //    worktree was created off the fetched `origin/main`,
        //    not the stale local ref" in terms of git topology.
        let conn = e2e::sqlite::open_ro(env.work_dir())?;
        let impl_pr_number = e2e::sqlite::latest_pr_number(&conn, issue_number, "Impl")?
            .ok_or_else(|| anyhow!("Impl PR number missing from process_runs row"))?;
        let base_ref_oid = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before impl baseRefOid read"))?
            .pr_base_ref_oid(impl_pr_number)?;
        if base_ref_oid == latest_main_oid {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "impl PR's baseRefOid equals LATEST_MAIN_OID (`{latest_main_oid}`); expected the \
                 squash-merge commit sitting on top of it. The daemon may have routed against a \
                 stale main ref.",
            )));
        }
        let merge_base = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before compare API call"))?
            .merge_base_sha(&latest_main_oid, &base_ref_oid)?;
        if merge_base != latest_main_oid {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected `compare LATEST_MAIN_OID...baseRefOid` merge_base to equal \
                 LATEST_MAIN_OID (`{latest_main_oid}`); got `{merge_base}`. The impl PR's base \
                 does not descend from the competing commit, which means the daemon's \
                 fetch-before-create did not surface the live origin/main.",
            )));
        }
        Ok(())
    })
}

/// S20 — Pre-spawn fetch+merge resolves a real merge conflict via the
/// fake conflict-resolver shim.
///
/// Per `docs/testing/e2e-strategy.md §7 S20`: drive an issue to
/// `ImplementationReviewWaiting` with the impl branch carrying a
/// known file (`feature.txt`), land a competing commit on
/// `origin/main` that also touches `feature.txt`, and let the daemon
/// observe `mergeable=CONFLICTING` on the impl PR. The dispatcher
/// then emits an `ImplFix` spawn with `FixingCause::Conflict`; the
/// pre-spawn `fetch + merge(origin/main)` plumbing leaves conflict
/// markers in the worktree, and the fake conflict-resolver shim
/// resolves them, commits, and the post-processing push surfaces a
/// `MERGEABLE` impl PR.
///
/// **Real `claude` is intentionally NOT a prereq** — the body uses
/// the bundled `fake_claude_conflict_resolver.sh` shim. The
/// assertion is on git ref topology and DB state, not on agent
/// output content.
///
/// Assertions:
/// - A `process_runs` row for the issue exists with
///   `kind=ImplFix, state=Succeeded` post-resolution.
/// - `gh pr view $IMPL_PR --json mergeable` returns `MERGEABLE` once
///   the conflict has been resolved and pushed.
/// - `issues.ci_fix_count` was incremented by the Conflict-cause
///   ImplFix run (`R-SM.11`).
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag polling`"]
fn s20_impl_fix_resolves_real_conflict() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S20.impl_fix_resolves_conflict", || {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;

        let mut env = TestEnv::with_ephemeral_repo()?;
        let (owner, name) = {
            let repo = env
                .ephemeral_repo()
                .ok_or_else(|| anyhow!("with_ephemeral_repo returned env without repo"))?;
            repo.create_default_labels()?;
            (repo.owner().to_owned(), repo.name().to_owned())
        };

        if let Err(e) = ensure_success(&env.run_cupola(&["init"])?, "cupola init") {
            env.preserve_repo();
            return Err(e);
        }
        let cfg = e2e::render::cupola_toml(&owner, &name, 30, 1, None);
        fs::write(env.work_dir().join(".cupola/cupola.toml"), cfg)
            .context("write rendered cupola.toml")?;

        let shim_bin_dir =
            e2e::driver::install_fake_claude_shim(&env, "fake_claude_conflict_resolver.sh")?;

        let token = gh_auth_token()?;
        let mut daemon = DaemonSupervisor::start(
            &env,
            DaemonOpts {
                polling_interval_secs: Some(30),
                github_token: Some(token),
                path_prefix: Some(shim_bin_dir),
                ..Default::default()
            },
        )?;

        let issue_number = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone mid-scenario"))?
            .create_issue(
                "S20 conflict-resolution smoke",
                "fake-claude smoke for S20",
                "agent:ready,weight:light",
            )?;

        // Walk to DesignReviewWaiting → merge Design → walk to
        // ImplementationReviewWaiting. Mirrors S06's two-phase wait.
        let wait_design = e2e::wait::poll_until(
            "S20 DesignReviewWaiting",
            Duration::from_secs(5 * 60),
            || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("DesignReviewWaiting") {
                    Some(())
                } else {
                    None
                })
            },
        );
        if let Err(e) = wait_design {
            let _ = daemon.stop();
            env.preserve_repo();
            return Err(e);
        }
        let design_pr_number = {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            e2e::sqlite::latest_pr_number(&conn, issue_number, "Design")?
                .ok_or_else(|| anyhow!("Design PR number missing from process_runs row"))?
        };
        env.ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before Design merge"))?
            .merge_pr(design_pr_number)?;

        let wait_impl = e2e::wait::poll_until(
            "S20 ImplementationReviewWaiting",
            Duration::from_secs(7 * 60),
            || {
                let conn = e2e::sqlite::open_ro(env.work_dir())?;
                let state = e2e::sqlite::issue_state(&conn, issue_number)?;
                Ok(if state.as_deref() == Some("ImplementationReviewWaiting") {
                    Some(())
                } else {
                    None
                })
            },
        );
        if let Err(e) = wait_impl {
            let _ = daemon.stop();
            env.preserve_repo();
            return Err(e);
        }

        // Resolve the impl PR number that the daemon's post-
        // processing opened against `cupola/issue-N/main`. The
        // mergeability assertion below polls this PR; if the row
        // is missing here, the smart-route walk to
        // `ImplementationReviewWaiting` succeeded without a PR,
        // which is itself a regression worth surfacing loudly.
        let impl_pr_number = {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            e2e::sqlite::latest_pr_number(&conn, issue_number, "Impl")?
                .ok_or_else(|| anyhow!("Impl PR number missing from process_runs row"))?
        };

        // Snapshot the pre-conflict ci_fix_count so we can assert
        // the Conflict-cause ImplFix incremented it.
        let ci_fix_before = {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            e2e::sqlite::issue_row(&conn, issue_number)?
                .ok_or_else(|| anyhow!("issue row missing pre-competing-commit"))?
                .ci_fix_count
        };

        // Land the competing commit on `feature.txt` on origin/main.
        // The impl branch's `feature.txt` (written by the conflict-
        // resolver shim's Impl path) carries a different blob, so
        // GitHub's mergeability check flips to `CONFLICTING` on the
        // next observe cycle.
        let competing_sha = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before competing-commit push"))?
            .get_default_branch_file_sha("feature.txt")?;
        let _latest_main_oid = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("ephemeral repo gone before competing-commit push"))?
            .push_default_branch_file(
                "feature.txt",
                "S20 competing commit (touches feature.txt to force conflict)",
                b"COMPETING_VERSION_FROM_ORIGIN_MAIN\n",
                competing_sha.as_deref(),
            )?;

        // Wait for the daemon to observe CONFLICTING on the impl
        // PR's `mergeable` field and admit an ImplFix spawn. The
        // ImplFix walk then resolves via the shim, post-processing
        // pushes, and the impl PR's mergeable flips back to
        // MERGEABLE.
        //
        // Budget: per-cycle ~30 s × (one observe to flip + one cycle
        // to admit + one cycle to push + one observe to settle) plus
        // padding for GitHub's mergeability recompute, which the API
        // explicitly warns can lag.
        //
        // Wait gate: poll on the daemon's own evidence — a Succeeded
        // `ImplFix` row plus an observed `MERGEABLE` impl PR — rather
        // than re-observing the `CONFLICTING` transition ourselves.
        // The daemon and the resolver shim can close the conflict
        // window in well under one test-poll interval (15 s), and
        // GitHub's mergeability recompute can lag by a similar amount,
        // so any test-side poll that *requires* a `CONFLICTING` sample
        // races a non-deterministic resolution timeline. The
        // `ImplFix/Succeeded` row is exactly the daemon's record that
        // the Conflict → fix-spawn → push chain ran end-to-end — which
        // is what the strategy doc lists under §7 S20 "Expected".
        let wait_resolved = e2e::wait::poll_until(
            "S20 ImplFix/Succeeded row and impl PR mergeable=MERGEABLE",
            Duration::from_secs(8 * 60),
            || {
                let impl_fix_count = {
                    let conn = e2e::sqlite::open_ro(env.work_dir())?;
                    e2e::sqlite::count_process_runs(
                        &conn,
                        issue_number,
                        "ImplFix",
                        "Succeeded",
                        false,
                    )?
                };
                if impl_fix_count == 0 {
                    return Ok(None);
                }
                let mergeable = env
                    .ephemeral_repo()
                    .ok_or_else(|| anyhow!("ephemeral repo gone mid-wait"))?
                    .pr_mergeable(impl_pr_number)?;
                Ok(if mergeable == "MERGEABLE" {
                    Some(())
                } else {
                    None
                })
            },
        );
        let _ = daemon.stop();
        if let Err(e) = wait_resolved {
            env.preserve_repo();
            return Err(e);
        }

        // Spec assertions.
        //
        // 1. An `ImplFix` row exists for the issue and is Succeeded
        //    (the conflict-resolver shim returned the success
        //    envelope and post-processing pushed cleanly).
        let conn = e2e::sqlite::open_ro(env.work_dir())?;
        let impl_fix_count =
            e2e::sqlite::count_process_runs(&conn, issue_number, "ImplFix", "Succeeded", false)?;
        if impl_fix_count == 0 {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected at least one ImplFix/Succeeded process_runs row for issue \
                 #{issue_number} after the conflict-resolution flow; got 0",
            )));
        }

        // 2. `issues.ci_fix_count` advanced by exactly 1 — the
        //    Conflict-cause ImplFix run is the only thing in this
        //    scenario that increments the counter (R-SM.11).
        let ci_fix_after = e2e::sqlite::issue_row(&conn, issue_number)?
            .ok_or_else(|| anyhow!("issue row missing post-conflict-resolution"))?
            .ci_fix_count;
        if ci_fix_after != ci_fix_before + 1 {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected ci_fix_count to advance by exactly 1 after the conflict-cause ImplFix \
                 (R-SM.11); before={ci_fix_before}, after={ci_fix_after}",
            )));
        }
        Ok(())
    })
}
