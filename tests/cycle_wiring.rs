//! Integration test for issue #114 plus issue #118's dispatcher wiring.
//!
//! Drives `cycle()` once with a fake tracker, the real
//! `SqliteIssueRepository` against a temp DB, and panicking stub
//! adapters for the ports the cycle is not yet supposed to call.
//!
//! The first test exercises the full Discover → Decide → Persist →
//! Execute chain for one `Idle` issue, mirroring issue #114's
//! acceptance criteria:
//!
//! 1. **Discover** — the new ready-labelled open issue is INSERTed as
//!    `Idle` (verified via SQLite count).
//! 2. **Decide** — the persisted `Idle` row routes through the
//!    `decide()` dispatcher to `decide_idle` and emits
//!    `Decision::stay(Idle) + RejectUntrustedReadyIssue` for the
//!    untrusted-actor row of `state-machine.md`. Reaching this
//!    specific row from the cycle proves the issue #118 dispatcher is
//!    wired into Phase 4 (only `decide_idle` produces this output for
//!    this snapshot shape).
//! 3. **Persist** — `apply_persist_writes` is called with the issue's
//!    `next_state = Idle` (verified via call count on the repository
//!    fake's spy).
//! 4. **Execute** — `execute_decision` walks the `tracker_actions` list
//!    and reaches `Tracker::remove_label` (verified via the fake
//!    tracker's call count).
//!
//! The second test pins the dispatcher-from-cycle contract for a
//! non-`Idle` state: a pre-seeded `Paused` row must stay `Paused` after
//! one cycle. A regression that misrouted Paused (e.g. into
//! `decide_idle` with this snapshot shape) would persist a different
//! `next_state` and fail the assertion.

use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use rusqlite::Connection;
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, SqliteTrustedReviewSnapshotRepository,
    bootstrap,
};
use cupola::application::config::{AgentConfig, Config, LogConfig, RunnerConfig, TrackerConfig};
use cupola::application::cycle::{CycleDeps, cycle};
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::port::issue_repository::{IssueListingRow, IssueRepository};
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::port::tracker::Tracker;
use cupola::application::port::trusted_review_snapshot_repository::TrustedReviewSnapshotRepository;
use cupola::application::spawn_pool::RunnerPool;
use cupola::domain::decision::MetadataUpdates;
use cupola::domain::issue::Issue;
use cupola::domain::process_run::{NewProcessRun, ParsedOutput, ProcessRun};
use cupola::domain::review_snapshot::{NewTrustedReviewSnapshot, PrKind, TrustedReviewSnapshot};
use cupola::domain::snapshot::{CiStatus, PrState};
use cupola::domain::state::State;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, READY_LABEL, ReviewComment,
    ReviewThread, TrustOutcome,
};

type TestResult = Result<()>;

/// Counting `IssueRepository` wrapper that delegates to a real
/// [`SqliteIssueRepository`] but spies on the read/write surface the
/// tests assert against:
///
/// - `apply_persist_writes_calls` proves Persist fired with the right
///   transition (and metadata) for each issue per cycle.
/// - `list_issues_for_decide_calls` and `read_issue_for_decide_calls`
///   pin the cycle's per-issues-table SQL budget at exactly one bulk
///   read per cycle (issue #118 / PR #138). A regression that
///   re-introduces a per-issue point lookup or a parallel narrow read
///   is observable here, not via a downstream perf bug.
struct CountingIssueRepository {
    inner: SqliteIssueRepository,
    apply_persist_writes_calls: Mutex<Vec<(u64, State, MetadataUpdates)>>,
    list_issues_for_decide_calls: AtomicUsize,
    read_issue_for_decide_calls: AtomicUsize,
}

impl CountingIssueRepository {
    fn new(inner: SqliteIssueRepository) -> Self {
        Self {
            inner,
            apply_persist_writes_calls: Mutex::new(Vec::new()),
            list_issues_for_decide_calls: AtomicUsize::new(0),
            read_issue_for_decide_calls: AtomicUsize::new(0),
        }
    }

    fn apply_persist_writes_calls(&self) -> Result<Vec<(u64, State, MetadataUpdates)>> {
        let guard = self
            .apply_persist_writes_calls
            .lock()
            .map_err(|_| anyhow!("apply_persist_writes_calls mutex poisoned"))?;
        Ok(guard.clone())
    }

    fn list_issues_for_decide_count(&self) -> usize {
        self.list_issues_for_decide_calls.load(Ordering::SeqCst)
    }

    fn read_issue_for_decide_count(&self) -> usize {
        self.read_issue_for_decide_calls.load(Ordering::SeqCst)
    }
}

impl IssueRepository for CountingIssueRepository {
    fn insert_idle_if_absent(&self, record: &OpenIssueRecord) -> Result<bool> {
        self.inner.insert_idle_if_absent(record)
    }

    fn list_active_issues(&self) -> Result<Vec<IssueListingRow>> {
        self.inner.list_active_issues()
    }

    fn list_all_issue_rows(&self) -> Result<Vec<IssueListingRow>> {
        self.inner.list_all_issue_rows()
    }

    fn list_issues_for_decide(&self) -> Result<Vec<Issue>> {
        self.list_issues_for_decide_calls
            .fetch_add(1, Ordering::SeqCst);
        self.inner.list_issues_for_decide()
    }

    fn record_init_success(&self, tracker_issue_number: u64, worktree_path: &Path) -> Result<()> {
        self.inner
            .record_init_success(tracker_issue_number, worktree_path)
    }

    fn record_init_failure(&self, tracker_issue_number: u64, error_message: &str) -> Result<()> {
        self.inner
            .record_init_failure(tracker_issue_number, error_message)
    }

    fn apply_persist_writes(
        &self,
        tracker_issue_number: u64,
        state: State,
        metadata_updates: &MetadataUpdates,
    ) -> Result<()> {
        self.apply_persist_writes_calls
            .lock()
            .map_err(|_| anyhow!("apply_persist_writes_calls mutex poisoned"))?
            .push((tracker_issue_number, state, metadata_updates.clone()));
        self.inner
            .apply_persist_writes(tracker_issue_number, state, metadata_updates)
    }

    fn find_state_by_tracker_issue_number(
        &self,
        tracker_issue_number: u64,
    ) -> Result<Option<State>> {
        self.inner
            .find_state_by_tracker_issue_number(tracker_issue_number)
    }

    fn find_state_by_issue_id(&self, issue_id: i64) -> Result<Option<State>> {
        self.inner.find_state_by_issue_id(issue_id)
    }

    fn soft_reset_to_idle(&self, tracker_issue_number: u64) -> Result<bool> {
        self.inner.soft_reset_to_idle(tracker_issue_number)
    }

    fn find_worktree_path(&self, tracker_issue_number: u64) -> Result<Option<std::path::PathBuf>> {
        self.inner.find_worktree_path(tracker_issue_number)
    }

    fn find_feature_name(&self, tracker_issue_number: u64) -> Result<Option<String>> {
        self.inner.find_feature_name(tracker_issue_number)
    }

    fn find_pr_numbers_for_issue(&self, tracker_issue_number: u64) -> Result<Vec<u64>> {
        self.inner.find_pr_numbers_for_issue(tracker_issue_number)
    }

    fn find_latest_pr_numbers(
        &self,
        tracker_issue_number: u64,
    ) -> Result<cupola::application::port::issue_repository::LatestPrNumbers> {
        self.inner.find_latest_pr_numbers(tracker_issue_number)
    }

    fn clear_hard_reset_artifacts(&self, tracker_issue_number: u64) -> Result<()> {
        self.inner.clear_hard_reset_artifacts(tracker_issue_number)
    }

    fn clear_worktree_path(&self, tracker_issue_number: u64) -> Result<()> {
        self.inner.clear_worktree_path(tracker_issue_number)
    }

    fn read_issue_for_decide(&self, tracker_issue_number: u64) -> Result<Option<Issue>> {
        self.read_issue_for_decide_calls
            .fetch_add(1, Ordering::SeqCst);
        self.inner.read_issue_for_decide(tracker_issue_number)
    }
}

/// Fake [`Tracker`] returning a fixed open-issue list and counting the
/// calls cycle() makes on the trust-check + label-removal surfaces.
struct FakeTracker {
    issues: Vec<OpenIssueRecord>,
    check_label_actor_calls: AtomicUsize,
    remove_label_calls: Mutex<Vec<(u64, String)>>,
}

impl FakeTracker {
    fn new(issues: Vec<OpenIssueRecord>) -> Self {
        Self {
            issues,
            check_label_actor_calls: AtomicUsize::new(0),
            remove_label_calls: Mutex::new(Vec::new()),
        }
    }

    fn check_label_actor_count(&self) -> usize {
        self.check_label_actor_calls.load(Ordering::SeqCst)
    }

    fn remove_label_calls(&self) -> Result<Vec<(u64, String)>> {
        let guard = self
            .remove_label_calls
            .lock()
            .map_err(|_| anyhow!("remove_label_calls mutex poisoned"))?;
        Ok(guard.clone())
    }
}

#[async_trait]
impl Tracker for FakeTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(self.issues.clone())
    }

    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        // Returning `Untrusted` puts the issue on the `Idle` row 3 of
        // `state-machine.md`: stay `Idle` and emit
        // `RejectUntrustedReadyIssue`. That's the only `Idle` row whose
        // Decide output reaches `execute_decision` today, so it's the
        // smallest-surface row that exercises Phases 4–6 end-to-end.
        self.check_label_actor_calls.fetch_add(1, Ordering::SeqCst);
        Ok(TrustOutcome::Untrusted)
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("FakeTracker::create_or_find_pr must not be called from cycle wiring test");
    }

    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        self.remove_label_calls
            .lock()
            .map_err(|_| anyhow!("remove_label_calls mutex poisoned"))?
            .push((issue_number, label.to_string()));
        Ok(())
    }
}

/// Stub [`ProcessRunRepository`] — no method should be reached, since
/// the cycle does not yet touch process_runs (Resolve / spawn are
/// owned by #122).
struct PanickingProcessRunRepository;

impl ProcessRunRepository for PanickingProcessRunRepository {
    fn insert_running(&self, _new: &NewProcessRun) -> Result<i64> {
        panic!(
            "PanickingProcessRunRepository::insert_running must not be reached from cycle wiring test"
        );
    }

    fn set_pid(&self, _run_id: i64, _pid: u32) -> Result<()> {
        panic!("PanickingProcessRunRepository::set_pid must not be reached from cycle wiring test");
    }

    fn list_running(&self) -> Result<Vec<ProcessRun>> {
        panic!(
            "PanickingProcessRunRepository::list_running must not be reached from cycle wiring test"
        );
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

/// Stub [`TrustedReviewSnapshotRepository`] for cycle scenarios that
/// produce zero trusted-snapshot candidates (no PR, or no trusted
/// comment). The cycle's Phase 5a always invokes
/// `persist_trusted_snapshots`, but on an empty candidate slice the
/// loop body is never entered, so any actual call to
/// [`TrustedReviewSnapshotRepository::insert_if_absent`] is the
/// regression worth surfacing here. Tests whose snapshot pipeline does
/// fire wire the real `SqliteTrustedReviewSnapshotRepository`.
struct PanickingSnapshotRepository;

impl TrustedReviewSnapshotRepository for PanickingSnapshotRepository {
    fn insert_if_absent(&self, _snapshot: &NewTrustedReviewSnapshot) -> Result<bool> {
        panic!("PanickingSnapshotRepository::insert_if_absent must not be reached");
    }

    fn list_by_issue_and_pr_kind(
        &self,
        _issue_id: i64,
        _pr_kind: PrKind,
    ) -> Result<Vec<TrustedReviewSnapshot>> {
        panic!("PanickingSnapshotRepository::list_by_issue_and_pr_kind must not be reached");
    }
}

/// Counting wrapper around a real [`SqliteTrustedReviewSnapshotRepository`]
/// used by cycle tests that DO drive the trusted-snapshot persist
/// phase. Records every `insert_if_absent` call so the test can pin
/// "Persist wrote candidate X for (issue_id, pr_kind, comment_id)"
/// without re-querying the table through raw SQL.
struct CountingSnapshotRepository {
    inner: SqliteTrustedReviewSnapshotRepository,
    insert_calls: Mutex<Vec<NewTrustedReviewSnapshot>>,
}

impl CountingSnapshotRepository {
    fn new(inner: SqliteTrustedReviewSnapshotRepository) -> Self {
        Self {
            inner,
            insert_calls: Mutex::new(Vec::new()),
        }
    }

    fn insert_calls(&self) -> Result<Vec<NewTrustedReviewSnapshot>> {
        let guard = self
            .insert_calls
            .lock()
            .map_err(|_| anyhow!("insert_calls mutex poisoned"))?;
        Ok(guard.clone())
    }
}

impl TrustedReviewSnapshotRepository for CountingSnapshotRepository {
    fn insert_if_absent(&self, snapshot: &NewTrustedReviewSnapshot) -> Result<bool> {
        self.insert_calls
            .lock()
            .map_err(|_| anyhow!("insert_calls mutex poisoned"))?
            .push(snapshot.clone());
        self.inner.insert_if_absent(snapshot)
    }

    fn list_by_issue_and_pr_kind(
        &self,
        issue_id: i64,
        pr_kind: PrKind,
    ) -> Result<Vec<TrustedReviewSnapshot>> {
        self.inner.list_by_issue_and_pr_kind(issue_id, pr_kind)
    }
}

/// Stub [`GitWorktree`] whose every method panics. The cycle-wiring
/// tests below drive decisions that must not produce any action
/// reaching the worktree port (no `InitializeWorkspace`, no
/// `CheckoutBranch`, no `Push`, no `CleanupWorktree`); any reach into
/// this stub surfaces as a test failure rather than a silent miscall
/// against a real adapter.
struct PanickingGitWorktree;

impl GitWorktree for PanickingGitWorktree {
    fn fetch(&self) -> Result<()> {
        panic!("PanickingGitWorktree::fetch must not be reached");
    }

    fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("PanickingGitWorktree::merge must not be reached");
    }

    fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
        panic!("PanickingGitWorktree::create_worktree must not be reached from cycle wiring test");
    }

    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("PanickingGitWorktree::create_branch must not be reached");
    }

    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("PanickingGitWorktree::checkout_branch must not be reached");
    }

    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
        panic!("PanickingGitWorktree::commit_all_if_dirty must not be reached");
    }

    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        panic!("PanickingGitWorktree::push must not be reached");
    }

    fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
        panic!("PanickingGitWorktree::cleanup_worktree must not be reached");
    }

    fn delete_local_branch(&self, _branch: &str) -> Result<()> {
        panic!("PanickingGitWorktree::delete_local_branch must not be reached");
    }

    fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
        panic!("PanickingGitWorktree::delete_remote_branch must not be reached");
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

fn build_test_config() -> Config {
    // Hand-rolled rather than parsed from TOML so the test does not
    // depend on `Config::load`'s file plumbing — every field below is
    // only required to satisfy the type, not to validate, since we
    // bypass the validate path by constructing directly.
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
            trusted_associations: vec!["Owner".into(), "Member".into(), "Collaborator".into()],
            trusted_reviewers: vec!["copilot-pull-request-reviewer".into()],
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

#[tokio::test]
async fn cycle_drives_discover_decide_persist_execute_for_one_idle_issue() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola").join("cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo_inner = SqliteIssueRepository::new(conn);
    let issue_repo = Arc::new(CountingIssueRepository::new(issue_repo_inner));

    let tracker = Arc::new(FakeTracker::new(vec![ready_record(42)]));

    let deps = CycleDeps {
        tracker: tracker.clone(),
        issue_repo: issue_repo.clone(),
        process_run_repo: Arc::new(PanickingProcessRunRepository),
        snapshot_repo: Arc::new(PanickingSnapshotRepository),
        worktree: Arc::new(PanickingGitWorktree),
        config: Arc::new(build_test_config()),
        pool: Arc::new(tokio::sync::Mutex::new(RunnerPool::new(Vec::new()))),
        repo_root: Arc::new(tmp.path().to_path_buf()),
    };

    cycle(&deps).await?;

    // === Discover === — the ready-labelled open issue is now persisted.
    let verify = Connection::open(&db_path)?;
    let total: i64 = verify.query_row("SELECT COUNT(*) FROM issues", [], |row| row.get(0))?;
    assert_eq!(
        total, 1,
        "Discover must INSERT the new ready-labelled issue"
    );
    let state: String = verify.query_row(
        "SELECT state FROM issues WHERE tracker_issue_number = ?1",
        rusqlite::params![42i64],
        |row| row.get(0),
    )?;
    assert_eq!(
        state, "Idle",
        "Discover must INSERT the new row with state=Idle, not whatever Decide later persists",
    );

    // === Collect === — Collect calls `check_label_actor` exactly once
    // for the new `Idle` row (gated on `has_ready_label && state ==
    // Idle`). Asserting this catches a regression where Collect stops
    // gating the trust check or stops being invoked at all.
    assert_eq!(
        tracker.check_label_actor_count(),
        1,
        "Collect must invoke check_label_actor once for the new Idle issue \
         with `agent:ready`",
    );

    // === Decide + Persist === — `decide_idle` returned
    // `Decision::stay(Idle) + RejectUntrustedReadyIssue` for the
    // untrusted-actor row, and Persist applied `next_state = Idle`
    // alongside the all-None `MetadataUpdates::default()`.
    let persist_calls = issue_repo.apply_persist_writes_calls()?;
    assert_eq!(
        persist_calls,
        vec![(42, State::Idle, MetadataUpdates::default())],
        "Persist must apply Decision.next_state + metadata_updates for the issue \
         once per cycle in a single atomic write",
    );

    // === Execute === — `execute_decision` reached the
    // `RejectUntrustedReadyIssue` arm, which removes `agent:ready`.
    let remove_label_calls = tracker.remove_label_calls()?;
    assert_eq!(
        remove_label_calls,
        vec![(42, READY_LABEL.to_string())],
        "Execute must reach Tracker::remove_label for the RejectUntrustedReadyIssue action",
    );

    // === Issues-table SQL budget === — PR #138 collapsed the prior
    // `list_known_issues` + per-issue `read_issue_for_decide` chain
    // into one bulk read. A regression that re-introduces the
    // per-issue lookup (the original N+1 pattern) trips here, before
    // it shows up as a perf bug under real workload.
    assert_eq!(
        issue_repo.list_issues_for_decide_count(),
        1,
        "cycle must drive `list_issues_for_decide` exactly once per cycle",
    );
    assert_eq!(
        issue_repo.read_issue_for_decide_count(),
        0,
        "cycle must NOT call per-issue `read_issue_for_decide`; the projection \
         rides through Collect's threaded `Issue`",
    );

    Ok(())
}

/// Tracker that returns the same open issue (so Discover sees nothing
/// new on the second invocation) and `Trusted` from the trust check.
/// `Trusted` makes the snapshot shape the same one a real `Idle` row
/// would route through `decide_idle`'s smart-route arm — except the
/// row under test is `Paused`, so the dispatcher must reach
/// `decide_paused` instead.
struct TrustedTracker {
    issues: Vec<OpenIssueRecord>,
    remove_label_calls: Mutex<Vec<(u64, String)>>,
}

impl TrustedTracker {
    fn new(issues: Vec<OpenIssueRecord>) -> Self {
        Self {
            issues,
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
}

#[async_trait]
impl Tracker for TrustedTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(self.issues.clone())
    }

    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        Ok(TrustOutcome::Trusted)
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("TrustedTracker::create_or_find_pr must not be called from Paused-routing test");
    }

    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        self.remove_label_calls
            .lock()
            .map_err(|_| anyhow!("remove_label_calls mutex poisoned"))?
            .push((issue_number, label.to_string()));
        Ok(())
    }
}

#[tokio::test]
async fn cycle_dispatcher_routes_paused_issue_to_decide_paused() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola").join("cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo_inner = SqliteIssueRepository::new(conn);

    // Seed via Discover then flip the row to `Paused` directly through
    // the repository port. This matches a real run where the row was
    // discovered earlier and a previous cycle's `decide_idle` retry
    // exhaustion already moved it to `Paused`.
    issue_repo_inner.insert_idle_if_absent(&ready_record(77))?;
    issue_repo_inner.apply_persist_writes(77, State::Paused, &MetadataUpdates::default())?;

    let issue_repo = Arc::new(CountingIssueRepository::new(issue_repo_inner));

    // Tracker still reports issue #77 as open with `agent:ready`. A
    // misrouted dispatcher that sent `Paused` through `decide_idle`
    // would, on this snapshot, evaluate the trusted-ready rows
    // (`worktree_path = NULL, init_failure_count = 0`) and emit
    // `LocalAction::InitializeWorkspace`, transition to
    // `DesignRunning` once the smart-route lookahead finds no PR, etc.
    // None of those outputs match `Decision::stay(Paused)`, so any
    // misroute fails the assertions below.
    let tracker = Arc::new(TrustedTracker::new(vec![ready_record(77)]));

    let deps = CycleDeps {
        tracker: tracker.clone(),
        issue_repo: issue_repo.clone(),
        process_run_repo: Arc::new(PanickingProcessRunRepository),
        snapshot_repo: Arc::new(PanickingSnapshotRepository),
        worktree: Arc::new(PanickingGitWorktree),
        config: Arc::new(build_test_config()),
        pool: Arc::new(tokio::sync::Mutex::new(RunnerPool::new(Vec::new()))),
        repo_root: Arc::new(tmp.path().to_path_buf()),
    };

    cycle(&deps).await?;

    // === Decide + Persist === — the dispatcher routed `Paused` to
    // `decide_paused`, which emits `Decision::stay(Paused)` regardless
    // of snapshot, and Persist applied that via `apply_persist_writes`.
    // Note: the seeded setup-time `apply_persist_writes(77, Paused, ..)`
    // call is on `issue_repo_inner`, before `CountingIssueRepository`
    // wrapped it, so it never lands in the persist spy — only the
    // cycle's own `apply_persist_writes` call does.
    let persist_calls = issue_repo.apply_persist_writes_calls()?;
    assert_eq!(
        persist_calls,
        vec![(77, State::Paused, MetadataUpdates::default())],
        "dispatcher must route a Paused row through decide_paused so Persist applies \
         next_state = Paused with the default (all-None) metadata updates",
    );

    // === Execute === — `decide_paused` emits no `tracker_actions`, so
    // Execute reaches no tracker side-effects. A misroute through
    // `decide_idle` (untrusted-ready row) would have called
    // `remove_label`; absence here proves the routing.
    let remove_label_calls = tracker.remove_label_calls()?;
    assert!(
        remove_label_calls.is_empty(),
        "decide_paused must not emit tracker actions; observed {remove_label_calls:?}",
    );

    Ok(())
}

/// Tracker that returns a fixed open-issue list and answers
/// `observe_pr` with a canned [`PrObservation`] keyed by PR number,
/// recording every call so the test can assert Collect actually drove
/// the observation. Issue #119's cycle integration test reads the
/// recorded calls plus the persisted state to prove that PR
/// observation flows end-to-end (Collect → Decide → Persist) for a
/// row whose Decide arm depends on the PR snapshot.
struct ObservingTracker {
    issues: Vec<OpenIssueRecord>,
    observations: Mutex<std::collections::HashMap<u64, PrObservation>>,
    observe_calls: Mutex<Vec<u64>>,
}

impl ObservingTracker {
    fn new(
        issues: Vec<OpenIssueRecord>,
        observations: std::collections::HashMap<u64, PrObservation>,
    ) -> Self {
        Self {
            issues,
            observations: Mutex::new(observations),
            observe_calls: Mutex::new(Vec::new()),
        }
    }

    fn observe_calls(&self) -> Result<Vec<u64>> {
        let guard = self
            .observe_calls
            .lock()
            .map_err(|_| anyhow!("observe_calls mutex poisoned"))?;
        Ok(guard.clone())
    }
}

#[async_trait]
impl Tracker for ObservingTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(self.issues.clone())
    }

    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        // The PR-observation cycle test promotes its row past `Idle`,
        // so a trust check call here would mean Collect's gating
        // regressed. Panic loudly to surface that regression in the
        // failing test rather than via a snapshot mismatch downstream.
        panic!(
            "ObservingTracker::check_label_actor must not be called for a non-Idle row \
             — Collect's trust-check gate regressed",
        );
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("ObservingTracker::create_or_find_pr must not be called from cycle wiring test");
    }

    async fn observe_pr(&self, pr_number: u64) -> Result<Option<PrObservation>> {
        if let Ok(mut g) = self.observe_calls.lock() {
            g.push(pr_number);
        }
        let map = self
            .observations
            .lock()
            .map_err(|_| anyhow!("observations mutex poisoned"))?;
        Ok(map.get(&pr_number).cloned())
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        // The DesignReviewWaiting row routed by this test does not
        // emit `RejectUntrustedReadyIssue`, so any remove_label call
        // would be misrouting. Panic to surface the regression.
        panic!("ObservingTracker::remove_label must not be reached from this row");
    }
}

/// End-to-end pipe-through verification for issue #119: a row with a
/// recorded design PR runs through the full Discover → Collect →
/// Decide → Persist → Execute cycle, with `observe_pr` providing the
/// PR observation and the resulting `PrSnapshot.has_review_comments`
/// driving Decide's transition. The test pins three properties:
///
/// 1. **Collect calls `observe_pr` for the recorded PR exactly once.**
///    This proves issue #119's wiring (PR-number lookup +
///    observation) actually fires from the cycle.
/// 2. **Decide consumes the trust-filtered `has_review_comments`.**
///    `decide_design_review_waiting` row 1 of `state-machine.md`
///    transitions `DesignReviewWaiting → DesignFixing` exactly when
///    `design_pr.has_review_comments = true`. The seeded observation
///    carries one trusted comment, so the cycle must persist
///    `next_state = DesignFixing`.
/// 3. **Persist applies that next_state.** Asserted via the spy on
///    `apply_persist_writes`, the same way the existing cycle tests
///    pin Persist behaviour.
///
/// A regression that left `design_pr` as `None`, dropped trust
/// filtering, or misrouted the snapshot would persist a different
/// state and fail the assertion below.
#[tokio::test]
async fn cycle_threads_pr_snapshot_from_observe_pr_into_decide() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola").join("cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo_inner = SqliteIssueRepository::new(conn);

    // Seed via the production Discover insert (so the row's `id` is a
    // real auto-increment value), then promote past Idle to
    // `DesignReviewWaiting`. Discover only writes `Idle`, so the
    // promotion is the only way to reach this state in a test —
    // matches the pattern in `tests/collect.rs` for non-Idle rows.
    issue_repo_inner.insert_idle_if_absent(&ready_record(99))?;
    issue_repo_inner.apply_persist_writes(
        99,
        State::DesignReviewWaiting,
        &MetadataUpdates::default(),
    )?;

    // Attach a design PR reference via the production write paths
    // (`insert_running` → `mark_succeeded` with a `PrDraft` →
    // `mark_pr_created`). Issue #154 wired `mark_pr_created` into
    // Execute, so the test no longer hand-rolls the row via SQL — it
    // walks the same sequence Execute would.
    let setup_conn = Connection::open(&db_path)?;
    let issue_id: i64 = setup_conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        rusqlite::params![99i64],
        |row| row.get(0),
    )?;
    drop(setup_conn);
    {
        let process_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);
        let run_id = process_repo.insert_running(&NewProcessRun {
            issue_id,
            kind: cupola::domain::process_run::ProcessRunKind::Design,
            causes: vec![],
        })?;
        process_repo.mark_succeeded(
            run_id,
            &ParsedOutput::PrDraft {
                pr_title: "Design".into(),
                pr_body: String::new(),
            },
            None,
        )?;
        process_repo.mark_pr_created(run_id, 555)?;
    }

    let issue_repo = Arc::new(CountingIssueRepository::new(issue_repo_inner));

    // Build a PR observation carrying one unresolved trusted comment.
    // `MEMBER` is in the test config's `trusted_associations`, so the
    // trust filter must mark `has_review_comments = true`, which is
    // what drives the DesignReviewWaiting → DesignFixing row.
    let trusted_comment = ReviewComment {
        id: "PRRC_T1".into(),
        author: "alice".into(),
        association: "MEMBER".into(),
        body: "please address".into(),
        created_at: chrono::DateTime::<chrono::Utc>::from_timestamp(1768523400, 0)
            .ok_or_else(|| anyhow!("fixed fixture timestamp must be valid"))?,
    };
    let observation = PrObservation::new(
        PrState::Open,
        true,
        "abc123",
        vec![ReviewThread::new("PRRT_1").with_comments(vec![trusted_comment])],
        CiStatus::Ok,
    );
    let mut observations = std::collections::HashMap::new();
    observations.insert(555u64, observation);

    let tracker = Arc::new(ObservingTracker::new(vec![ready_record(99)], observations));

    // Real snapshot repository (wrapped in a counting spy) — the trust
    // filter accepts the seeded `MEMBER` comment, so cycle's Phase 5a
    // must persist exactly one trusted-review snapshot. Routing
    // through the SQLite adapter also exercises the FK to `issues.id`
    // that PR #138's projection now threads through `Issue.id`.
    let snapshot_conn = bootstrap(&db_path)?;
    let snapshot_repo = Arc::new(CountingSnapshotRepository::new(
        SqliteTrustedReviewSnapshotRepository::new(snapshot_conn),
    ));

    let deps = CycleDeps {
        tracker: tracker.clone(),
        issue_repo: issue_repo.clone(),
        process_run_repo: Arc::new(PanickingProcessRunRepository),
        snapshot_repo: snapshot_repo.clone(),
        worktree: Arc::new(PanickingGitWorktree),
        config: Arc::new(build_test_config()),
        pool: Arc::new(tokio::sync::Mutex::new(RunnerPool::new(Vec::new()))),
        repo_root: Arc::new(tmp.path().to_path_buf()),
    };

    cycle(&deps).await?;

    // === Collect → observe_pr === — the recorded PR was fetched
    // exactly once. A regression that dropped the `find_latest_pr_numbers`
    // call or skipped `observe_pr` for non-`Idle` rows would leave
    // this empty.
    let observe_calls = tracker.observe_calls()?;
    assert_eq!(
        observe_calls,
        vec![555u64],
        "Collect must call observe_pr exactly once for the recorded design PR",
    );

    // === Persist 5a (snapshot) === — the trusted comment under the
    // unresolved thread must produce exactly one snapshot candidate
    // and Phase 5a must call `insert_if_absent` for it before any
    // Decide / Execute work runs. Asserting on `(issue_id, pr_kind,
    // comment_id)` keys is the regression-stable contract — the
    // body/author/association round-trip is already covered by
    // `tests/trusted_review_snapshot_repository.rs`.
    let snapshot_calls = snapshot_repo.insert_calls()?;
    assert_eq!(
        snapshot_calls.len(),
        1,
        "cycle Phase 5a must insert the one trusted comment Collect gathered",
    );
    assert_eq!(snapshot_calls[0].issue_id, issue_id);
    assert_eq!(snapshot_calls[0].pr_kind, PrKind::Design);
    assert_eq!(snapshot_calls[0].comment_id, "PRRC_T1");
    assert_eq!(snapshot_calls[0].thread_id, "PRRT_1");
    assert_eq!(snapshot_calls[0].author_login, "alice");
    assert_eq!(snapshot_calls[0].author_association, "MEMBER");

    // === Decide → Persist === — `decide_design_review_waiting` row 1
    // transitions to `DesignFixing` because the trust-filter pipe
    // through marked `has_review_comments = true`. Per
    // `docs/architecture/metadata.md`'s `ci_fix_count` rules, the
    // review-comment-driven `*Fixing` row also resets `ci_fix_count`
    // to `0`, so Persist must carry that through `apply_persist_writes`
    // alongside `next_state`. Asserting on the bundle is the
    // regression-stable contract for "state and metadata land in one
    // atomic write".
    let persist_calls = issue_repo.apply_persist_writes_calls()?;
    assert_eq!(
        persist_calls,
        vec![(
            99,
            State::DesignFixing,
            MetadataUpdates {
                ci_fix_count: Some(0),
            },
        )],
        "trust-filtered design PR snapshot must drive DesignReviewWaiting → DesignFixing \
         and reset ci_fix_count atomically",
    );

    Ok(())
}

/// Repository wrapper that injects a Persist failure for one specific
/// `tracker_issue_number` while delegating every other method to a
/// real [`SqliteIssueRepository`]. Used by the per-issue isolation
/// test below to prove the cycle's `?`-skip semantic per
/// `docs/architecture/polling-loop.md` Phase 5: "If either write
/// fails for an issue, Execute is skipped for that issue this cycle."
struct PersistFailingIssueRepository {
    inner: SqliteIssueRepository,
    fail_for: u64,
    apply_persist_writes_calls: Mutex<Vec<(u64, State)>>,
}

impl PersistFailingIssueRepository {
    fn new(inner: SqliteIssueRepository, fail_for: u64) -> Self {
        Self {
            inner,
            fail_for,
            apply_persist_writes_calls: Mutex::new(Vec::new()),
        }
    }

    fn apply_persist_writes_calls(&self) -> Result<Vec<(u64, State)>> {
        let guard = self
            .apply_persist_writes_calls
            .lock()
            .map_err(|_| anyhow!("apply_persist_writes_calls mutex poisoned"))?;
        Ok(guard.clone())
    }
}

impl IssueRepository for PersistFailingIssueRepository {
    fn insert_idle_if_absent(&self, record: &OpenIssueRecord) -> Result<bool> {
        self.inner.insert_idle_if_absent(record)
    }

    fn list_active_issues(&self) -> Result<Vec<IssueListingRow>> {
        self.inner.list_active_issues()
    }

    fn list_all_issue_rows(&self) -> Result<Vec<IssueListingRow>> {
        self.inner.list_all_issue_rows()
    }

    fn list_issues_for_decide(&self) -> Result<Vec<Issue>> {
        self.inner.list_issues_for_decide()
    }

    fn read_issue_for_decide(&self, tracker_issue_number: u64) -> Result<Option<Issue>> {
        self.inner.read_issue_for_decide(tracker_issue_number)
    }

    fn record_init_success(&self, tracker_issue_number: u64, worktree_path: &Path) -> Result<()> {
        self.inner
            .record_init_success(tracker_issue_number, worktree_path)
    }

    fn record_init_failure(&self, tracker_issue_number: u64, error_message: &str) -> Result<()> {
        self.inner
            .record_init_failure(tracker_issue_number, error_message)
    }

    fn apply_persist_writes(
        &self,
        tracker_issue_number: u64,
        state: State,
        metadata_updates: &MetadataUpdates,
    ) -> Result<()> {
        self.apply_persist_writes_calls
            .lock()
            .map_err(|_| anyhow!("apply_persist_writes_calls mutex poisoned"))?
            .push((tracker_issue_number, state));
        if tracker_issue_number == self.fail_for {
            // Inject a Persist failure for this one issue. Sibling
            // issues continue through the real adapter so the test
            // pins per-issue isolation: the failure must not abort
            // the cycle for unrelated rows.
            return Err(anyhow!(
                "injected Persist failure for tracker issue #{tracker_issue_number}",
            ));
        }
        self.inner
            .apply_persist_writes(tracker_issue_number, state, metadata_updates)
    }

    fn find_state_by_tracker_issue_number(
        &self,
        tracker_issue_number: u64,
    ) -> Result<Option<State>> {
        self.inner
            .find_state_by_tracker_issue_number(tracker_issue_number)
    }

    fn find_state_by_issue_id(&self, issue_id: i64) -> Result<Option<State>> {
        self.inner.find_state_by_issue_id(issue_id)
    }

    fn soft_reset_to_idle(&self, tracker_issue_number: u64) -> Result<bool> {
        self.inner.soft_reset_to_idle(tracker_issue_number)
    }

    fn find_worktree_path(&self, tracker_issue_number: u64) -> Result<Option<std::path::PathBuf>> {
        self.inner.find_worktree_path(tracker_issue_number)
    }

    fn find_feature_name(&self, tracker_issue_number: u64) -> Result<Option<String>> {
        self.inner.find_feature_name(tracker_issue_number)
    }

    fn find_pr_numbers_for_issue(&self, tracker_issue_number: u64) -> Result<Vec<u64>> {
        self.inner.find_pr_numbers_for_issue(tracker_issue_number)
    }

    fn find_latest_pr_numbers(
        &self,
        tracker_issue_number: u64,
    ) -> Result<cupola::application::port::issue_repository::LatestPrNumbers> {
        self.inner.find_latest_pr_numbers(tracker_issue_number)
    }

    fn clear_hard_reset_artifacts(&self, tracker_issue_number: u64) -> Result<()> {
        self.inner.clear_hard_reset_artifacts(tracker_issue_number)
    }

    fn clear_worktree_path(&self, tracker_issue_number: u64) -> Result<()> {
        self.inner.clear_worktree_path(tracker_issue_number)
    }
}

/// Pin the per-issue Persist-failure → Execute-skipped contract from
/// `docs/architecture/polling-loop.md` Phase 5. Issue #120's
/// acceptance criterion: "cycle integration test で Persist phase が
/// Decide → Execute の間に呼ばれ、失敗時に Execute がスキップされる
/// ことを確認".
///
/// Two `Idle` rows that both decide to
/// `Decision::stay(Idle) + RejectUntrustedReadyIssue` (untrusted
/// trust-check). The repository fake fails `apply_persist_writes`
/// for the first issue and succeeds for the second. After the
/// cycle:
///
/// 1. Both issues went through Persist (so the per-issue boundary
///    actually ran for both, ruling out a silent skip).
/// 2. Only the second issue's Execute action (`remove_label`)
///    fired — the first issue's Execute was skipped per the spec.
/// 3. The cycle returned `Ok(())` (per-issue failures are logged,
///    not propagated).
#[tokio::test]
async fn cycle_skips_execute_when_apply_persist_writes_fails_for_one_issue() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let inner = SqliteIssueRepository::new(conn);

    // Two issues that the FakeTracker will report as open + ready and
    // mark untrusted. Both reach `decide_idle` row 3
    // (`RejectUntrustedReadyIssue` + stay Idle). Persist will fail
    // for #100 and succeed for #200.
    let issue_repo = Arc::new(PersistFailingIssueRepository::new(inner, 100));

    let tracker = Arc::new(FakeTracker::new(vec![ready_record(100), ready_record(200)]));

    let deps = CycleDeps {
        tracker: tracker.clone(),
        issue_repo: issue_repo.clone(),
        process_run_repo: Arc::new(PanickingProcessRunRepository),
        snapshot_repo: Arc::new(PanickingSnapshotRepository),
        worktree: Arc::new(PanickingGitWorktree),
        config: Arc::new(build_test_config()),
        pool: Arc::new(tokio::sync::Mutex::new(RunnerPool::new(Vec::new()))),
        repo_root: Arc::new(tmp.path().to_path_buf()),
    };

    // Phase-level Errs propagate; per-issue Errs are logged and the
    // cycle continues. A regression that bubbled the per-issue
    // Persist Err out of `cycle()` would fail this `?`.
    cycle(&deps).await?;

    // === Persist phase ran for both issues === — proves the
    // per-issue isolation boundary actually iterated both rows; a
    // bug that aborted the loop on the first failure would only
    // record one entry here.
    let persist_calls = issue_repo.apply_persist_writes_calls()?;
    assert_eq!(
        persist_calls,
        vec![(100, State::Idle), (200, State::Idle)],
        "Persist must be called for every issue in the cycle, even when one fails",
    );

    // === Execute fired only for the issue whose Persist succeeded ===
    // — `remove_label` is the only `tracker_actions` side effect the
    // untrusted-Idle row produces. Issue #100's Execute was skipped
    // because Persist failed; issue #200's went through.
    let remove_label_calls = tracker.remove_label_calls()?;
    assert_eq!(
        remove_label_calls,
        vec![(200, READY_LABEL.to_string())],
        "Execute must run for the Persist-success issue and be skipped for the Persist-failure issue",
    );

    Ok(())
}
