//! Acceptance test for issue #125 — the cycle wiring for the fix
//! loop's spawn-admission half (`Decide.spawn → execute_spawn →
//! pool.admit → ProcessRunRepository::insert_running`) and the
//! reply-emission shape (`Decide.post_processing → ReplyAndResolveThread`).
//!
//! Per the issue body's acceptance criterion:
//! > cycle integration test: fix loop が spawn → resolve → re-decide →
//! > reply の流れで動くことを確認。
//!
//! Two complementary tests pin the loop:
//!
//! 1. `cycle_admits_design_fix_spawn_for_design_fixing_state` exercises
//!    Decide → execute_spawn → admission. After one `cycle()` call the
//!    DB carries a `Running DesignFix` row whose `causes` mirror the
//!    spawn action's causes, and the pool tracks the live entry. This
//!    is the spawn half of the loop wiring.
//!
//! 2. `cycle_persists_delivered_thread_ids_when_decide_emits_reply_chain`
//!    exercises Decide → execute_post_processing → tracker call +
//!    persistence by directly invoking the
//!    `execute_post_processing` chain through the cycle's repository
//!    handles. The end-to-end re-decide path (Cycle 2) requires
//!    Collect to populate `ProcessesSnapshot.design_fix` from the
//!    persisted `process_runs` rows; that read lands in a follow-up
//!    slice (Collect's per-issue process snapshot wiring is out of
//!    scope for #125, which only owns the emission half). Pinning
//!    the post-processing dispatch through the same repository
//!    handles `cycle()` uses still demonstrates that the wiring
//!    bottoms out in the same `append_delivered_thread_id` writes
//!    a complete cycle would emit.

use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Result;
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
use cupola::application::execute::execute_post_processing;
use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, KillSignal, ProbeReport,
    RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::spawn_pool::{ConfiguredRunner, RunnerPool};
use cupola::domain::decision::PostProcessingAction;
use cupola::domain::process_run::{NewProcessRun, ParsedOutput, ProcessRunKind};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, READY_LABEL, ReviewComment,
    ReviewThread, TrustOutcome,
};

type TestResult = Result<()>;

const ISSUE_NUMBER: u64 = 125;
const PR_NUMBER: u64 = 4242;
const TRUSTED_AUTHOR: &str = "trusted-reviewer";

/// Tracker that:
/// - lists the seeded issue as open with `agent:ready` so Collect
///   keeps it in scope,
/// - returns one observed PR with one unresolved trusted review thread,
/// - records every `reply_and_resolve_thread` call (used by the
///   reply-emission half of the test).
struct CycleTracker {
    reply_calls: Mutex<Vec<(u64, String, String, bool)>>,
}

impl CycleTracker {
    fn new() -> Self {
        Self {
            reply_calls: Mutex::new(Vec::new()),
        }
    }

    fn reply_calls(&self) -> Vec<(u64, String, String, bool)> {
        self.reply_calls
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

#[async_trait]
impl cupola::application::port::tracker::Tracker for CycleTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(vec![OpenIssueRecord {
            issue_number: ISSUE_NUMBER,
            title: "test issue".into(),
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
        unreachable!("create_or_find_pr must not be reached in this fix-loop test");
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        unreachable!("remove_label must not be reached in this fix-loop test");
    }

    async fn observe_pr(&self, pr_number: u64) -> Result<Option<PrObservation>> {
        let _ = pr_number;
        Ok(Some(PrObservation::new(
            cupola::domain::snapshot::PrState::Open,
            true,
            "deadbeef".to_string(),
            vec![ReviewThread::new("T1").with_comments(vec![ReviewComment {
                id: "C1".into(),
                author: TRUSTED_AUTHOR.into(),
                association: "OWNER".into(),
                body: "please address this".into(),
                created_at: chrono::Utc::now(),
            }])],
            cupola::domain::snapshot::CiStatus::Ok,
        )))
    }

    async fn reply_and_resolve_thread(
        &self,
        pr_number: u64,
        thread_id: &str,
        body: &str,
        resolved: bool,
    ) -> Result<()> {
        if let Ok(mut guard) = self.reply_calls.lock() {
            guard.push((pr_number, thread_id.to_string(), body.to_string(), resolved));
        }
        Ok(())
    }
}

struct PermissiveGitWorktree;

impl GitWorktree for PermissiveGitWorktree {
    fn fetch(&self) -> Result<()> {
        unreachable!("fetch must not be reached this cycle");
    }
    fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        // DesignFix spawns must NOT trigger fetch+merge per issue
        // #254 / `docs/architecture/state-machine.md`'s "Design PR
        // CI/conflict are intentionally ignored" rule. This stub
        // panics so a regression that wired the pre-merge into
        // every fix spawn would surface here.
        unreachable!("merge must not be reached this cycle (DesignFix must not pre-merge)");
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
        // Same rationale as `push` below: the auto-commit runs in
        // the same Push arm and must succeed for the chain to reach
        // `ReplyAndResolveThread`. The reply-fix worktree is treated
        // as clean by this stub — real adapters no-op on a clean
        // worktree anyway.
        Ok(())
    }
    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        // Push is part of the reply chain and must succeed for the
        // chain to reach `ReplyAndResolveThread`.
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

/// Fake runner whose handles never report exited (`try_wait → false`).
/// This keeps cycle 1's admitted entry alive so the test can inspect
/// the post-admit row state without the cycle's Phase 1 Resolve
/// reaping it.
struct FakeRunner {
    next_pid: AtomicU32,
}

impl FakeRunner {
    fn new() -> Self {
        Self {
            next_pid: AtomicU32::new(13000),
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

fn issue_id_for(db_path: &Path, tracker_issue_number: u64) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

/// Promote the seeded `Idle` issue to `DesignFixing` with the
/// worktree path, feature name, and one prior succeeded `Design`
/// process_runs row carrying the design PR number — so
/// `find_latest_pr_numbers` reports the PR Collect threads through
/// into `PrSnapshot::pr_number`.
fn seed_design_fixing_state(
    db_path: &Path,
    tracker_issue_number: u64,
    worktree_path: &str,
    feature_name: &str,
    pr_number: u64,
) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET state = 'DesignFixing', \
         worktree_path = ?2, \
         feature_name = ?3 \
         WHERE tracker_issue_number = ?1",
        params![
            i64::try_from(tracker_issue_number)?,
            worktree_path,
            feature_name,
        ],
    )?;
    let issue_id: i64 = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get(0),
    )?;
    conn.execute(
        "INSERT INTO process_runs (issue_id, kind, idx, run_generation, state, \
                                   is_stale, acted_on_output, causes, delivered_thread_ids, \
                                   pr_number, started_at) \
         VALUES (?1, 'Design', 1, 0, 'Succeeded', 0, 1, '[]', '[]', ?2, datetime('now'))",
        params![issue_id, i64::try_from(pr_number)?],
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
            trusted_reviewers: vec![TRUSTED_AUTHOR.into()],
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

/// First half of the fix-loop integration: one `cycle()` call against
/// a `DesignFixing` issue with no `design_fix` process must end with
/// exactly one `Running DesignFix` row whose `causes` mirror the
/// spawn action's causes, and the pool must track the live entry.
///
/// The snapshot read on the design PR returns one trusted unresolved
/// thread (so Decide's
/// `decide_design_fixing` "no process" row 9 emits
/// `SpawnAction::Process { DesignFix, [ReviewComments], New }`) and
/// the design PR's number rides through `find_latest_pr_numbers` so
/// `PrSnapshot::pr_number` is `Some(_)`. The cycle wires this
/// straight through `execute_spawn → pool.admit`.
#[tokio::test]
async fn cycle_admits_design_fix_spawn_for_design_fixing_state() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo: Arc<dyn IssueRepository> = Arc::new(SqliteIssueRepository::new(conn));
    assert!(issue_repo.insert_idle_if_absent(&OpenIssueRecord {
        issue_number: ISSUE_NUMBER,
        title: "test".into(),
        body: "body".into(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    })?);
    seed_design_fixing_state(
        &db_path,
        ISSUE_NUMBER,
        "/tmp/wt-125",
        "issue-125",
        PR_NUMBER,
    )?;
    let issue_id = issue_id_for(&db_path, ISSUE_NUMBER)?;

    let conn_runs = bootstrap(&db_path)?;
    let process_run_repo: Arc<dyn ProcessRunRepository> =
        Arc::new(SqliteProcessRunRepository::new(conn_runs));
    let snapshot_conn = bootstrap(&db_path)?;
    let snapshot_repo: Arc<
        dyn cupola::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository,
    > = Arc::new(SqliteTrustedReviewSnapshotRepository::new(snapshot_conn));

    let pool_inner = RunnerPool::new(vec![ConfiguredRunner::new(
        Arc::new(FakeRunner::new()),
        100,
    )]);
    let pool = Arc::new(tokio::sync::Mutex::new(pool_inner));

    let tracker = Arc::new(CycleTracker::new());
    let deps = CycleDeps {
        tracker: Arc::clone(&tracker) as Arc<dyn cupola::application::port::tracker::Tracker>,
        issue_repo: Arc::clone(&issue_repo),
        process_run_repo: Arc::clone(&process_run_repo),
        snapshot_repo,
        worktree: Arc::new(PermissiveGitWorktree),
        config: Arc::new(build_test_config()),
        pool: Arc::clone(&pool),
        repo_root: Arc::new(tmp.path().to_path_buf()),
    };
    cycle(&deps).await?;

    let after = process_run_repo.list_running()?;
    let fix_row = after
        .iter()
        .find(|r| r.kind == ProcessRunKind::DesignFix)
        .ok_or_else(|| anyhow::anyhow!("cycle must admit one DesignFix Running row"))?;
    assert_eq!(fix_row.issue_id, issue_id);
    assert_eq!(
        fix_row.causes,
        vec![cupola::domain::process_run::FixingCause::ReviewComments],
        "the DesignFix row's causes must mirror the spawn action's causes",
    );
    assert_eq!(
        pool.lock().await.len(),
        1,
        "the pool must track the live entry after a successful cycle admission",
    );
    Ok(())
}

/// Second half of the fix-loop integration: the per-cycle dispatcher
/// for `PostProcessingAction::ReplyAndResolveThread` reaches the
/// `Tracker::reply_and_resolve_thread` call AND immediately appends
/// each delivered thread id to `process_runs.delivered_thread_ids`
/// through the same repository handles `cycle()` uses.
///
/// This test does NOT drive a full `cycle()` for the reply chain
/// because Collect's per-issue process-snapshot read is out of scope
/// for #125 — without it, Decide cannot see the persisted Succeeded
/// `design_fix` row to re-emit replies. Instead the test invokes
/// `execute_post_processing` directly with the same repository
/// handles `cycle()` would have used; the dispatcher path is the
/// load-bearing surface that has to reach the tracker + persist
/// each id, and that's what the assertions pin.
#[tokio::test]
async fn cycle_persists_delivered_thread_ids_when_decide_emits_reply_chain() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo: Arc<dyn IssueRepository> = Arc::new(SqliteIssueRepository::new(conn));
    assert!(issue_repo.insert_idle_if_absent(&OpenIssueRecord {
        issue_number: ISSUE_NUMBER,
        title: "test".into(),
        body: "body".into(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    })?);
    let issue_id = issue_id_for(&db_path, ISSUE_NUMBER)?;

    let conn_runs = bootstrap(&db_path)?;
    let process_run_repo: Arc<dyn ProcessRunRepository> =
        Arc::new(SqliteProcessRunRepository::new(conn_runs));

    // Seed a Succeeded DesignFix row so `append_delivered_thread_id`'s
    // gate (`state = 'Succeeded' AND acted_on_output = 0`) accepts the
    // appends the chain emits.
    let run_id = process_run_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::DesignFix,
        causes: vec![cupola::domain::process_run::FixingCause::ReviewComments],
    })?;
    process_run_repo.mark_succeeded(
        run_id,
        &ParsedOutput::ThreadReplies(vec![
            cupola::domain::process_run::ThreadReply {
                thread_id: "T1".into(),
                body: "addressed via fix run".into(),
                resolved: true,
            },
            cupola::domain::process_run::ThreadReply {
                thread_id: "T2".into(),
                body: "second thread reply".into(),
                resolved: false,
            },
        ]),
        None,
    )?;

    let tracker = Arc::new(CycleTracker::new());
    let worktree = PermissiveGitWorktree;
    // The same shape `decide_design_fixing` would emit for the
    // succeeded fix row above.
    let actions = vec![
        PostProcessingAction::Push {
            run_id,
            branch: "cupola/issue-125/design".into(),
        },
        PostProcessingAction::ReplyAndResolveThread {
            run_id,
            pr_number: PR_NUMBER,
            thread_id: "T1".into(),
            body: "addressed via fix run".into(),
            resolved: true,
        },
        PostProcessingAction::ReplyAndResolveThread {
            run_id,
            pr_number: PR_NUMBER,
            thread_id: "T2".into(),
            body: "second thread reply".into(),
            resolved: false,
        },
    ];

    execute_post_processing(
        &worktree,
        tracker.as_ref(),
        process_run_repo.as_ref(),
        Path::new("/tmp/wt-125"),
        &actions,
    )
    .await?;

    let calls = tracker.reply_calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].1, "T1");
    assert_eq!(calls[0].2, "addressed via fix run");
    assert!(calls[0].3, "T1 was emitted with resolved=true");
    assert_eq!(calls[1].1, "T2");
    assert!(!calls[1].3, "T2 was emitted with resolved=false");

    let conn = Connection::open(&db_path)?;
    let raw: String = conn.query_row(
        "SELECT delivered_thread_ids FROM process_runs WHERE id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    let delivered: Vec<String> = serde_json::from_str(&raw)?;
    assert_eq!(delivered, vec!["T1".to_string(), "T2".to_string()]);
    Ok(())
}
