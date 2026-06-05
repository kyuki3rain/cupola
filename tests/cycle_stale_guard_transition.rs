//! Regression test for issue #245 — `registered_state` was captured
//! pre-Persist (`prev.state`) by `decide_persist_execute_one`, so every
//! state-transitioning spawn (e.g. `decide_design_review_waiting` Row 4)
//! was admitted with a `registered_state` that already differed from
//! the post-Persist DB state. Resolve's stale guard then fired
//! unconditionally on the first run, discarding the agent's output and
//! requiring a second `Failed → re-spawn` cycle before the row could
//! actually succeed — observed in the wild as a 1:1 ratio of
//! `Failed-stale` and `Succeeded` rows on the Issue #234 loop corpus.
//!
//! Setup:
//! 1. One issue at `DesignReviewWaiting` with a design PR carrying
//!    one trusted unresolved review thread (so Decide's
//!    `decide_design_review_waiting` Row 4 transitions to
//!    `DesignFixing` and emits a `DesignFix` spawn this cycle).
//! 2. A fake runner whose handle reports `try_wait() == true`
//!    immediately and `wait()` returns a clean exit with
//!    `parsed_output = Some(ThreadReplies(vec![]))` — the documented
//!    CI / conflict-only shape, sufficient to drive
//!    `decide_design_fixing_succeeded` Row 8.
//! 3. Two `cycle()` calls: the first admits the spawn, the second's
//!    Phase 1 reaps it.
//!
//! Verification:
//! - After cycle 2 the DesignFix `process_runs` row lands `Succeeded`
//!   (not `Failed`), `is_stale = 0`, `error_message IS NULL`, and the
//!   typed `parsed_output` JSON survives — proving the stale guard
//!   did NOT fire on the transition-cycle admission.
//!
//! Before the #245 fix, the assertions would have read
//! `state = Failed`, `is_stale = 1`, and `error_message LIKE '%stale
//! guard%'` because `registered_state = DesignReviewWaiting` would not
//! match the post-Persist `current_state = DesignFixing` at reap.

use std::path::Path;
use std::sync::Arc;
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
use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, KillSignal, ParsedOutput,
    ProbeReport, RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::spawn_pool::{ConfiguredRunner, RunnerPool};
use cupola::domain::process_run::ProcessRunKind;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, READY_LABEL, ReviewComment,
    ReviewThread, TrustOutcome,
};

type TestResult = Result<()>;

const ISSUE_NUMBER: u64 = 245;
const PR_NUMBER: u64 = 3000;
const TRUSTED_AUTHOR: &str = "trusted-reviewer";

/// Tracker that lists the seeded issue as open with `agent:ready` and
/// returns one PR observation carrying one trusted unresolved review
/// thread. `trusted_reviewers` in the test config admits
/// `TRUSTED_AUTHOR`, so the trust filter marks
/// `has_review_comments = true` and Decide's Row 4 fires.
struct StaleGuardTracker;

#[async_trait]
impl cupola::application::port::tracker::Tracker for StaleGuardTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(vec![OpenIssueRecord {
            issue_number: ISSUE_NUMBER,
            title: "stale guard regression issue".into(),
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
        unreachable!("create_or_find_pr must not be reached in this regression test");
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        unreachable!("remove_label must not be reached in this regression test");
    }

    async fn observe_pr(&self, _pr_number: u64) -> Result<Option<PrObservation>> {
        Ok(Some(PrObservation::new(
            cupola::domain::snapshot::PrState::Open,
            true,
            "deadbeef".to_string(),
            vec![
                ReviewThread::new("PRRT_245").with_comments(vec![ReviewComment {
                    id: "PRRC_245".into(),
                    author: TRUSTED_AUTHOR.into(),
                    association: "OWNER".into(),
                    body: "please address this trusted comment".into(),
                    created_at: Utc::now(),
                }]),
            ],
            cupola::domain::snapshot::CiStatus::Ok,
        )))
    }

    async fn reply_and_resolve_thread(
        &self,
        _pr_number: u64,
        _thread_id: &str,
        _body: &str,
        _resolved: bool,
    ) -> Result<()> {
        // ThreadReplies(vec![]) parses cleanly but produces no pending
        // replies — `decide_design_fixing_succeeded` Row 8 then
        // advances without any post-processing actions, so this method
        // must not be called in this test.
        unreachable!("reply_and_resolve_thread must not be reached in this test");
    }
}

/// Worktree that no-ops on the methods Execute can legitimately reach
/// for a DesignReviewWaiting → DesignFixing transition (none today)
/// and panics on every other method so a regression that pulled in an
/// unrelated worktree call would surface here.
struct PanickingGitWorktree;

impl GitWorktree for PanickingGitWorktree {
    fn fetch(&self) -> Result<()> {
        unreachable!("fetch must not be reached in this test");
    }
    fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("merge must not be reached in this test");
    }
    fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
        unreachable!("create_worktree must not be reached in this test");
    }
    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("create_branch must not be reached in this test");
    }
    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("checkout_branch must not be reached in this test");
    }
    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
        unreachable!("commit_all_if_dirty must not be reached in this test");
    }
    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        unreachable!("push must not be reached in this test");
    }
    fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
        unreachable!("cleanup_worktree must not be reached in this test");
    }
    fn delete_local_branch(&self, _branch: &str) -> Result<()> {
        unreachable!("delete_local_branch must not be reached in this test");
    }
    fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
        unreachable!("delete_remote_branch must not be reached in this test");
    }
}

/// Fake runner that hands out handles which report `try_wait() == true`
/// immediately and on `wait()` return a clean `Code(0)` exit carrying
/// `Some(ParsedOutput::ThreadReplies(vec![]))`. The handle is admitted
/// by cycle 1's Phase 6; cycle 1's Phase 1 has already run by then so
/// it does not see this entry. Cycle 2's Phase 1 polls and reaps it,
/// which is where the stale guard fires (or, post-fix, does not).
struct InstantExitFixRunner {
    next_pid: AtomicU32,
}

impl InstantExitFixRunner {
    fn new() -> Self {
        Self {
            next_pid: AtomicU32::new(24500),
        }
    }
}

#[async_trait]
impl AgentRunner for InstantExitFixRunner {
    fn id(&self) -> &str {
        "instant-exit-fix"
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
        Ok(Box::new(InstantExitFixHandle {
            pid,
            started_at: Utc::now(),
            release,
        }))
    }

    async fn probe(&self) -> Result<ProbeReport> {
        Ok(ProbeReport {
            runner_id: "instant-exit-fix".into(),
            ok: true,
            message: None,
        })
    }
}

struct InstantExitFixHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    release: Option<SlotRelease>,
}

impl Drop for InstantExitFixHandle {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            release();
        }
    }
}

#[async_trait]
impl AgentHandle for InstantExitFixHandle {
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
        Ok(AgentExit {
            exit_status: AgentExitStatus::Code(0),
            final_session_id: Some("session-245-regression".to_string()),
            rate_limit: None,
            parsed_output: Some(ParsedOutput::ThreadReplies(Vec::new())),
        })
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
            default_branch: "main".into(),
            trusted_associations: vec!["OWNER".into()],
            trusted_reviewers: vec![TRUSTED_AUTHOR.into()],
            close_issue_on_completed: false,
            strip_close_keywords_from_design_pr: true,
        },
        agent: AgentConfig {
            runners: vec![RunnerConfig {
                id: "instant-exit-fix".into(),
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

/// Promote the seeded `Idle` issue to `DesignReviewWaiting` with the
/// worktree path / feature name set, plus one prior Succeeded `Design`
/// process_runs row carrying the design PR number so
/// `find_latest_pr_numbers` reports the PR to Collect.
fn seed_design_review_waiting_state(
    db_path: &Path,
    tracker_issue_number: u64,
    worktree_path: &str,
    feature_name: &str,
    pr_number: u64,
) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET state = 'DesignReviewWaiting', \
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

fn issue_id_for(db_path: &Path, tracker_issue_number: u64) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

/// Acceptance for #245: a `DesignReviewWaiting → DesignFixing`
/// transition cycle admits the fix spawn with `registered_state` =
/// post-Persist DB state, so Resolve's stale guard does NOT fire when
/// the agent exits.
///
/// Before the fix, `registered_state = prev.state = DesignReviewWaiting`
/// while `current_state` read at reap was `DesignFixing` — mismatch —
/// → stale, the row landed `Failed + is_stale = true`, and the
/// agent's `parsed_output` was discarded. After the fix,
/// `registered_state = decision.next_state = DesignFixing` matches the
/// reap-time `current_state` and the row lands `Succeeded` with the
/// typed `parsed_output` preserved.
#[tokio::test]
async fn cycle_transition_spawn_admits_with_post_persist_registered_state() -> TestResult {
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
    seed_design_review_waiting_state(
        &db_path,
        ISSUE_NUMBER,
        "/tmp/wt-245",
        "issue-245",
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
        Arc::new(InstantExitFixRunner::new()),
        100,
    )]);
    let pool = Arc::new(tokio::sync::Mutex::new(pool_inner));

    let deps = CycleDeps {
        tracker: Arc::new(StaleGuardTracker),
        issue_repo: Arc::clone(&issue_repo),
        process_run_repo: Arc::clone(&process_run_repo),
        snapshot_repo,
        worktree: Arc::new(PanickingGitWorktree),
        config: Arc::new(build_test_config()),
        pool: Arc::clone(&pool),
        repo_root: Arc::new(tmp.path().to_path_buf()),
    };

    // === Cycle 1 ===
    // Decide fires `decide_design_review_waiting` Row 4 →
    // next_state=DesignFixing, spawn=DesignFix. Persist advances the
    // DB to DesignFixing. Execute admits the spawn with
    // `registered_state = DesignFixing` (per the fix). Cycle 1's
    // Phase 1 has already run by the time Phase 6 admits this entry,
    // so there is nothing to reap this cycle even though the fake
    // handle's `try_wait()` would return `Ok(true)` if it were polled.
    cycle(&deps).await?;

    // Sanity: after cycle 1 there is exactly one Running DesignFix
    // row and the issue is now in `DesignFixing`.
    let after_cycle1 = process_run_repo.list_running()?;
    let fix_row = after_cycle1
        .iter()
        .find(|r| r.kind == ProcessRunKind::DesignFix)
        .ok_or_else(|| anyhow::anyhow!("cycle 1 must admit one DesignFix Running row"))?;
    assert_eq!(fix_row.issue_id, issue_id);
    let admitted_run_id = fix_row.id;
    assert_eq!(
        pool.lock().await.len(),
        1,
        "pool must track the live entry after a successful admission",
    );

    // === Cycle 2 ===
    // Phase 1 calls `try_wait()` on the live handle; it returns true,
    // so `collect_exited` drains the entry. Resolve compares
    // `registered_state` (set inside the pool entry at admission) to
    // `current_state` read from the DB — both should be `DesignFixing`
    // after the fix. Match → `mark_succeeded`. Pre-fix this would have
    // mismatched (`DesignReviewWaiting` vs `DesignFixing`) → `mark_stale`.
    cycle(&deps).await?;

    let conn = Connection::open(&db_path)?;
    let (state, is_stale, error_message, parsed_output_json, session_id): (
        String,
        i64,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = conn.query_row(
        "SELECT state, is_stale, error_message, parsed_output, session_id \
         FROM process_runs WHERE id = ?1",
        params![admitted_run_id],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        },
    )?;

    // The headline regression assertion: the row must NOT have been
    // stale-guarded. A regression that reintroduced the pre-fix
    // behavior would land `Failed` + `is_stale = 1` here.
    assert_eq!(
        state, "Succeeded",
        "DesignFix run admitted during the DesignReviewWaiting → DesignFixing transition \
         must persist as Succeeded after reap; got state={state:?} \
         is_stale={is_stale} error_message={error_message:?}",
    );
    assert_eq!(
        is_stale, 0,
        "Succeeded run must not carry is_stale=true; got is_stale={is_stale} \
         error_message={error_message:?}",
    );
    assert!(
        error_message.is_none(),
        "Succeeded run must not carry a stale-guard error_message; got {error_message:?}",
    );

    // The typed parsed_output the agent surfaced must survive the
    // resolve, since the stale-guard `DROP parsed_output` branch did
    // not fire. Round-trip the persisted JSON through `serde_json`
    // and compare structurally — a substring match like
    // `parsed_json.contains("ThreadReplies")` would pass on
    // accidental serialization changes (or fail on harmless ones), so
    // we go through the actual deserializer the production code uses.
    let parsed_json = parsed_output_json.ok_or_else(|| {
        anyhow::anyhow!(
            "stale guard fall-through would have left parsed_output NULL — got None instead"
        )
    })?;
    let parsed: ParsedOutput = serde_json::from_str(&parsed_json).map_err(|e| {
        anyhow::anyhow!(
            "parsed_output JSON did not round-trip into ParsedOutput: {e} (raw: {parsed_json})"
        )
    })?;
    assert_eq!(
        parsed,
        ParsedOutput::ThreadReplies(Vec::new()),
        "parsed_output must round-trip to ThreadReplies(vec![]); got {parsed:?} (raw JSON: {parsed_json})",
    );

    // final_session_id propagates regardless of stale/success, but
    // pinning it here proves the runner's exit envelope actually
    // reached the persistence layer (rather than being discarded
    // upstream by a different bug).
    assert_eq!(
        session_id.as_deref(),
        Some("session-245-regression"),
        "session_id from AgentExit must be persisted on the Succeeded row",
    );

    Ok(())
}
