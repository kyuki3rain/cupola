//! Cycle integration test for issue #123 — `Idle` + trusted +
//! uninitialized issue must drive `cycle()` end-to-end through to
//! `LocalAction::InitializeWorkspace` Execute, observable as a
//! persisted `worktree_path` and an on-disk worktree directory.
//!
//! This test sits one layer above
//! `tests/execute_local_action.rs`: that file pins
//! `execute_local_actions` directly with stub adapters; this file
//! drives the whole cycle (Discover → Collect → Decide → Persist →
//! Execute) against a real `GitCli` adapter and a real
//! `SqliteIssueRepository`, asserting that:
//!
//! 1. After one `cycle()` call against an `Idle`/uninitialized issue
//!    whose tracker actor is trusted, the SQLite row's
//!    `worktree_path` column is populated with
//!    `{repo_root}/.cupola/worktrees/issue-{number}`.
//! 2. The corresponding worktree directory exists on disk (so we
//!    know `initialize_workspace` ran end-to-end, not just that the
//!    persistence write fired against a fake outcome).
//! 3. The persisted `state` is still `Idle` — `decide_idle` row 5
//!    holds the row in `Idle` while emitting `InitializeWorkspace`,
//!    so a regression that flipped state too early would surface
//!    here.
//!
//! This is the cycle integration test the issue's acceptance
//! criteria explicitly call for.

use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::Mutex;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use rusqlite::Connection;
use tempfile::TempDir;

use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteTrustedReviewSnapshotRepository, bootstrap,
};
use cupola::application::config::{AgentConfig, Config, LogConfig, RunnerConfig, TrackerConfig};
use cupola::application::cycle::{CycleDeps, cycle};
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::port::tracker::Tracker;
use cupola::application::spawn_pool::RunnerPool;
use cupola::domain::process_run::{NewProcessRun, ParsedOutput, ProcessRun};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome,
};

type TestResult = Result<()>;

/// Trusted tracker fake — answers `Trusted` for every `agent:ready`
/// trust check Collect drives, so the seeded `Idle` row reaches
/// `decide_idle` row 5 (uninitialized + trusted).
/// `create_or_find_pr` panics because the cycle under test must not
/// produce a CreatePr action — the row stays in `Idle` after dispatch
/// and only emits the `InitializeWorkspace` local action.
struct TrustedTracker {
    issues: Vec<OpenIssueRecord>,
    trust_check_calls: Mutex<Vec<u64>>,
    remove_label_calls: Mutex<Vec<(u64, String)>>,
}

impl TrustedTracker {
    fn new(issues: Vec<OpenIssueRecord>) -> Self {
        Self {
            issues,
            trust_check_calls: Mutex::new(Vec::new()),
            remove_label_calls: Mutex::new(Vec::new()),
        }
    }

    fn remove_label_calls(&self) -> Result<Vec<(u64, String)>> {
        let guard = self
            .remove_label_calls
            .lock()
            .map_err(|_| anyhow!("remove_label_calls mutex poisoned"))?;
        Ok(guard.clone())
    }

    fn trust_check_count(&self) -> Result<usize> {
        let guard = self
            .trust_check_calls
            .lock()
            .map_err(|_| anyhow!("trust_check_calls mutex poisoned"))?;
        Ok(guard.len())
    }
}

#[async_trait]
impl Tracker for TrustedTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(self.issues.clone())
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        if let Ok(mut guard) = self.trust_check_calls.lock() {
            guard.push(ctx.issue_number);
        }
        Ok(TrustOutcome::Trusted)
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!(
            "TrustedTracker::create_or_find_pr must not be called from the \
             InitializeWorkspace cycle integration: row 5 only emits a local \
             action — a CreatePr call here would mean Decide regressed",
        );
    }

    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        if let Ok(mut guard) = self.remove_label_calls.lock() {
            guard.push((issue_number, label.to_string()));
        }
        Ok(())
    }
}

/// Stub `ProcessRunRepository` — Resolve and the spawn-pool path are
/// not exercised here. The cycle's Phase 1 reaches into the pool
/// (which is empty) but does not touch the process_run repo until an
/// entry exits, so panicking here surfaces a regression that
/// reintroduced a non-pool spawn write path.
struct PanickingProcessRunRepository;

impl ProcessRunRepository for PanickingProcessRunRepository {
    fn insert_running(&self, _new: &NewProcessRun) -> Result<i64> {
        panic!("PanickingProcessRunRepository::insert_running must not be reached");
    }

    fn set_pid(&self, _run_id: i64, _pid: u32) -> Result<()> {
        panic!("PanickingProcessRunRepository::set_pid must not be reached");
    }

    fn list_running(&self) -> Result<Vec<ProcessRun>> {
        panic!("PanickingProcessRunRepository::list_running must not be reached");
    }

    fn mark_succeeded(
        &self,
        _run_id: i64,
        _parsed_output: &ParsedOutput,
        _final_session_id: Option<&str>,
    ) -> Result<()> {
        panic!("PanickingProcessRunRepository::mark_succeeded must not be reached");
    }

    fn mark_failed(
        &self,
        _run_id: i64,
        _error_message: &str,
        _final_session_id: Option<&str>,
    ) -> Result<()> {
        panic!("PanickingProcessRunRepository::mark_failed must not be reached");
    }

    fn mark_stale(
        &self,
        _run_id: i64,
        _error_message: &str,
        _final_session_id: Option<&str>,
    ) -> Result<()> {
        panic!("PanickingProcessRunRepository::mark_stale must not be reached");
    }

    fn mark_pr_created(&self, _run_id: i64, _pr_number: u64) -> Result<()> {
        panic!("PanickingProcessRunRepository::mark_pr_created must not be reached");
    }

    fn append_delivered_thread_id(&self, _run_id: i64, _thread_id: &str) -> Result<()> {
        panic!("PanickingProcessRunRepository::append_delivered_thread_id must not be reached");
    }

    fn consecutive_failures(
        &self,
        _issue_id: i64,
        _kind: cupola::domain::process_run::ProcessRunKind,
        _run_generation: u32,
    ) -> Result<u32> {
        panic!("PanickingProcessRunRepository::consecutive_failures must not be reached");
    }

    fn latest_per_kind_in_generation(
        &self,
        _issue_id: i64,
        _run_generation: u32,
    ) -> Result<Vec<cupola::application::port::process_run_repository::RawProcessRow>> {
        // Collect's per-issue read calls into this surface even for
        // Completed / non-spawning cycles; returning empty matches the
        // SQLite adapter's behaviour for a never-admitted issue, so
        // the snapshot still surfaces every persisted issue without
        // forcing this stub to model spawn state it does not exercise.
        Ok(Vec::new())
    }
}

fn ready_record(number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: "body".into(),
        labels: vec![READY_LABEL.into(), "weight:medium".into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

fn build_test_config() -> Config {
    Config {
        language: "ja".into(),
        polling_interval_secs: 60,
        max_retries: 3,
        max_ci_fix_cycles: 3,
        stall_timeout_secs: 1800,
        tracker: TrackerConfig {
            kind: "github".into(),
            owner: "alice".into(),
            repo: "demo".into(),
            // The integration repo's first commit is on `main` and the
            // bare remote has been pushed with that commit (see
            // `init_repo_with_main_commit`), so the cycle's
            // `format!("origin/{}", default_branch)` resolves to a real
            // remote-tracking ref (`origin/main`) after the use case's
            // `git fetch origin` step (issue #253). Without that push,
            // `git worktree add -b ... origin/main` would fail and the
            // test would observe an init failure instead.
            default_branch: "main".into(),
            trusted_associations: vec!["Owner".into(), "Member".into()],
            trusted_reviewers: Vec::new(),
            close_issue_on_completed: true,
            strip_close_keywords_from_design_pr: true,
        },
        agent: AgentConfig {
            runners: vec![RunnerConfig {
                id: "primary".into(),
                kind: "claude-code".into(),
                priority: 100,
                max_concurrent: 2,
            }],
            permissions: Default::default(),
        },
        log: LogConfig {
            level: "info".into(),
        },
    }
}

/// Initialise a fresh git repo at `repo` with `main` as the initial
/// branch and one commit so `main` resolves to a real ref.
/// `initialize_workspace` calls `git worktree add -b ... main`, which
/// requires `main` to exist *as a ref* — a brand-new `git init` repo
/// with no commits would refuse the worktree add and the cycle would
/// observe an init failure rather than the success path under test.
///
/// Also creates a bare repo at `remote` and wires it as `origin` so
/// `initialize_workspace`'s push of `cupola/{feature}/main` (issue
/// #230) has a target. Without `origin` the cycle observes a push
/// failure and walks `init_failure_count`, masking the success path
/// under test.
fn init_repo_with_main_commit(repo: &Path, remote: &Path) -> TestResult {
    let parent = remote
        .parent()
        .ok_or_else(|| anyhow!("bare path {} has no parent", remote.display()))?;
    git(
        parent,
        &[
            "init",
            "--bare",
            "--initial-branch=main",
            remote
                .to_str()
                .ok_or_else(|| anyhow!("non-UTF-8 bare path {}", remote.display()))?,
        ],
    )?;

    git(repo, &["init", "--quiet"])?;
    git(repo, &["symbolic-ref", "HEAD", "refs/heads/main"])?;
    git(repo, &["config", "user.email", "test@example.com"])?;
    git(repo, &["config", "user.name", "Test"])?;
    git(
        repo,
        &[
            "remote",
            "add",
            "origin",
            remote
                .to_str()
                .ok_or_else(|| anyhow!("non-UTF-8 remote path {}", remote.display()))?,
        ],
    )?;
    std::fs::write(repo.join("README.md"), "test repo\n")?;
    git(repo, &["add", "README.md"])?;
    git(repo, &["commit", "--quiet", "-m", "initial"])?;
    // Publish `main` to the bare remote so `git fetch origin` populates
    // `refs/remotes/origin/main` — issue #253 anchors the workspace-init
    // `start_point` to `origin/main`, and `git worktree add -b ... origin/main`
    // would fail with "invalid reference" if the remote-tracking ref
    // were absent. Mirrors what a real operator's repo looks like after
    // a normal `git push` on `main`.
    git(repo, &["push", "--quiet", "origin", "main"])?;
    Ok(())
}

fn git(dir: &Path, args: &[&str]) -> TestResult {
    let output = Command::new("git").args(args).current_dir(dir).output()?;
    if !output.status.success() {
        anyhow::bail!(
            "git {} failed ({}): {}",
            args.join(" "),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim(),
        );
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
struct InitColumns {
    state: String,
    worktree_path: Option<String>,
    init_failure_count: i64,
    last_init_error: Option<String>,
}

fn read_init_columns(db_path: &Path, tracker_issue_number: u64) -> Result<InitColumns> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, worktree_path, init_failure_count, last_init_error \
         FROM issues WHERE tracker_issue_number = ?1",
        rusqlite::params![i64::try_from(tracker_issue_number)?],
        |row| {
            Ok(InitColumns {
                state: row.get(0)?,
                worktree_path: row.get(1)?,
                init_failure_count: row.get(2)?,
                last_init_error: row.get(3)?,
            })
        },
    )?;
    Ok(row)
}

/// Primary acceptance-criteria verification per issue #123:
///
/// > cycle integration test: `Idle` + trusted + uninitialized な issue
/// > に対して cycle が `InitializeWorkspace` を実行し、
/// > `worktree_path` が persist されることを確認。
///
/// The test seeds nothing in the DB up-front: Discover discovers
/// the new ready-labelled tracker issue, Collect builds the snapshot,
/// Decide picks `decide_idle` row 5, Persist holds in `Idle`, and
/// Execute drives the new `execute_local_actions`
/// → `initialize_workspace` → `record_init_success` chain. The single
/// `cycle()` call below exercises every layer end-to-end.
#[tokio::test]
async fn cycle_dispatches_initialize_workspace_for_trusted_uninitialized_idle_issue() -> TestResult
{
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    let repo_root_buf = tmp.path().join("repo");
    std::fs::create_dir(&repo_root_buf)?;
    init_repo_with_main_commit(&repo_root_buf, &remote)?;
    let repo_root = repo_root_buf.as_path();

    let db_path = repo_root.join(".cupola").join("cupola.db");
    // The .cupola directory was created by init_repo_with_main_commit
    // implicitly? No — bootstrap creates the parent directory if
    // needed. We'll let it.
    let issue_repo = Arc::new(SqliteIssueRepository::new(bootstrap(&db_path)?));
    let snapshot_repo = Arc::new(SqliteTrustedReviewSnapshotRepository::new(bootstrap(
        &db_path,
    )?));

    let tracker_issue_number = 222u64;
    let tracker = Arc::new(TrustedTracker::new(vec![ready_record(
        tracker_issue_number,
    )]));
    let worktree = Arc::new(GitCli::new(repo_root));

    let deps = CycleDeps {
        tracker: tracker.clone(),
        issue_repo: issue_repo.clone(),
        process_run_repo: Arc::new(PanickingProcessRunRepository),
        snapshot_repo,
        worktree,
        config: Arc::new(build_test_config()),
        pool: Arc::new(tokio::sync::Mutex::new(RunnerPool::new(Vec::new()))),
        repo_root: Arc::new(repo_root.to_path_buf()),
    };

    cycle(&deps).await?;

    // === Trust check actually ran === — Collect gates the trust check
    // on `has_ready_label && state == Idle`, so a regression that
    // dropped the gate or skipped the Collect call would have an
    // empty count here. Asserting the count alongside the persisted
    // outcomes catches a silently bypassed-trust regression that
    // would otherwise let the assertions below pass against a row
    // Decide somehow short-circuited.
    assert_eq!(
        tracker.trust_check_count()?,
        1,
        "Collect must invoke check_label_actor exactly once for the new Idle issue",
    );

    // === Persisted DB row matches the success contract === — the
    // expected shape comes from `decide_idle` row 5 plus
    // `record_init_success`'s write set:
    //
    // - `state = Idle`         — row 5 stays in `Idle`.
    // - `worktree_path = Some({repo_root}/.cupola/worktrees/issue-222)` — set by record_init_success.
    // - `init_failure_count = 0` — record_init_success resets it.
    // - `last_init_error = None` — record_init_success clears it.
    let expected_worktree = repo_root
        .join(".cupola/worktrees/issue-222")
        .to_str()
        .ok_or_else(|| anyhow!("test setup produced non-UTF-8 worktree path"))?
        .to_owned();
    let after = read_init_columns(&db_path, tracker_issue_number)?;
    assert_eq!(
        after,
        InitColumns {
            state: "Idle".into(),
            worktree_path: Some(expected_worktree.clone()),
            init_failure_count: 0,
            last_init_error: None,
        },
        "after one cycle, the trusted-ready uninitialized Idle row must have its \
         worktree_path persisted and the init-failure bookkeeping at clean defaults; \
         the row must stay in Idle (decide_idle row 5)",
    );

    // === Worktree actually exists on disk === — proves
    // `initialize_workspace` ran end-to-end through the real `GitCli`
    // adapter, not just that `record_init_success` was called against
    // a fake outcome. The per-feature spec scaffold is also asserted
    // because it is part of the success contract
    // (`tests/initialize_workspace.rs`); a future regression that
    // dropped the scaffold step would surface here.
    let worktree_path_on_disk = Path::new(&expected_worktree);
    assert!(
        worktree_path_on_disk.is_dir(),
        "cycle must have created the worktree directory at {} (initialize_workspace ran)",
        worktree_path_on_disk.display(),
    );
    assert!(
        worktree_path_on_disk
            .join(".cupola/specs/issue-222/spec.json")
            .is_file(),
        "cycle must have scaffolded the per-feature spec.json inside the new worktree",
    );

    // === Tracker side-effects must be inert === — `decide_idle` row 5
    // emits no `tracker_actions`, so `remove_label` must not have
    // been called. A regression that misrouted the row through the
    // untrusted-actor branch would have stripped `agent:ready` and
    // surface here.
    let label_calls = tracker.remove_label_calls()?;
    assert!(
        label_calls.is_empty(),
        "decide_idle row 5 emits no tracker actions; observed remove_label calls: {label_calls:?}",
    );

    Ok(())
}
