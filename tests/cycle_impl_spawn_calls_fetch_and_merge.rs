//! Cycle wiring test for issue #267 — the *initial* `Impl` spawn must
//! refresh the worktree via `fetch + merge(default_branch)` immediately
//! before admission, exactly like the `ImplFix` spawn does (issue #254).
//!
//! Why this matters: the impl worktree is branched off the design at
//! design time, so by the time `decide_impl_running`'s Row 8 emits the
//! initial `Impl` spawn, `origin/{default}` may have advanced (e.g. the
//! design PR was merged and unrelated commits landed). Without the
//! pre-spawn fetch+merge the agent builds on a stale base and the
//! implementation PR conflicts on merge.
//!
//! The scenario seeds an `ImplementationRunning` issue with **no** impl
//! `process_run` recorded yet (decide.rs Row 8), which emits a
//! `CheckoutBranch` local action followed by the `Impl` spawn. The
//! recording fake confirms fetch is called once and merge is called once
//! with the plain `default_branch` name (the adapter prepends `origin/`
//! itself — legacy issue #248 regression guard).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, SqliteTrustedReviewSnapshotRepository,
    bootstrap,
};
use cupola::application::ci_errors_input::CiErrorEntry;
use cupola::application::config::{AgentConfig, Config, LogConfig, RunnerConfig, TrackerConfig};
use cupola::application::cycle::{CycleDeps, cycle};
use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal,
    ProbeReport, RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::spawn_pool::{ConfiguredRunner, RunnerPool};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, READY_LABEL, TrustOutcome,
};

type TestResult = Result<()>;

const ISSUE_NUMBER: u64 = 267;

/// Records every call into `fetch` / `merge` so the wiring assertions
/// can distinguish "was reached" from "passed the right args".
/// `checkout_branch` is a no-op here because `decide_impl_running`'s Row
/// 8 emits a `CheckoutBranch` local action ahead of the spawn; the rest
/// of the surface that this cycle never touches stays `unreachable!`.
#[derive(Default)]
struct RecordingGitWorktree {
    fetch_calls: AtomicUsize,
    merge_calls: Mutex<Vec<(PathBuf, String)>>,
}

impl RecordingGitWorktree {
    fn fetch_count(&self) -> usize {
        self.fetch_calls.load(Ordering::SeqCst)
    }
    fn merge_calls(&self) -> Vec<(PathBuf, String)> {
        self.merge_calls
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

impl GitWorktree for RecordingGitWorktree {
    fn fetch(&self) -> Result<()> {
        self.fetch_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn merge(&self, worktree_path: &Path, branch: &str) -> Result<()> {
        if let Ok(mut guard) = self.merge_calls.lock() {
            guard.push((worktree_path.to_path_buf(), branch.to_string()));
        }
        Ok(())
    }
    fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
        unreachable!("create_worktree must not be reached this cycle");
    }
    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("create_branch must not be reached this cycle");
    }
    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        // Row 8 of `decide_impl_running` precedes the Impl spawn with a
        // `CheckoutBranch` onto `cupola/{feature_name}/main`. No-op here.
        Ok(())
    }
    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
        Ok(())
    }
    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        Ok(())
    }
    fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
        unreachable!("cleanup_worktree must not be reached this cycle");
    }
    fn delete_local_branch(&self, _branch: &str) -> Result<()> {
        unreachable!("delete_local_branch must not be reached this cycle");
    }
    fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
        unreachable!("delete_remote_branch must not be reached this cycle");
    }
}

/// Minimal tracker: lists the seeded issue and trusts the label actor.
/// `observe_pr` is never reached because the Row 8 scenario has no
/// recorded `process_run` and therefore no PR numbers to observe.
struct CycleTracker;

#[async_trait]
impl cupola::application::port::tracker::Tracker for CycleTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(vec![OpenIssueRecord {
            issue_number: ISSUE_NUMBER,
            title: "fixture".into(),
            body: "body".into(),
            labels: vec![READY_LABEL.into()],
            weight: Some(TaskWeight::Medium),
            has_ready_label: true,
        }])
    }

    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        Ok(TrustOutcome::Trusted)
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        unreachable!("create_or_find_pr must not be reached in this test");
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        unreachable!("remove_label must not be reached in this test");
    }

    async fn observe_pr(&self, _pr_number: u64) -> Result<Option<PrObservation>> {
        unreachable!("observe_pr must not be reached: Row 8 has no recorded PR numbers");
    }

    async fn fetch_ci_failure_details(&self, _pr_number: u64) -> Result<Vec<CiErrorEntry>> {
        unreachable!("fetch_ci_failure_details must not be reached for an initial Impl spawn");
    }
}

/// Fake runner that captures the [`InputBundle`] passed to `spawn`.
struct CapturingRunner {
    captured: Arc<Mutex<Option<InputBundle>>>,
    next_pid: AtomicU32,
}

impl CapturingRunner {
    fn new(captured: Arc<Mutex<Option<InputBundle>>>) -> Self {
        Self {
            captured,
            next_pid: AtomicU32::new(26700),
        }
    }
}

#[async_trait]
impl AgentRunner for CapturingRunner {
    fn id(&self) -> &str {
        "fake-runner"
    }
    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
        Ok(Slot::for_runner(self))
    }
    async fn spawn(
        &self,
        mut slot: Slot,
        req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
        if let Ok(mut guard) = self.captured.lock() {
            *guard = Some(req.inputs.clone());
        }
        let release = slot.take_release();
        let pid = self.next_pid.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(SleepingHandle {
            pid,
            started_at: Utc::now(),
            release,
        }))
    }
    async fn probe(&self) -> Result<ProbeReport> {
        Ok(ProbeReport {
            runner_id: "fake-runner".into(),
            ok: true,
            message: None,
        })
    }
}

struct SleepingHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    release: Option<SlotRelease>,
}

impl Drop for SleepingHandle {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            release();
        }
    }
}

#[async_trait]
impl AgentHandle for SleepingHandle {
    fn pid(&self) -> u32 {
        self.pid
    }
    fn started_at(&self) -> DateTime<Utc> {
        self.started_at
    }
    fn try_wait(&mut self) -> Result<bool> {
        Ok(false)
    }
    async fn request_kill(&mut self, _signal: KillSignal) -> Result<()> {
        Ok(())
    }
    async fn wait(self: Box<Self>) -> Result<AgentExit> {
        Ok(AgentExit {
            exit_status: AgentExitStatus::Code(0),
            final_session_id: None,
            rate_limit: None,
            parsed_output: None,
        })
    }
}

/// Seed an `ImplementationRunning` issue with **no** impl `process_run`
/// row — the decide.rs Row 8 shape that emits the initial `Impl` spawn.
fn seed_impl_running_no_process(
    db_path: &Path,
    tracker_issue_number: u64,
    worktree_path: &str,
    feature_name: &str,
) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET state = 'ImplementationRunning', \
         worktree_path = ?2, feature_name = ?3 \
         WHERE tracker_issue_number = ?1",
        params![
            i64::try_from(tracker_issue_number)?,
            worktree_path,
            feature_name,
        ],
    )?;
    Ok(())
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
            default_branch: "main".into(),
            trusted_associations: vec!["OWNER".into()],
            trusted_reviewers: vec!["trusted-reviewer".into()],
            close_issue_on_completed: false,
            strip_close_keywords_from_design_pr: true,
        },
        agent: AgentConfig {
            runners: vec![RunnerConfig {
                id: "fake-runner".into(),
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

fn build_deps(
    tmp_path: &Path,
    tracker: Arc<CycleTracker>,
    worktree: Arc<dyn GitWorktree>,
    captured: Arc<Mutex<Option<InputBundle>>>,
) -> Result<CycleDeps> {
    let db_path = tmp_path.join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo: Arc<dyn IssueRepository> = Arc::new(SqliteIssueRepository::new(conn));

    let conn_runs = bootstrap(&db_path)?;
    let process_run_repo: Arc<dyn ProcessRunRepository> =
        Arc::new(SqliteProcessRunRepository::new(conn_runs));
    let snapshot_conn = bootstrap(&db_path)?;
    let snapshot_repo: Arc<
        dyn cupola::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository,
    > = Arc::new(SqliteTrustedReviewSnapshotRepository::new(snapshot_conn));

    let pool_inner = RunnerPool::new(vec![ConfiguredRunner::new(
        Arc::new(CapturingRunner::new(captured)),
        100,
    )]);
    let pool = Arc::new(tokio::sync::Mutex::new(pool_inner));

    Ok(CycleDeps {
        tracker: tracker as Arc<dyn cupola::application::port::tracker::Tracker>,
        issue_repo,
        process_run_repo,
        snapshot_repo,
        worktree,
        config: Arc::new(build_test_config()),
        pool,
        repo_root: Arc::new(tmp_path.to_path_buf()),
    })
}

fn insert_idle_issue(deps: &CycleDeps) -> Result<()> {
    assert!(deps.issue_repo.insert_idle_if_absent(&OpenIssueRecord {
        issue_number: ISSUE_NUMBER,
        title: "fixture".into(),
        body: "body".into(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    })?);
    Ok(())
}

/// Issue #267 acceptance: the initial `Impl` spawn (decide.rs Row 8)
/// must fetch + merge `origin/{default}` before the agent runs, mirroring
/// the ImplFix wiring. The recording fake confirms the call shape:
/// fetch once, merge once against the worktree path with the plain
/// `default_branch` name (the adapter prepends `origin/` itself).
#[tokio::test]
async fn initial_impl_spawn_calls_fetch_then_merge_with_default_branch() -> TestResult {
    let tmp = TempDir::new()?;
    let worktree_path = tmp.path().join("worktree-267");
    std::fs::create_dir_all(&worktree_path)?;

    let worktree = Arc::new(RecordingGitWorktree::default());
    let tracker = Arc::new(CycleTracker);
    let captured = Arc::new(Mutex::new(None));
    let deps = build_deps(
        tmp.path(),
        Arc::clone(&tracker),
        Arc::clone(&worktree) as Arc<dyn GitWorktree>,
        Arc::clone(&captured),
    )?;
    insert_idle_issue(&deps)?;
    seed_impl_running_no_process(
        &tmp.path().join(".cupola/cupola.db"),
        ISSUE_NUMBER,
        worktree_path
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("non-utf8 worktree path"))?,
        "issue-267",
    )?;

    cycle(&deps).await?;

    assert_eq!(
        worktree.fetch_count(),
        1,
        "initial Impl spawn must call fetch exactly once before admission",
    );
    let merge_calls = worktree.merge_calls();
    assert_eq!(
        merge_calls.len(),
        1,
        "initial Impl spawn must call merge exactly once before admission; got {merge_calls:?}",
    );
    let (path, branch) = &merge_calls[0];
    assert_eq!(
        path, &worktree_path,
        "merge must run against the issue's worktree path",
    );
    assert_eq!(
        branch, "main",
        "merge must receive the plain default branch name; the adapter prepends `origin/` itself \
         (legacy issue #248 regression guard)",
    );

    // The Impl spawn copies no input files per the per-skill contract —
    // confirm a spawn was actually observed so the test is not silently
    // passing on a cycle that emitted nothing.
    let bundle = captured
        .lock()
        .map_err(|_| anyhow::anyhow!("captured bundle mutex poisoned"))?
        .clone()
        .ok_or_else(|| anyhow::anyhow!("CapturingRunner must have observed one Impl spawn"))?;
    assert!(
        bundle.files.is_empty(),
        "initial Impl spawn copies no inputs; files present were: {:?}",
        bundle.files.keys().collect::<Vec<_>>(),
    );
    Ok(())
}
