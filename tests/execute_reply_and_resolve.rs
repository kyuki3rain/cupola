//! Acceptance test for issue #125: `execute_post_processing` must
//! dispatch `ReplyAndResolveThread` to `Tracker::reply_and_resolve_thread`
//! AND persist the delivered `thread_id` immediately via
//! `ProcessRunRepository::append_delivered_thread_id` *before* moving
//! to the next thread.
//!
//! Per the issue body's primary acceptance criterion:
//! > `ReplyAndResolveThread` が `tracker.reply_and_resolve_thread` を
//! > 呼び、`delivered_thread_ids` が即座に persist されることを確認。
//!
//! Per `docs/architecture/decision.md`'s "Execute responsibilities":
//! > each successful reply immediately persists its `thread_id` before
//! > moving to the next thread
//!
//! The eager-persistence requirement is the security boundary that
//! prevents a crash mid-batch from re-delivering acknowledged replies
//! on the next cycle. Pinning ordering with a recording tracker that
//! observes the per-call sequence is what the test below does.

use std::path::Path;
use std::sync::Mutex;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::execute::execute_post_processing;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::port::tracker::Tracker;
use cupola::domain::decision::PostProcessingAction;
use cupola::domain::process_run::{NewProcessRun, ProcessRunKind};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome,
};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const ISSUE_NUMBER: u64 = 125;
const PR_NUMBER: u64 = 4242;

/// `Tracker` recorder for the `ReplyAndResolveThread` arm. Captures
/// every `(pr_number, thread_id, body, resolved)` call in order so the
/// test can pin both the per-call shape and the per-thread cadence.
struct RecordingTracker {
    calls: Mutex<Vec<(u64, String, String, bool)>>,
    fail_on_thread: Option<String>,
}

impl RecordingTracker {
    fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            fail_on_thread: None,
        }
    }

    fn fail_on(thread_id: &str) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            fail_on_thread: Some(thread_id.to_string()),
        }
    }

    fn calls_snapshot(&self) -> Vec<(u64, String, String, bool)> {
        self.calls.lock().map(|g| g.clone()).unwrap_or_default()
    }
}

#[async_trait]
impl Tracker for RecordingTracker {
    async fn list_open_issues(&self) -> anyhow::Result<Vec<OpenIssueRecord>> {
        panic!("RecordingTracker::list_open_issues must not be called");
    }

    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> anyhow::Result<TrustOutcome> {
        panic!("RecordingTracker::check_label_actor must not be called");
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> anyhow::Result<u64> {
        panic!("RecordingTracker::create_or_find_pr must not be called from a reply-only chain");
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> anyhow::Result<()> {
        panic!("RecordingTracker::remove_label must not be called");
    }

    async fn reply_and_resolve_thread(
        &self,
        pr_number: u64,
        thread_id: &str,
        body: &str,
        resolved: bool,
    ) -> anyhow::Result<()> {
        if let Ok(mut guard) = self.calls.lock() {
            guard.push((pr_number, thread_id.to_string(), body.to_string(), resolved));
        }
        if let Some(failing) = &self.fail_on_thread
            && failing == thread_id
        {
            return Err(anyhow!("simulated tracker outage on thread {thread_id}"));
        }
        Ok(())
    }
}

/// Stub `GitWorktree` whose every method panics. The reply-only chains
/// below should never reach a worktree call.
struct PanickingWorktree;

impl cupola::application::port::git_worktree::GitWorktree for PanickingWorktree {
    fn fetch(&self) -> anyhow::Result<()> {
        panic!("PanickingWorktree::fetch must not be called");
    }
    fn merge(&self, _path: &Path, _branch: &str) -> anyhow::Result<()> {
        panic!("PanickingWorktree::merge must not be called");
    }
    fn create_worktree(
        &self,
        _path: &Path,
        _branch: &str,
        _start_point: &str,
    ) -> anyhow::Result<()> {
        panic!("PanickingWorktree::create_worktree must not be called");
    }
    fn create_branch(&self, _path: &Path, _branch: &str) -> anyhow::Result<()> {
        panic!("PanickingWorktree::create_branch must not be called");
    }
    fn checkout_branch(&self, _path: &Path, _branch: &str) -> anyhow::Result<()> {
        panic!("PanickingWorktree::checkout_branch must not be called");
    }
    fn commit_all_if_dirty(&self, _path: &Path, _message: &str) -> anyhow::Result<()> {
        panic!("PanickingWorktree::commit_all_if_dirty must not be called");
    }
    fn push(&self, _path: &Path, _branch: &str) -> anyhow::Result<()> {
        panic!("PanickingWorktree::push must not be called from a reply-only chain");
    }
    fn cleanup_worktree(&self, _path: &Path) -> anyhow::Result<()> {
        panic!("PanickingWorktree::cleanup_worktree must not be called");
    }
    fn delete_local_branch(&self, _branch: &str) -> anyhow::Result<()> {
        panic!("PanickingWorktree::delete_local_branch must not be called");
    }
    fn delete_remote_branch(&self, _branch: &str) -> anyhow::Result<()> {
        panic!("PanickingWorktree::delete_remote_branch must not be called");
    }
}

fn ready_record() -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: ISSUE_NUMBER,
        title: format!("issue {ISSUE_NUMBER}"),
        body: String::new(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

fn issue_id_for(
    db_path: &Path,
    tracker_issue_number: u64,
) -> Result<i64, Box<dyn std::error::Error>> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

/// Mark a `Running` row as `Succeeded` so
/// `append_delivered_thread_id`'s `state = 'Succeeded' AND
/// acted_on_output = 0` gate accepts it. The reply chain runs against
/// the row of a successful fix run per `decide_*_fixing`.
fn mark_succeeded(
    repo: &dyn ProcessRunRepository,
    run_id: i64,
) -> Result<(), Box<dyn std::error::Error>> {
    repo.mark_succeeded(
        run_id,
        &cupola::domain::process_run::ParsedOutput::ThreadReplies(vec![]),
        None,
    )?;
    Ok(())
}

fn delivered_thread_ids_for(
    db_path: &Path,
    run_id: i64,
) -> Result<Vec<String>, Box<dyn std::error::Error>> {
    let conn = Connection::open(db_path)?;
    let raw: String = conn.query_row(
        "SELECT delivered_thread_ids FROM process_runs WHERE id = ?1",
        params![run_id],
        |row| row.get(0),
    )?;
    let ids: Vec<String> = serde_json::from_str(&raw)?;
    Ok(ids)
}

/// Primary acceptance: a chain of two `ReplyAndResolveThread` actions
/// must reach the tracker for both threads AND persist each
/// `thread_id` immediately after its tracker call returns. The DB
/// after the call holds both ids in insertion order.
#[tokio::test]
async fn execute_post_processing_persists_each_delivered_thread_id() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record())?);
    }
    let issue_id = issue_id_for(&db_path, ISSUE_NUMBER)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);
    let run_id = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::DesignFix,
        causes: vec![],
    })?;
    mark_succeeded(&process_repo, run_id)?;

    let worktree = PanickingWorktree;
    let tracker = RecordingTracker::new();
    let actions = vec![
        PostProcessingAction::ReplyAndResolveThread {
            run_id,
            pr_number: PR_NUMBER,
            thread_id: "T1".into(),
            body: "first reply".into(),
            resolved: true,
        },
        PostProcessingAction::ReplyAndResolveThread {
            run_id,
            pr_number: PR_NUMBER,
            thread_id: "T2".into(),
            body: "second reply".into(),
            resolved: false,
        },
    ];

    execute_post_processing(
        &worktree,
        &tracker,
        &process_repo,
        Path::new("/tmp/wt-125"),
        &actions,
    )
    .await?;

    // Tracker side: both calls observed in order with the right shape.
    let calls = tracker.calls_snapshot();
    assert_eq!(
        calls,
        vec![
            (PR_NUMBER, "T1".to_string(), "first reply".to_string(), true),
            (
                PR_NUMBER,
                "T2".to_string(),
                "second reply".to_string(),
                false
            ),
        ],
    );

    // DB side: both thread ids in the persisted set.
    let delivered = delivered_thread_ids_for(&db_path, run_id)?;
    assert_eq!(delivered, vec!["T1".to_string(), "T2".to_string()]);
    Ok(())
}

/// Eager persistence is the load-bearing contract: when the tracker
/// fails on the second thread, the first thread must still be
/// persisted (the prefix the chain successfully delivered) and the
/// chain must short-circuit so no further threads attempt. Pinning
/// this catches a regression that batched the persistence write to
/// the end of the chain.
#[tokio::test]
async fn execute_post_processing_persists_prefix_on_mid_batch_tracker_failure() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record())?);
    }
    let issue_id = issue_id_for(&db_path, ISSUE_NUMBER)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);
    let run_id = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::ImplFix,
        causes: vec![],
    })?;
    mark_succeeded(&process_repo, run_id)?;

    let worktree = PanickingWorktree;
    let tracker = RecordingTracker::fail_on("T2");
    let actions = vec![
        PostProcessingAction::ReplyAndResolveThread {
            run_id,
            pr_number: PR_NUMBER,
            thread_id: "T1".into(),
            body: "first".into(),
            resolved: false,
        },
        PostProcessingAction::ReplyAndResolveThread {
            run_id,
            pr_number: PR_NUMBER,
            thread_id: "T2".into(),
            body: "second".into(),
            resolved: false,
        },
        PostProcessingAction::ReplyAndResolveThread {
            run_id,
            pr_number: PR_NUMBER,
            thread_id: "T3".into(),
            body: "third — must not fire".into(),
            resolved: false,
        },
    ];

    let result = execute_post_processing(
        &worktree,
        &tracker,
        &process_repo,
        Path::new("/tmp/wt-125"),
        &actions,
    )
    .await;
    assert!(
        result.is_err(),
        "fail-fast contract: a failed reply must propagate Err",
    );

    let calls = tracker.calls_snapshot();
    assert_eq!(
        calls.len(),
        2,
        "T3 must not be attempted after T2 fails: chain is fail-fast",
    );

    let delivered = delivered_thread_ids_for(&db_path, run_id)?;
    assert_eq!(
        delivered,
        vec!["T1".to_string()],
        "only T1 (the successful prefix) must be persisted; T2 failed before persistence \
         and T3 was skipped",
    );
    Ok(())
}
