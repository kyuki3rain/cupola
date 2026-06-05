//! Integration test for issue #122 — cycle Phase 1 wiring.
//!
//! Pins the contract that `application::cycle::cycle` invokes
//! `RunnerPool::collect_exited` and routes each drained entry through
//! `resolve_exited_run` against the configured `ProcessRunRepository`.
//!
//! Setup:
//! 1. Real `SqliteIssueRepository` + `SqliteProcessRunRepository`
//!    against a temp DB seeded with one Idle issue.
//! 2. A `RunnerPool` pre-loaded with one admitted spawn whose fake
//!    handle reports `try_wait() == true` immediately and
//!    `wait()` returns a clean exit (`Code(0)`) with no parsed
//!    output.
//! 3. Cycle runs once with stub adapters for the other ports (the
//!    cycle's Discover/Decide/Persist/Execute path is exercised
//!    elsewhere; this file's job is the Phase 1 wiring only).
//!
//! Verification:
//! - The pre-admitted ProcessRun row transitions from `Running` to
//!   `Failed` with `error_message` containing `parse failure` (the
//!   clean-exit + None parsed_output branch in `resolve.rs`).
//! - The pool's `entries` map is empty after the cycle.
//!
//! A regression that left Phase 1 unwired would leave the row at
//! `state = 'Running'` and the pool at `len() == 1` — both observable
//! here.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, SqliteTrustedReviewSnapshotRepository,
    bootstrap,
};
use cupola::application::config::{AgentConfig, Config, LogConfig, RunnerConfig, TrackerConfig};
use cupola::application::cycle::{CycleDeps, cycle};
use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal,
    ProbeReport, RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::port::tracker::Tracker;
use cupola::application::spawn_pool::{
    AdmissionContext, ConfiguredRunner, PoolAdmissionOutcome, RunnerPool,
};
use cupola::domain::decision::SpawnAction;
use cupola::domain::process_run::{ProcessRunKind, ProcessRunState};
use cupola::domain::session::SessionMode;
use cupola::domain::state::State;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome,
};

type TestResult = Result<()>;

struct EmptyTracker;

#[async_trait]
impl Tracker for EmptyTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        // No tracker work this cycle — Phase 1 (Resolve) is the focus.
        Ok(Vec::new())
    }

    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        Ok(TrustOutcome::Untrusted)
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        unreachable!("create_or_find_pr must not be reached this cycle");
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        unreachable!("remove_label must not be reached this cycle");
    }
}

struct PanickingGitWorktree;

impl GitWorktree for PanickingGitWorktree {
    fn fetch(&self) -> Result<()> {
        unreachable!("fetch must not be reached this cycle");
    }
    fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("merge must not be reached this cycle");
    }
    fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
        unreachable!("create_worktree must not be reached this cycle");
    }
    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("create_branch must not be reached this cycle");
    }
    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("checkout_branch must not be reached this cycle");
    }
    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
        unreachable!("commit_all_if_dirty must not be reached this cycle");
    }
    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("push must not be reached this cycle");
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

/// Fake runner that hands out instantly-exited handles whose `wait()`
/// returns a clean `Code(0)` with `parsed_output = None`. Resolve maps
/// that to the parse-failure branch (`mark_failed` with the
/// `parse failure` substring), which is the exact terminal write this
/// test asserts the cycle reached.
struct FakeRunner {
    next_pid: AtomicU32,
}

impl FakeRunner {
    fn new() -> Self {
        Self {
            next_pid: AtomicU32::new(11000),
        }
    }
}

#[async_trait]
impl AgentRunner for FakeRunner {
    fn id(&self) -> &str {
        "fake-runner"
    }

    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
        Ok(Slot::for_runner(self))
    }

    async fn spawn(
        &self,
        mut slot: Slot,
        _req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
        let release = slot.take_release();
        let pid = self.next_pid.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(InstantExitHandle {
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

struct InstantExitHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    release: Option<SlotRelease>,
}

impl Drop for InstantExitHandle {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            release();
        }
    }
}

#[async_trait]
impl AgentHandle for InstantExitHandle {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn started_at(&self) -> DateTime<Utc> {
        self.started_at
    }

    fn try_wait(&mut self) -> Result<bool> {
        Ok(true)
    }

    async fn request_kill(&mut self, _signal: KillSignal) -> Result<()> {
        Ok(())
    }

    async fn wait(self: Box<Self>) -> Result<AgentExit> {
        // Clean exit + no parsed output drives Resolve into the
        // parse-failure branch. The `parse failure` substring is what
        // the test asserts on; pinning it through the cycle proves
        // Phase 1 is wired into the resolve_exited_run call site.
        Ok(AgentExit {
            exit_status: AgentExitStatus::Code(0),
            final_session_id: None,
            rate_limit: None,
            parsed_output: None,
        })
    }
}

fn ready_record(number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: "body".to_string(),
        labels: vec![READY_LABEL.to_string(), "weight:medium".to_string()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

fn issue_id_for(db_path: &Path, tracker_issue_number: u64) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

fn build_test_config() -> Config {
    Config {
        language: "ja".into(),
        polling_interval_secs: 60,
        max_retries: 3,
        max_ci_fix_cycles: 3,
        // Generous stall window so the pre-admitted entry is not
        // misclassified as stalled this cycle — the test pins the
        // Phase 1 Resolve path, not stall detection.
        stall_timeout_secs: 1800,
        tracker: TrackerConfig {
            kind: "github".into(),
            owner: "alice".into(),
            repo: "demo".into(),
            default_branch: "main".into(),
            trusted_associations: vec!["Owner".into()],
            trusted_reviewers: vec![],
            close_issue_on_completed: true,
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

fn admission_context(issue_id: i64) -> AdmissionContext {
    let mut files = BTreeMap::new();
    files.insert(PathBuf::from("issue.md"), b"# body".to_vec());
    AdmissionContext {
        issue_id,
        worktree: PathBuf::from("/tmp/cupola-fake-worktree"),
        language: "ja".to_string(),
        model: Some("claude-sonnet-4-6".to_string()),
        inputs: InputBundle { files },
        feature_name: None,
    }
}

#[tokio::test]
async fn cycle_drives_resolve_phase_for_pre_admitted_pool_entry() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    // Real SQLite repos for the issue + process_run tables. Two
    // connections — one for the issue repo CycleDeps holds, one for
    // the process_run repo CycleDeps holds + the pool's admit path.
    let conn_issues = bootstrap(&db_path)?;
    let issue_repo: Arc<dyn IssueRepository> = Arc::new(SqliteIssueRepository::new(conn_issues));

    // Seed one Idle issue.
    assert!(issue_repo.insert_idle_if_absent(&ready_record(1212))?);
    let issue_id = issue_id_for(&db_path, 1212)?;

    let conn_runs = bootstrap(&db_path)?;
    let process_run_repo = Arc::new(SqliteProcessRunRepository::new(conn_runs));

    let snapshot_conn = bootstrap(&db_path)?;
    let snapshot_repo: Arc<dyn cupola::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository> =
        Arc::new(SqliteTrustedReviewSnapshotRepository::new(snapshot_conn));

    // Pool with the fake runner; admit one spawn so the entry is
    // present when cycle() runs Phase 1.
    let pool_inner = RunnerPool::new(vec![ConfiguredRunner::new(
        Arc::new(FakeRunner::new()),
        100,
    )]);
    let pool = Arc::new(tokio::sync::Mutex::new(pool_inner));

    let admitted_run_id = {
        let mut pool_guard = pool.lock().await;
        match pool_guard
            .admit(
                process_run_repo.as_ref(),
                admission_context(issue_id),
                SpawnAction::Process {
                    kind: ProcessRunKind::Design,
                    causes: vec![],
                    session: SessionMode::New,
                },
                State::Idle,
            )
            .await?
        {
            PoolAdmissionOutcome::Admitted(id) => id,
            PoolAdmissionOutcome::Deferred(r) => {
                return Err(anyhow!("test setup: pool admit deferred ({r:?})"));
            }
        }
    };

    // Sanity: row is Running and pool tracks it before the cycle.
    let pre = process_run_repo.list_running()?;
    assert_eq!(
        pre.len(),
        1,
        "test setup: exactly one Running row must exist before cycle",
    );
    assert_eq!(pre[0].id, admitted_run_id);
    assert_eq!(pool.lock().await.len(), 1);

    // Drive one cycle. The tracker is empty so Phases 2-6 are
    // effectively no-ops; the only behaviour worth observing is
    // Phase 1 reaping the pre-admitted entry.
    let deps = CycleDeps {
        tracker: Arc::new(EmptyTracker),
        issue_repo: Arc::clone(&issue_repo),
        process_run_repo: Arc::clone(&process_run_repo)
            as Arc<dyn cupola::application::port::process_run_repository::ProcessRunRepository>,
        snapshot_repo,
        worktree: Arc::new(PanickingGitWorktree),
        config: Arc::new(build_test_config()),
        pool: Arc::clone(&pool),
        repo_root: Arc::new(tmp.path().to_path_buf()),
    };
    cycle(&deps).await?;

    // The row must have flipped from Running to a terminal state.
    // Specifically the parse-failure branch in resolve.rs writes
    // `Failed` with an `error_message` substring of `parse failure`.
    let still_running = process_run_repo.list_running()?;
    assert!(
        still_running.is_empty(),
        "Phase 1 Resolve must drain the pre-admitted entry; still Running: {:?}",
        still_running
            .iter()
            .map(|r| (r.id, r.kind, r.state))
            .collect::<Vec<_>>(),
    );

    // Read the resolved row directly via raw SQL to avoid relying on
    // a list_terminal-style port surface that does not exist yet.
    let conn = Connection::open(&db_path)?;
    let (state, error_message): (String, Option<String>) = conn.query_row(
        "SELECT state, error_message FROM process_runs WHERE id = ?1",
        params![admitted_run_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!(
        state, "Failed",
        "parse-failure clean exit must persist as Failed",
    );
    let msg = error_message.unwrap_or_default();
    assert!(
        msg.contains("parse failure"),
        "Failed row must carry a `parse failure` error_message; got {msg:?}",
    );

    assert_eq!(
        pool.lock().await.len(),
        0,
        "Phase 1 must drain the entry from the pool's interior map",
    );

    // Quiet the unused-import warning when ProcessRunState is only
    // referenced from a string match above.
    let _ = ProcessRunState::Failed;
    Ok(())
}
