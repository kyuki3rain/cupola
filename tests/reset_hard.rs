//! Integration tests for `cupola reset --hard` (T7.8).
//!
//! Per `docs/commands/reset.md`'s "What `--hard` does (per issue)"
//! section, the hard path layers a cleanup primitive on top of the
//! soft state-reset transaction T7.7 ships:
//!
//! 1. Close every recorded Design / Impl PR via `Tracker::close_pr`.
//!    The first failure aborts before any DB clear or state reset, so
//!    a re-run sees the same world.
//! 2. Clear `process_runs.pr_number` and `issues.worktree_path` in one
//!    transaction.
//! 3. Best-effort remove the worktree directory from disk.
//! 4. Best-effort delete the local
//!    `cupola/{feature_name}/{main,design}` branches via
//!    `GitWorktree::delete_local_branch`. Errors per branch are logged
//!    and skipped.
//! 5. Run the same five-column state-reset transaction the soft path
//!    uses.
//!
//! These tests pin the close_pr-precondition + DB-clear contract by
//! exercising [`cupola::application::reset::run_hard`] in-process
//! against a real temp SQLite database and a recording `Tracker`
//! mock. The CLI binding for the `--hard` flag and the GithubTracker
//! bootstrap path it would call land in a follow-up slice; the
//! application-layer behavior is the slice this task pins.

mod common;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Context, Result, anyhow};
use async_trait::async_trait;
use common::{TestResult, init_repo};
use cupola::adapter::outbound::process_alive::NixProcessAlive;
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::port::tracker::Tracker;
use cupola::application::reset::{self, BranchAction, ResetError, WorktreeAction};
use cupola::domain::state::State;
use cupola::domain::tracker::{CreatePrRequest, LabelActorCtx, OpenIssueRecord, TrustOutcome};
use rusqlite::{Connection, params};

/// Insert one row directly into `issues` so the test can stage a
/// terminal/non-Idle row that Discover would never produce on its own.
/// Mirrors `tests/reset_command.rs::seed_issue` but adds the
/// `worktree_path` slot the hard-reset path consumes (the soft tests
/// always leave it NULL because the soft path does not touch it).
#[allow(clippy::too_many_arguments)]
fn seed_issue_with_worktree(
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

/// Insert one `process_runs` row tied to the issue with
/// `tracker_issue_number`. The values pinned to literals here are the
/// minimum required to satisfy the schema's NOT NULL columns; the
/// hard-reset path only reads `pr_number` and (indirectly) `kind` /
/// `issue_id`, so no other columns matter to the contract under test.
fn seed_process_run(
    db_path: &Path,
    tracker_issue_number: u64,
    kind: &str,
    idx: i64,
    run_generation: i64,
    pr_number: u64,
) -> TestResult {
    let conn = Connection::open(db_path)?;
    let issue_number_i64 = i64::try_from(tracker_issue_number)
        .map_err(|_| format!("issue_number {tracker_issue_number} does not fit in i64"))?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![issue_number_i64],
        |row| row.get(0),
    )?;
    let pr_number_i64 = i64::try_from(pr_number)
        .map_err(|_| format!("pr_number {pr_number} does not fit in i64"))?;
    conn.execute(
        "INSERT INTO process_runs (
            issue_id, kind, idx, run_generation, state,
            pr_number, started_at
         ) VALUES (?1, ?2, ?3, ?4, 'Succeeded', ?5, ?6)",
        params![
            issue_id,
            kind,
            idx,
            run_generation,
            pr_number_i64,
            "2026-05-03T00:00:00Z",
        ],
    )?;
    Ok(())
}

/// Snapshot of the columns soft reset is contracted to mutate, plus
/// `worktree_path` for the hard-reset DB-clear step. Keeping the
/// projection in one struct lets each test read the post-state by
/// field name instead of by tuple position, which keeps assertions
/// readable as the column set grows.
struct IssueColumns {
    state: String,
    run_generation: i64,
    ci_fix_count: i64,
    init_failure_count: i64,
    last_init_error: Option<String>,
    worktree_path: Option<String>,
}

fn read_issue_columns(
    db_path: &Path,
    issue_number: u64,
) -> Result<IssueColumns, Box<dyn std::error::Error>> {
    let issue_number_i64 = i64::try_from(issue_number)
        .map_err(|_| format!("issue_number {issue_number} does not fit in i64"))?;
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, run_generation, ci_fix_count, init_failure_count,
                last_init_error, worktree_path
         FROM issues WHERE tracker_issue_number = ?1",
        params![issue_number_i64],
        |row| {
            Ok(IssueColumns {
                state: row.get(0)?,
                run_generation: row.get(1)?,
                ci_fix_count: row.get(2)?,
                init_failure_count: row.get(3)?,
                last_init_error: row.get(4)?,
                worktree_path: row.get(5)?,
            })
        },
    )?;
    Ok(row)
}

fn read_process_run_pr_numbers(
    db_path: &Path,
    issue_number: u64,
) -> Result<Vec<Option<i64>>, Box<dyn std::error::Error>> {
    let issue_number_i64 = i64::try_from(issue_number)
        .map_err(|_| format!("issue_number {issue_number} does not fit in i64"))?;
    let conn = Connection::open(db_path)?;
    let mut stmt = conn.prepare(
        "SELECT pr_number FROM process_runs \
         WHERE issue_id = (SELECT id FROM issues WHERE tracker_issue_number = ?1) \
         ORDER BY id ASC",
    )?;
    let mapped = stmt.query_map(params![issue_number_i64], |row| {
        row.get::<_, Option<i64>>(0)
    })?;
    let mut out = Vec::new();
    for row in mapped {
        out.push(row?);
    }
    Ok(out)
}

/// `Tracker` mock that records every `close_pr` call and optionally
/// fails for one specific PR number. The other trait methods panic
/// loudly so a regression that calls (e.g.) `list_open_issues` from
/// the reset path surfaces as a test failure rather than a silently
/// swallowed default.
struct RecordingTracker {
    closed: Mutex<Vec<u64>>,
    fail_on_pr: Option<u64>,
}

impl RecordingTracker {
    fn new() -> Self {
        Self {
            closed: Mutex::new(Vec::new()),
            fail_on_pr: None,
        }
    }

    fn failing_on(pr_number: u64) -> Self {
        Self {
            closed: Mutex::new(Vec::new()),
            fail_on_pr: Some(pr_number),
        }
    }

    fn closed_prs(&self) -> Result<Vec<u64>, Box<dyn std::error::Error>> {
        let guard = self
            .closed
            .lock()
            .map_err(|_| "RecordingTracker mutex poisoned")?;
        Ok(guard.clone())
    }
}

/// `GitWorktree` mock that records every `delete_local_branch` and
/// `cleanup_worktree` call, and can configure `delete_local_branch`
/// to fail with either a benign "branch not found" error or an
/// arbitrary other error per branch name.
///
/// `run_hard` uses three methods on the trait: `cleanup_worktree`
/// (step 4 — drops the worktree directory AND prunes
/// `.git/worktrees/<feature>` metadata, issue #205),
/// `delete_local_branch` (step 5 local — removes the local
/// `cupola/{feature_name}/{main,design}` branches), and
/// `delete_remote_branch` (step 5 remote, issue #232 — pushes a
/// `--delete` for the same branches so the matching `origin` refs
/// are also cleaned up). The remaining methods (`create_worktree`,
/// `create_branch`, `push`) belong to the workspace-init flow and
/// panic here so an accidental call from a `run_hard` regression
/// surfaces as a test failure rather than a silent no-op.
struct RecordingGit {
    deleted: Mutex<Vec<String>>,
    deleted_remote: Mutex<Vec<String>>,
    cleaned_worktrees: Mutex<Vec<PathBuf>>,
    not_found: Vec<String>,
    fail_other: Vec<String>,
}

impl RecordingGit {
    fn new() -> Self {
        Self {
            deleted: Mutex::new(Vec::new()),
            deleted_remote: Mutex::new(Vec::new()),
            cleaned_worktrees: Mutex::new(Vec::new()),
            not_found: Vec::new(),
            fail_other: Vec::new(),
        }
    }

    fn with_not_found(mut self, branch: impl Into<String>) -> Self {
        self.not_found.push(branch.into());
        self
    }

    fn with_other_failure(mut self, branch: impl Into<String>) -> Self {
        self.fail_other.push(branch.into());
        self
    }

    fn deleted_branches(&self) -> Result<Vec<String>, Box<dyn std::error::Error>> {
        let guard = self
            .deleted
            .lock()
            .map_err(|_| "RecordingGit mutex poisoned")?;
        Ok(guard.clone())
    }

    fn deleted_remote_branches(&self) -> Result<Vec<String>, Box<dyn std::error::Error>> {
        let guard = self
            .deleted_remote
            .lock()
            .map_err(|_| "RecordingGit mutex poisoned")?;
        Ok(guard.clone())
    }

    fn cleaned_paths(&self) -> Result<Vec<PathBuf>, Box<dyn std::error::Error>> {
        let guard = self
            .cleaned_worktrees
            .lock()
            .map_err(|_| "RecordingGit mutex poisoned")?;
        Ok(guard.clone())
    }
}

impl GitWorktree for RecordingGit {
    fn fetch(&self) -> anyhow::Result<()> {
        panic!("RecordingGit::fetch must not be called from reset --hard");
    }
    fn merge(&self, _worktree_path: &Path, _branch: &str) -> anyhow::Result<()> {
        panic!("RecordingGit::merge must not be called from reset --hard");
    }
    fn create_worktree(
        &self,
        _path: &Path,
        _branch: &str,
        _start_point: &str,
    ) -> anyhow::Result<()> {
        panic!("RecordingGit::create_worktree must not be called from reset --hard");
    }
    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> anyhow::Result<()> {
        panic!("RecordingGit::create_branch must not be called from reset --hard");
    }
    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> anyhow::Result<()> {
        panic!("RecordingGit::checkout_branch must not be called from reset --hard");
    }
    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> anyhow::Result<()> {
        panic!("RecordingGit::commit_all_if_dirty must not be called from reset --hard");
    }
    fn push(&self, _worktree_path: &Path, _branch: &str) -> anyhow::Result<()> {
        panic!("RecordingGit::push must not be called from reset --hard");
    }
    fn cleanup_worktree(&self, path: &Path) -> anyhow::Result<()> {
        // Issue #205: reset --hard now routes worktree removal through
        // `cleanup_worktree` so the adapter can prune
        // `.git/worktrees/<feature>` metadata before the local-branch
        // delete in step 5. Record every call so the happy-path test
        // can assert the route is taken — that assertion is the
        // explicit anti-regression anchor for BUG-04.
        let mut guard = self
            .cleaned_worktrees
            .lock()
            .map_err(|_| anyhow!("RecordingGit mutex poisoned"))?;
        guard.push(path.to_path_buf());
        // Mirror the real adapter's side effect on disk: `git worktree
        // remove --force` deletes the directory, and `git worktree
        // prune` is a no-op for the filesystem when the path is
        // already gone. The fake collapses both to "rm the dir if it
        // exists" so tests asserting `path.exists() == false` after
        // reset --hard see the same observable as production.
        if path.exists() {
            std::fs::remove_dir_all(path).with_context(|| {
                format!("RecordingGit fake: rm worktree dir {}", path.display())
            })?;
        }
        Ok(())
    }
    fn delete_local_branch(&self, branch_name: &str) -> anyhow::Result<()> {
        if self.not_found.iter().any(|b| b == branch_name) {
            // Mirrors `git`'s real "branch not found" wording so the
            // use case's classifier collapses this to `NotPresent`.
            return Err(anyhow!(
                "git branch -D {branch_name} (in /tmp) exited with status 1: \
                 error: branch '{branch_name}' not found."
            ));
        }
        if self.fail_other.iter().any(|b| b == branch_name) {
            return Err(anyhow!("simulated git branch -D failure for {branch_name}"));
        }
        let mut guard = self
            .deleted
            .lock()
            .map_err(|_| anyhow!("RecordingGit mutex poisoned"))?;
        guard.push(branch_name.to_string());
        Ok(())
    }

    fn delete_remote_branch(&self, branch_name: &str) -> anyhow::Result<()> {
        // Issue #232: record the remote-delete attempt so the test
        // suite can assert that `run_hard` exercises both the local
        // and remote cleanup paths. Failure simulation reuses the
        // same `not_found` / `fail_other` knobs as the local path —
        // they classify on git's error string, not on which command
        // produced it, so a single set of knobs keeps the test
        // surface simple. The "not found" wording mirrors what
        // `git push origin --delete` emits when the remote has no
        // matching ref so the use case's `is_remote_branch_not_found`
        // collapses it to a silent success.
        if self.not_found.iter().any(|b| b == branch_name) {
            return Err(anyhow!(
                "git push origin --delete {branch_name} (in /tmp) exited with status 1: \
                 error: unable to delete '{branch_name}': remote ref does not exist"
            ));
        }
        if self.fail_other.iter().any(|b| b == branch_name) {
            return Err(anyhow!(
                "simulated git push origin --delete failure for {branch_name}"
            ));
        }
        let mut guard = self
            .deleted_remote
            .lock()
            .map_err(|_| anyhow!("RecordingGit mutex poisoned"))?;
        guard.push(branch_name.to_string());
        Ok(())
    }
}

#[async_trait]
impl Tracker for RecordingTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        panic!("RecordingTracker::list_open_issues must not be called from reset --hard");
    }
    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        panic!("RecordingTracker::check_label_actor must not be called from reset --hard");
    }
    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("RecordingTracker::create_or_find_pr must not be called from reset --hard");
    }
    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        panic!("RecordingTracker::remove_label must not be called from reset --hard");
    }
    async fn close_pr(&self, pr_number: u64) -> Result<()> {
        if Some(pr_number) == self.fail_on_pr {
            return Err(anyhow!("simulated close_pr failure for PR #{pr_number}"));
        }
        let mut guard = self
            .closed
            .lock()
            .map_err(|_| anyhow!("RecordingTracker mutex poisoned"))?;
        guard.push(pr_number);
        Ok(())
    }
}

/// Primary verification: the happy path through `reset --hard`.
///
/// One `Paused` issue with a worktree directory on disk and two
/// recorded PRs (Design + Impl) is hard-reset. The test pins the
/// load-bearing contracts:
///
/// - `Tracker::close_pr` is called once per distinct PR number, in
///   ascending order (so the per-call sequence is stable across
///   cycles and tests).
/// - The DB-clear step runs only after both `close_pr` calls
///   succeed: `process_runs.pr_number` becomes NULL for both rows
///   and `issues.worktree_path` is cleared.
/// - The on-disk worktree directory is removed (the spec's
///   best-effort step, exercised on the present-path branch).
/// - The same five-column state-reset transaction the soft path
///   applies runs last, taking the row from `Paused` to `Idle` with
///   `run_generation` incremented and the retry-history footprint
///   cleared.
#[tokio::test]
async fn reset_hard_closes_prs_clears_db_refs_and_resets_state() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Stage a Paused issue carrying the full retry-history footprint
    // *and* a worktree directory on disk so the hard-reset path's
    // PR-close + DB-clear + filesystem-clean steps all have something
    // to act on.
    let worktree_path = tmp.path().join(".cupola/worktrees/issue-42");
    std::fs::create_dir_all(&worktree_path)?;
    seed_issue_with_worktree(
        &db_path,
        42,
        "Paused",
        0,
        3,
        2,
        Some("boom"),
        Some(&worktree_path),
    )?;

    // Two recorded PRs, one each for Design and Impl, with PR
    // numbers chosen so the ascending close_pr order is observable
    // (Impl seeded first, Design seeded second — the
    // `find_pr_numbers_for_issue` query must return them sorted by
    // pr_number, not by insertion order).
    seed_process_run(&db_path, 42, "Impl", 1, 0, 11)?;
    seed_process_run(&db_path, 42, "Design", 1, 0, 10)?;

    let tracker = RecordingTracker::new();
    let git = RecordingGit::new();
    let outcome = reset::run_hard(tmp.path(), 42, &tracker, &git, &NixProcessAlive::new()).await?;

    assert_eq!(
        tracker.closed_prs()?,
        vec![10, 11],
        "close_pr must be called once per distinct PR number, ascending",
    );

    assert_eq!(
        git.deleted_branches()?,
        vec![
            "cupola/issue-42/main".to_string(),
            "cupola/issue-42/design".to_string(),
        ],
        "delete_local_branch must be called once per `cupola/{{feature_name}}/{{role}}` branch",
    );
    // Issue #232: remote-side cleanup must also fire for both
    // branches, in the same order, so a hard reset against a
    // pushed-by-init `cupola/{feature}/main` (PR #231) does not
    // leave the ref stranded on the GitHub remote. The S10 E2E
    // scenario covers this end-to-end against a bare remote; the
    // unit-test surface here pins the use-case-level call order
    // so a future regression that drops one of the two paths
    // surfaces at this layer instead of only at S10.
    assert_eq!(
        git.deleted_remote_branches()?,
        vec![
            "cupola/issue-42/main".to_string(),
            "cupola/issue-42/design".to_string(),
        ],
        "delete_remote_branch must be called once per branch, alongside the local delete",
    );
    assert_eq!(
        outcome.main_branch,
        BranchAction::Removed,
        "main branch action must be Removed when delete_local_branch succeeded",
    );
    assert_eq!(
        outcome.design_branch,
        BranchAction::Removed,
        "design branch action must be Removed when delete_local_branch succeeded",
    );

    assert_eq!(
        outcome.previous_state,
        State::Paused,
        "previous_state must be the row's state before reset",
    );
    assert_eq!(outcome.tracker_issue_number, 42);
    assert_eq!(
        outcome.worktree,
        WorktreeAction::Removed,
        "worktree action must be Removed when the on-disk path was cleaned up",
    );
    assert_eq!(
        outcome.closed_pr_count, 2,
        "closed_pr_count must equal the number of distinct PRs the tracker closed",
    );

    let row = read_issue_columns(&db_path, 42)?;
    assert_eq!(row.state, "Idle", "state must land back on Idle");
    assert_eq!(row.run_generation, 1, "run_generation must increment by 1");
    assert_eq!(row.ci_fix_count, 0, "ci_fix_count must reset to 0");
    assert_eq!(
        row.init_failure_count, 0,
        "init_failure_count must reset to 0"
    );
    assert!(
        row.last_init_error.is_none(),
        "last_init_error must clear, got {:?}",
        row.last_init_error,
    );
    assert!(
        row.worktree_path.is_none(),
        "worktree_path must clear, got {:?}",
        row.worktree_path,
    );

    let pr_numbers = read_process_run_pr_numbers(&db_path, 42)?;
    assert_eq!(
        pr_numbers,
        vec![None, None],
        "every process_runs.pr_number for this issue must be NULL after hard reset",
    );

    assert!(
        !worktree_path.exists(),
        "worktree directory {} must be removed from disk",
        worktree_path.display(),
    );

    // BUG-04 regression anchor: reset --hard MUST route worktree removal
    // through `git.cleanup_worktree` so the adapter prunes
    // `.git/worktrees/<feature>` metadata before step 5's
    // `git branch -D`. The previous raw-fs path left stale metadata
    // and silently failed the branch delete.
    let cleaned = git.cleaned_paths()?;
    assert_eq!(
        cleaned,
        vec![worktree_path.clone()],
        "reset --hard must call git.cleanup_worktree exactly once with the recorded worktree path",
    );

    Ok(())
}

/// `close_pr` failure aborts the whole hard-reset for that issue
/// before any DB clear or state reset runs. The world the next
/// `cupola reset --hard` invocation sees is identical to the world
/// before this call — the spec calls this out explicitly so a partial
/// cleanup cannot drop PR references whose tracker-side handles are
/// still open.
#[tokio::test]
async fn reset_hard_aborts_when_close_pr_fails_and_leaves_world_intact() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let worktree_path = tmp.path().join(".cupola/worktrees/issue-99");
    std::fs::create_dir_all(&worktree_path)?;
    seed_issue_with_worktree(
        &db_path,
        99,
        "Paused",
        2,
        4,
        1,
        Some("flake"),
        Some(&worktree_path),
    )?;
    seed_process_run(&db_path, 99, "Design", 1, 2, 21)?;

    let tracker = RecordingTracker::failing_on(21);
    let git = RecordingGit::new();
    let result = reset::run_hard(tmp.path(), 99, &tracker, &git, &NixProcessAlive::new()).await;

    match result {
        Ok(outcome) => panic!("expected close_pr failure to surface as Err, got Ok({outcome:?})",),
        Err(ResetError::ClosePr {
            tracker_issue_number,
            pr_number,
            ..
        }) => {
            assert_eq!(tracker_issue_number, 99);
            assert_eq!(pr_number, 21);
        }
        Err(other) => panic!("expected ResetError::ClosePr, got: {other:?}"),
    }

    let row = read_issue_columns(&db_path, 99)?;
    assert_eq!(
        row.state, "Paused",
        "state must remain Paused when close_pr aborts the cleanup",
    );
    assert_eq!(
        row.run_generation, 2,
        "run_generation must not advance on aborted hard reset",
    );
    assert_eq!(row.ci_fix_count, 4);
    assert_eq!(row.init_failure_count, 1);
    assert_eq!(row.last_init_error.as_deref(), Some("flake"));
    assert_eq!(
        row.worktree_path.as_deref(),
        worktree_path.to_str(),
        "worktree_path must survive when close_pr aborts the cleanup",
    );

    let pr_numbers = read_process_run_pr_numbers(&db_path, 99)?;
    assert_eq!(
        pr_numbers,
        vec![Some(21)],
        "process_runs.pr_number must survive when close_pr aborts the cleanup",
    );

    assert!(
        worktree_path.exists(),
        "worktree directory must survive when close_pr aborts the cleanup",
    );

    assert!(
        git.deleted_branches()?.is_empty(),
        "delete_local_branch must not be called when close_pr aborts before the branch step",
    );

    Ok(())
}

/// Defense-in-depth: a `worktree_path` value that escapes
/// `{repo_root}/.cupola/worktrees/` must NOT be passed to
/// `remove_dir_all`. The hard-reset path still runs to completion (PR
/// close, DB clear, state reset) so the row can be reused, but the
/// stray on-disk directory is left untouched. Without the safety guard,
/// a corrupted or hand-edited DB row could turn `cupola reset --hard`
/// into an arbitrary-path recursive delete.
#[tokio::test]
async fn reset_hard_skips_filesystem_cleanup_for_path_outside_worktrees_dir() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Stage a sibling directory that is *not* under
    // `.cupola/worktrees/` and seed it as the issue's `worktree_path`.
    // The hard-reset path must refuse to remove this directory.
    let stray_dir = tmp.path().join("stray-not-a-worktree");
    std::fs::create_dir_all(&stray_dir)?;
    std::fs::write(stray_dir.join("important.txt"), "do not delete\n")?;
    seed_issue_with_worktree(&db_path, 77, "Paused", 0, 0, 0, None, Some(&stray_dir))?;

    let tracker = RecordingTracker::new();
    let git = RecordingGit::new();
    let outcome = reset::run_hard(tmp.path(), 77, &tracker, &git, &NixProcessAlive::new()).await?;

    assert_eq!(outcome.previous_state, State::Paused);
    assert_eq!(outcome.tracker_issue_number, 77);
    assert_eq!(
        outcome.worktree,
        WorktreeAction::UnsafePath,
        "worktree action must be UnsafePath when the recorded path escapes the worktrees dir",
    );
    assert_eq!(outcome.closed_pr_count, 0);

    // The DB-clear and state-reset steps still run — the safety guard
    // only blocks the filesystem step. The row must be reusable on the
    // next cycle even when its `worktree_path` was bogus.
    let row = read_issue_columns(&db_path, 77)?;
    assert_eq!(row.state, "Idle", "state must still land back on Idle");
    assert!(
        row.worktree_path.is_none(),
        "DB-clear must still run when filesystem cleanup is skipped, got {:?}",
        row.worktree_path,
    );

    // The stray directory and its contents must survive. If the safety
    // guard ever regresses, this assertion fires before any test
    // fixture outside `.cupola/worktrees/` is silently wiped.
    assert!(
        stray_dir.exists(),
        "directory outside .cupola/worktrees/ must survive reset --hard",
    );
    assert!(
        stray_dir.join("important.txt").exists(),
        "files inside the out-of-prefix directory must survive reset --hard",
    );

    Ok(())
}

/// A "branch not found"-shaped error from the adapter must collapse to
/// [`BranchAction::NotPresent`] and the hard-reset path must still
/// commit. Per `docs/commands/reset.md`'s "Branches" step, a missing
/// branch is the benign case the use case is supposed to absorb so a
/// partial-cleanup re-run lands on `Idle` rather than failing the
/// command. The renderer maps `NotPresent` to the `branches: not present`
/// label (or to a mixed per-branch breakdown when only one branch was
/// missing); `try_delete_branch` deliberately does *not* log on this
/// path because the case is expected, not an operator-visible
/// diagnostic.
#[tokio::test]
async fn reset_hard_classifies_branch_not_found_as_not_present_and_still_completes() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    seed_issue_with_worktree(&db_path, 55, "Paused", 0, 0, 0, None, None)?;

    let tracker = RecordingTracker::new();
    let git = RecordingGit::new().with_not_found("cupola/issue-55/design");
    let outcome = reset::run_hard(tmp.path(), 55, &tracker, &git, &NixProcessAlive::new()).await?;

    assert_eq!(
        outcome.main_branch,
        BranchAction::Removed,
        "main branch action must be Removed when the adapter returned success",
    );
    assert_eq!(
        outcome.design_branch,
        BranchAction::NotPresent,
        "design branch action must collapse to NotPresent when the adapter's error matches \
         git's \"branch not found\" wording",
    );

    // The state-reset transaction still ran — the whole point of
    // absorbing the missing-branch case is that the cleanup makes
    // forward progress instead of erroring out on a benign condition.
    let row = read_issue_columns(&db_path, 55)?;
    assert_eq!(
        row.state, "Idle",
        "state must still land back on Idle even when a branch was reported missing",
    );

    Ok(())
}

/// A non-"branch not found" adapter error must surface as
/// [`BranchAction::Failed`] so the renderer can flip the `branches:`
/// line to `failed (see logs)`. The rest of the hard-reset path still
/// commits — branch deletion is best-effort per the spec, so the
/// row's `Paused → Idle` transition does not unwind when the delete
/// itself errored.
#[tokio::test]
async fn reset_hard_classifies_other_branch_errors_as_failed_and_still_completes() -> TestResult {
    let tmp = init_repo()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    seed_issue_with_worktree(&db_path, 56, "Paused", 0, 0, 0, None, None)?;

    let tracker = RecordingTracker::new();
    // Fail on the main branch with an arbitrary error string that does
    // *not* contain the "not found" / "which is not a branch" markers
    // the classifier looks for. The use case must surface this as
    // `Failed`, not `NotPresent`.
    let git = RecordingGit::new().with_other_failure("cupola/issue-56/main");
    let outcome = reset::run_hard(tmp.path(), 56, &tracker, &git, &NixProcessAlive::new()).await?;

    assert_eq!(
        outcome.main_branch,
        BranchAction::Failed,
        "main branch action must be Failed when the adapter raised a non-\"not found\" error",
    );
    assert_eq!(
        outcome.design_branch,
        BranchAction::Removed,
        "design branch action must still be Removed even when main delete failed — \
         per-branch failures must not short-circuit the other branch",
    );

    let row = read_issue_columns(&db_path, 56)?;
    assert_eq!(
        row.state, "Idle",
        "state must still land back on Idle even when a branch delete failed — \
         branch deletion is best-effort per the spec",
    );

    Ok(())
}
