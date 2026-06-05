//! Cycle integration test for issue #160 (A-AR.2) — when Decide emits
//! an `ImplFix` spawn whose `causes` carry [`FixingCause::CiFailure`],
//! the cycle dispatcher must:
//!
//! 1. invoke [`Tracker::fetch_ci_failure_details`] on the impl PR,
//! 2. materialise the returned entries into `ci_errors.txt` via
//!    [`materialize_ci_errors_txt`], and
//! 3. include the resulting bytes in the `InputBundle` the spawn
//!    pool hands to the agent runner.
//!
//! The test asserts on the `InputBundle` captured by a fake runner
//! rather than on disk. The runner adapter is the layer that writes
//! the bundle to `{worktree}/.cupola/inputs/`; the cycle dispatcher's
//! contract is to *produce* the bundle, and that's what this file
//! pins. Disk materialisation is covered separately by the Claude
//! Code adapter's tests.
//!
//! The mirror "no CI failure cause" case is asserted as well: when
//! the spawn carries only `FixingCause::ReviewComments` (the default
//! seeded by `decide_impl_review_waiting` row 4), the bundle MUST NOT
//! contain `ci_errors.txt` and the tracker's
//! `fetch_ci_failure_details` MUST NOT be called. A regression that
//! always fetched would surface as a non-zero call counter here.

use std::path::Path;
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
use cupola::domain::process_run::ProcessRunKind;
use cupola::domain::snapshot::CiStatus;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, READY_LABEL, ReviewComment,
    ReviewThread, TrustOutcome,
};

type TestResult = Result<()>;

const ISSUE_NUMBER: u64 = 160;
const PR_NUMBER: u64 = 4242;

/// Tracker fake that drives `ImplementationReviewWaiting` row 5
/// (CI failure, budget remaining):
/// - `observe_pr` returns an open impl PR with `ci_status=Failure`
///   and no review comments,
/// - `fetch_ci_failure_details` returns a single canned
///   [`CiErrorEntry`] and counts invocations (so the no-CI test
///   below can assert this method is *not* called when only
///   `ReviewComments` fires).
struct CycleTracker {
    fetch_ci_calls: AtomicUsize,
    canned_entries: Vec<CiErrorEntry>,
    /// When `false`, `observe_pr` carries no `Failure` signal so
    /// Decide does not emit `CiFailure`. The second test below flips
    /// this so the same fixture exercises the negative path.
    emit_ci_failure: bool,
    /// When `true`, `observe_pr` returns one unresolved trusted
    /// review thread so Decide emits `ReviewComments` (row 4). The
    /// second test below uses this to drive an ImplFix spawn whose
    /// `causes` are `[ReviewComments]` only.
    emit_review_thread: bool,
}

impl CycleTracker {
    fn new(emit_ci_failure: bool, emit_review_thread: bool, canned: Vec<CiErrorEntry>) -> Self {
        Self {
            fetch_ci_calls: AtomicUsize::new(0),
            canned_entries: canned,
            emit_ci_failure,
            emit_review_thread,
        }
    }
}

#[async_trait]
impl cupola::application::port::tracker::Tracker for CycleTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(vec![OpenIssueRecord {
            issue_number: ISSUE_NUMBER,
            title: "ci_errors.txt fixture".into(),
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

    async fn observe_pr(&self, pr_number: u64) -> Result<Option<PrObservation>> {
        let _ = pr_number;
        let threads = if self.emit_review_thread {
            vec![ReviewThread::new("T1").with_comments(vec![ReviewComment {
                id: "C1".into(),
                author: "trusted-reviewer".into(),
                association: "OWNER".into(),
                body: "please address".into(),
                created_at: Utc::now(),
            }])]
        } else {
            Vec::new()
        };
        let ci_status = if self.emit_ci_failure {
            CiStatus::Failure
        } else {
            CiStatus::Ok
        };
        Ok(Some(PrObservation::new(
            cupola::domain::snapshot::PrState::Open,
            true,
            "deadbeef".to_string(),
            threads,
            ci_status,
        )))
    }

    async fn fetch_ci_failure_details(&self, _pr_number: u64) -> Result<Vec<CiErrorEntry>> {
        self.fetch_ci_calls.fetch_add(1, Ordering::SeqCst);
        Ok(self.canned_entries.clone())
    }
}

struct PermissiveGitWorktree;

impl GitWorktree for PermissiveGitWorktree {
    fn fetch(&self) -> Result<()> {
        // Issue #254 wires `fetch + merge` into the ImplFix spawn path.
        // This test exercises that very path (ImplFix spawn with a
        // CI-failure cause), so the cycle now calls `fetch` before
        // admitting the spawn. The fake is permissive — the assertion
        // surface this test pins is the `InputBundle` contents, not the
        // pre-spawn git plumbing (covered by tests/git_worktree_merge.rs
        // and tests/cycle_impl_fix_calls_fetch_and_merge.rs).
        Ok(())
    }
    fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        // Issue #254: ImplFix spawns now pre-merge `origin/main`. See
        // the `fetch` arm above for the rationale on swallowing this
        // here.
        Ok(())
    }
    fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
        unreachable!();
    }
    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!();
    }
    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!();
    }
    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
        Ok(())
    }
    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        Ok(())
    }
    fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
        unreachable!();
    }
    fn delete_local_branch(&self, _branch: &str) -> Result<()> {
        unreachable!();
    }
    fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
        unreachable!();
    }
}

/// Fake runner that captures the [`InputBundle`] passed to `spawn`.
/// The captured bundle is what every assertion in this file checks.
struct CapturingRunner {
    captured: Arc<Mutex<Option<InputBundle>>>,
    next_pid: AtomicU32,
}

impl CapturingRunner {
    fn new(captured: Arc<Mutex<Option<InputBundle>>>) -> Self {
        Self {
            captured,
            next_pid: AtomicU32::new(14000),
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

fn issue_id_for(db_path: &Path, tracker_issue_number: u64) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

/// Promote the seeded `Idle` issue to `ImplementationReviewWaiting`
/// with the worktree path, feature name, and one prior succeeded
/// `Impl` process_runs row carrying the impl PR number — so
/// `find_latest_pr_numbers` reports the PR Collect threads through
/// into `PrSnapshot::pr_number`.
fn seed_impl_review_waiting_state(
    db_path: &Path,
    tracker_issue_number: u64,
    worktree_path: &str,
    feature_name: &str,
    pr_number: u64,
) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET state = 'ImplementationReviewWaiting', \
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
         VALUES (?1, 'Impl', 1, 0, 'Succeeded', 0, 1, '[]', '[]', ?2, datetime('now'))",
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

fn canned_entry() -> CiErrorEntry {
    CiErrorEntry {
        check_run_name: "ci/lint".to_string(),
        conclusion: "failure".to_string(),
        output_summary: Some("clippy reported 2 errors".to_string()),
        output_text: Some("error: unused variable `x`".to_string()),
    }
}

/// Primary verification per the issue body's third acceptance
/// criterion: an `ImplementationReviewWaiting` issue whose impl PR
/// reports `ci_status=Failure` and no review comments drives
/// `decide_impl_review_waiting` row 5 → `SpawnAction::Process {
/// ImplFix, [CiFailure], New }`, and the cycle wiring fetches CI
/// details and includes `ci_errors.txt` in the `InputBundle` the
/// pool hands to the runner.
#[tokio::test]
async fn cycle_impl_fix_with_ci_failure_writes_ci_errors_txt_into_input_bundle() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo: Arc<dyn IssueRepository> = Arc::new(SqliteIssueRepository::new(conn));
    assert!(issue_repo.insert_idle_if_absent(&OpenIssueRecord {
        issue_number: ISSUE_NUMBER,
        title: "fixture".into(),
        body: "body".into(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    })?);
    seed_impl_review_waiting_state(
        &db_path,
        ISSUE_NUMBER,
        "/tmp/wt-160",
        "issue-160",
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

    let captured = Arc::new(Mutex::new(None));
    let pool_inner = RunnerPool::new(vec![ConfiguredRunner::new(
        Arc::new(CapturingRunner::new(Arc::clone(&captured))),
        100,
    )]);
    let pool = Arc::new(tokio::sync::Mutex::new(pool_inner));

    let tracker = Arc::new(CycleTracker::new(true, false, vec![canned_entry()]));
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

    // The Decide pre-condition: the cycle must have admitted an
    // ImplFix row whose `causes` carry `CiFailure`. If this fails
    // the bundle assertions below would be testing nothing useful.
    let running = process_run_repo.list_running()?;
    let fix_row = running
        .iter()
        .find(|r| r.kind == ProcessRunKind::ImplFix)
        .ok_or_else(|| anyhow::anyhow!("cycle must admit one ImplFix Running row"))?;
    assert_eq!(fix_row.issue_id, issue_id);
    assert!(
        fix_row
            .causes
            .iter()
            .any(|c| matches!(c, cupola::domain::process_run::FixingCause::CiFailure)),
        "the ImplFix row's causes must carry CiFailure when CI is failing",
    );

    // The load-bearing assertion: the InputBundle the cycle handed
    // to the runner must contain `ci_errors.txt` whose bytes match
    // what `materialize_ci_errors_txt` produces for the canned
    // tracker entries. A regression that wired the cycle to the
    // tracker but forgot the writer step would still admit the
    // ImplFix row, but the bundle would be missing the file.
    let bundle = captured
        .lock()
        .map_err(|_| anyhow::anyhow!("captured bundle mutex poisoned"))?
        .clone()
        .ok_or_else(|| anyhow::anyhow!("CapturingRunner must have observed one spawn"))?;
    let ci_bytes = bundle
        .files
        .get(Path::new("ci_errors.txt"))
        .ok_or_else(|| {
            anyhow::anyhow!(
                "InputBundle must carry `ci_errors.txt` when the ImplFix spawn's causes \
                 include CiFailure; files present were: {:?}",
                bundle.files.keys().collect::<Vec<_>>(),
            )
        })?;
    let expected =
        cupola::application::ci_errors_input::materialize_ci_errors_txt(&[canned_entry()]);
    assert_eq!(
        ci_bytes, &expected,
        "ci_errors.txt bytes must equal what materialize_ci_errors_txt produces for the \
         canned tracker entries",
    );

    // Negative-side guard: fetch_ci_failure_details must have been
    // invoked exactly once. The bundle assertion above already
    // proves it was reached at least once, but pinning the count at
    // 1 keeps a future refactor that calls the method twice (e.g.
    // once for the gate, once for the fetch) from inflating the
    // per-cycle tracker observation budget unnoticed.
    assert_eq!(
        tracker.fetch_ci_calls.load(Ordering::SeqCst),
        1,
        "fetch_ci_failure_details must fire exactly once per CiFailure-bearing spawn",
    );

    Ok(())
}

/// Mirror case: a `ReviewComments`-only ImplFix spawn (Decide row 4)
/// must NOT call `fetch_ci_failure_details` and must NOT include
/// `ci_errors.txt` in the bundle. A regression that always fetched
/// would burn the per-cycle observation budget and surface here as
/// `fetch_ci_calls > 0`.
#[tokio::test]
async fn cycle_impl_fix_review_comments_only_omits_ci_errors_txt() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo: Arc<dyn IssueRepository> = Arc::new(SqliteIssueRepository::new(conn));
    assert!(issue_repo.insert_idle_if_absent(&OpenIssueRecord {
        issue_number: ISSUE_NUMBER,
        title: "fixture".into(),
        body: "body".into(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    })?);
    seed_impl_review_waiting_state(
        &db_path,
        ISSUE_NUMBER,
        "/tmp/wt-160-neg",
        "issue-160-neg",
        PR_NUMBER,
    )?;

    let conn_runs = bootstrap(&db_path)?;
    let process_run_repo: Arc<dyn ProcessRunRepository> =
        Arc::new(SqliteProcessRunRepository::new(conn_runs));
    let snapshot_conn = bootstrap(&db_path)?;
    let snapshot_repo: Arc<
        dyn cupola::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository,
    > = Arc::new(SqliteTrustedReviewSnapshotRepository::new(snapshot_conn));

    let captured = Arc::new(Mutex::new(None));
    let pool_inner = RunnerPool::new(vec![ConfiguredRunner::new(
        Arc::new(CapturingRunner::new(Arc::clone(&captured))),
        100,
    )]);
    let pool = Arc::new(tokio::sync::Mutex::new(pool_inner));

    // ReviewComments-only: emit the trusted review thread but no CI
    // failure. Per `decide_impl_review_waiting` row 4 review outranks
    // CI/conflict so the spawn carries only `ReviewComments`.
    let tracker = Arc::new(CycleTracker::new(false, true, vec![canned_entry()]));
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

    let running = process_run_repo.list_running()?;
    let fix_row = running
        .iter()
        .find(|r| r.kind == ProcessRunKind::ImplFix)
        .ok_or_else(|| anyhow::anyhow!("cycle must admit one ImplFix Running row"))?;
    assert!(
        fix_row
            .causes
            .iter()
            .all(|c| !matches!(c, cupola::domain::process_run::FixingCause::CiFailure)),
        "the ReviewComments-only ImplFix row must not carry CiFailure",
    );

    let bundle = captured
        .lock()
        .map_err(|_| anyhow::anyhow!("captured bundle mutex poisoned"))?
        .clone()
        .ok_or_else(|| anyhow::anyhow!("CapturingRunner must have observed one spawn"))?;
    assert!(
        !bundle.files.contains_key(Path::new("ci_errors.txt")),
        "InputBundle must NOT carry `ci_errors.txt` when causes lack CiFailure; \
         files present were: {:?}",
        bundle.files.keys().collect::<Vec<_>>(),
    );
    assert_eq!(
        tracker.fetch_ci_calls.load(Ordering::SeqCst),
        0,
        "fetch_ci_failure_details must NOT be invoked when the spawn lacks CiFailure",
    );

    Ok(())
}
