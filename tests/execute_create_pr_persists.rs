//! Acceptance test for issue #154: `execute_post_processing` must call
//! `mark_pr_created` after a successful `create_or_find_pr`.
//!
//! The wiring slice's whole purpose is to capture the PR number the
//! tracker returns and persist it before Execute moves on, so the next
//! cycle's Collect → Decide can advance past `*Running`. The unit-style
//! `tests/decide_design_post_processing.rs` and
//! `tests/decide_impl_post_processing.rs` already prove the dispatcher
//! calls the recording repo; this file pins the contract end-to-end
//! against the real SQLite adapter so a regression that flipped the
//! write surface (a different column, a wrong run_id) surfaces here
//! against the production storage shape.
//!
//! Crash-recovery semantics (per issue #154's design notes) are also
//! pinned here: if the process crashes between `create_or_find_pr` and
//! `mark_pr_created`, the next cycle re-runs the chain and lands the
//! persist via the same gate. The test simulates that by running
//! `execute_post_processing` twice — once with a tracker that "succeeds
//! but the persist is forgotten" (via a tracker spy that records the
//! call and a process repo wrapper that drops the write) is overkill;
//! the simpler shape is to run the dispatcher once against the real
//! adapter and verify the second run errors at the gate (matching the
//! existing `mark_pr_created_returns_err_and_keeps_row_when_already_acted`
//! contract).

use std::path::Path;
use std::sync::Mutex;

use anyhow::Result;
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
use cupola::domain::process_run::{NewProcessRun, ParsedOutput, ProcessRunKind};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome,
};

type TestResult = Result<()>;

const FEATURE_NAME: &str = "issue-154";
const HEAD_BRANCH: &str = "cupola/issue-154/design";
const BASE_BRANCH: &str = "main";

fn ready_record(issue_number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number,
        title: format!("issue {issue_number}"),
        body: String::new(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

/// Tracker fake whose `create_or_find_pr` always returns a canned PR
/// number and records every call (so the test can also assert how many
/// times the chain re-fired across cycles).
struct CannedTracker {
    create_calls: Mutex<Vec<CreatePrRequest>>,
    canned_pr_number: u64,
}

impl CannedTracker {
    fn new(canned_pr_number: u64) -> Self {
        Self {
            create_calls: Mutex::new(Vec::new()),
            canned_pr_number,
        }
    }

    fn create_call_count(&self) -> usize {
        self.create_calls
            .lock()
            .map(|g| g.len())
            .unwrap_or_default()
    }
}

#[async_trait]
impl Tracker for CannedTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        panic!("CannedTracker::list_open_issues must not be called from this test");
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        panic!(
            "CannedTracker::check_label_actor must not be called \
             (issue #{}, label {:?})",
            ctx.issue_number, ctx.label,
        );
    }

    async fn create_or_find_pr(&self, req: CreatePrRequest) -> Result<u64> {
        if let Ok(mut guard) = self.create_calls.lock() {
            guard.push(req);
        }
        Ok(self.canned_pr_number)
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        panic!("CannedTracker::remove_label must not be called from this test");
    }
}

/// `GitWorktree` stub whose every method panics. The CreatePr-only
/// chain under test never reaches the worktree dispatcher arm — a
/// regression that routed CreatePr through `push` would surface here as
/// a panic.
struct PanickingWorktree;

impl cupola::application::port::git_worktree::GitWorktree for PanickingWorktree {
    fn fetch(&self) -> Result<()> {
        panic!("PanickingWorktree::fetch must not be reached");
    }

    fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("PanickingWorktree::merge must not be reached");
    }

    fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
        panic!("PanickingWorktree::create_worktree must not be reached");
    }

    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("PanickingWorktree::create_branch must not be reached");
    }

    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("PanickingWorktree::checkout_branch must not be reached");
    }

    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
        panic!("PanickingWorktree::commit_all_if_dirty must not be reached");
    }

    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("PanickingWorktree::push must not be reached");
    }

    fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
        panic!("PanickingWorktree::cleanup_worktree must not be reached");
    }

    fn delete_local_branch(&self, _branch: &str) -> Result<()> {
        panic!("PanickingWorktree::delete_local_branch must not be reached");
    }

    fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
        panic!("PanickingWorktree::delete_remote_branch must not be reached");
    }
}

fn issue_id_for(db_path: &std::path::Path, tracker_issue_number: u64) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

struct PersistedShape {
    state: String,
    pr_number: Option<i64>,
    acted_on_output: i64,
}

fn read_pr_row(db_path: &std::path::Path, run_id: i64) -> Result<PersistedShape> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, pr_number, acted_on_output FROM process_runs WHERE id = ?1",
        params![run_id],
        |row| {
            Ok(PersistedShape {
                state: row.get(0)?,
                pr_number: row.get(1)?,
                acted_on_output: row.get(2)?,
            })
        },
    )?;
    Ok(row)
}

/// Seed a `(issue, run)` pair in the row shape Decide will hand to
/// Execute: a `Design` run that Resolve flipped to `Succeeded` with a
/// `PrDraft` payload, `acted_on_output = 0`, and `pr_number = NULL`.
fn seed_pre_persist(db_path: &std::path::Path, tracker_issue_number: u64) -> Result<i64> {
    {
        let conn = bootstrap(db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(tracker_issue_number))?,
            "test setup precondition: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(db_path, tracker_issue_number)?;

    let conn = bootstrap(db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);
    let run_id = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::Design,
        causes: vec![],
    })?;
    process_repo.mark_succeeded(
        run_id,
        &ParsedOutput::PrDraft {
            pr_title: "Design: #154".into(),
            pr_body: "closes #154\n\nbody".into(),
        },
        None,
    )?;
    Ok(run_id)
}

/// Primary acceptance: a successful `create_or_find_pr` in the chain
/// must flip the row to `(pr_number = N, acted_on_output = 1)` through
/// the same SQLite write path Resolve / Decide already share. This is
/// the bug-blocker from issue #154 — without this wiring, the row stays
/// `(pr_number = NULL, acted_on_output = 0)` and Decide re-emits
/// `CreatePr` every cycle without ever advancing the state machine.
#[tokio::test]
async fn execute_create_pr_persists_pr_number_and_acted_on_output() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");
    let run_id = seed_pre_persist(&db_path, 1540)?;

    let tracker = CannedTracker::new(4242);
    let process_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    let actions = vec![PostProcessingAction::CreatePr {
        run_id,
        head: HEAD_BRANCH.into(),
        base: BASE_BRANCH.into(),
        title: "Design: #154".into(),
        body: "closes #154\n\nbody".into(),
        strip_close_keywords: true,
    }];

    // `worktree_path` is irrelevant for a CreatePr-only chain; passing
    // a placeholder is fine because the worktree dispatcher arm is
    // never reached. The panicking worktree stub above is the
    // regression guard.
    let worktree_path = tmp.path().join(".cupola/worktrees").join(FEATURE_NAME);
    execute_post_processing(
        &PanickingWorktree,
        &tracker,
        &process_repo,
        &worktree_path,
        &actions,
    )
    .await?;

    assert_eq!(
        tracker.create_call_count(),
        1,
        "tracker.create_or_find_pr must be called exactly once for the CreatePr action",
    );

    let row = read_pr_row(&db_path, run_id)?;
    assert_eq!(
        row.state, "Succeeded",
        "state must remain Succeeded — mark_pr_created is a deferred persist, not a re-resolve",
    );
    assert_eq!(
        row.pr_number,
        Some(4242),
        "pr_number must persist the value tracker.create_or_find_pr returned",
    );
    assert_eq!(
        row.acted_on_output, 1,
        "acted_on_output must flip to true once Execute lands the PR-producing chain — \
         without this, Decide would re-emit CreatePr every cycle and the daemon's \
         happy path would stall at DesignRunning",
    );

    Ok(())
}

/// Crash-recovery guard. The persistence shape after one successful
/// run must be the same whether the deferred persist landed cleanly or
/// through a retry: the gate
/// `state = 'Succeeded' AND acted_on_output = 0` rejects the second
/// `mark_pr_created` attempt as `Err`, surfacing the contract
/// violation rather than silently overwriting. A future relax to
/// idempotent semantics would change the expected shape here — this
/// test is the regression pin for the current fail-fast contract.
///
/// The simulated "crash between `create_or_find_pr` and
/// `mark_pr_created`" path is just the seed shape itself: a row in
/// `(state=Succeeded, pr_number=NULL, acted_on_output=0)` is exactly
/// what the post-restart cycle sees. The first call lands cleanly; the
/// second call — fired against the now-`(acted_on_output=1)` row — must
/// surface as `Err` so the contract violation is visible.
#[tokio::test]
async fn execute_create_pr_is_recoverable_after_crash_between_tracker_and_persist() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");
    let run_id = seed_pre_persist(&db_path, 1541)?;

    let tracker = CannedTracker::new(7777);
    let process_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    let actions = vec![PostProcessingAction::CreatePr {
        run_id,
        head: HEAD_BRANCH.into(),
        base: BASE_BRANCH.into(),
        title: "Design: #154".into(),
        body: "closes #154\n\nbody".into(),
        strip_close_keywords: true,
    }];
    let worktree_path = tmp.path().join(".cupola/worktrees").join(FEATURE_NAME);

    // First run — the post-crash cycle. The tracker is idempotent and
    // returns the same PR number `create_or_find_pr` would have
    // returned pre-crash. The persist lands.
    execute_post_processing(
        &PanickingWorktree,
        &tracker,
        &process_repo,
        &worktree_path,
        &actions,
    )
    .await?;

    let after_first = read_pr_row(&db_path, run_id)?;
    assert_eq!(after_first.pr_number, Some(7777));
    assert_eq!(after_first.acted_on_output, 1);

    // Second run on the same row. Decide's gate would have stopped
    // re-emitting `CreatePr` after Persist saw `acted_on_output = 1`,
    // so reaching this state in production means something is wrong.
    // The repo-side gate must surface that as `Err` rather than
    // silently overwriting the previously-persisted pr_number.
    let second_result = execute_post_processing(
        &PanickingWorktree,
        &tracker,
        &process_repo,
        &worktree_path,
        &actions,
    )
    .await;
    let Err(err) = second_result else {
        panic!(
            "second execute_post_processing on an already-acted row must surface as Err \
             per the mark_pr_created gate contract",
        );
    };
    let chain = format!("{err:#}");
    assert!(
        chain.contains("mark_pr_created"),
        "the error must reference mark_pr_created so an operator can diagnose the \
         gate violation; got: {chain}",
    );

    // Even though the second persist errored, the first call's values
    // must survive — the gate rejected the second UPDATE before it
    // could overwrite anything.
    let after_second = read_pr_row(&db_path, run_id)?;
    assert_eq!(
        after_second.pr_number,
        Some(7777),
        "the first call's pr_number must persist; the second call must not overwrite",
    );
    assert_eq!(after_second.acted_on_output, 1);

    Ok(())
}
