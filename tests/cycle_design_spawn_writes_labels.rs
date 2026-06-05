//! Integration test for issue #175 — full-cycle path from Discover's
//! frozen labels to the `Labels:` section in the agent's `issue.md`.
//!
//! The test seeds one `Idle` row through `IssueRepository::insert_idle_if_absent`
//! (production write path — labels round-trip through
//! `frozen_issue_labels_json`) and promotes it to `DesignRunning` via
//! `apply_persist_writes` so the next `cycle()` admits a fresh `Design`
//! spawn (Row 8 of the DesignRunning table: no design `process_runs`
//! row yet → emit `SpawnAction::Process { Design, [], New }`).
//!
//! The `cycle` wiring then builds the `InputBundle`. A
//! `CapturingRunner` records that bundle so the test can assert
//! directly on the bytes of `issue.md`. The runner adapter is the
//! layer that materialises the bundle to
//! `{worktree}/.cupola/inputs/`; the cycle dispatcher's contract is to
//! *produce* the bundle with the correct contents, which is what's
//! pinned here. Disk materialisation is covered separately by the
//! Claude Code runner adapter's tests.
//!
//! A regression that dropped the `Labels:` section from the bundle
//! would surface as an `issue.md` whose body matches the pre-#175
//! `# {title}\n\n{body}\n` shape, with no `Labels:` header.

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
use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal,
    ProbeReport, RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::git_worktree::GitWorktree;
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::application::port::tracker::Tracker;
use cupola::application::spawn_pool::{ConfiguredRunner, RunnerPool};
use cupola::domain::process_run::ProcessRunKind;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, READY_LABEL, TrustOutcome,
};

type TestResult = Result<()>;

const ISSUE_NUMBER: u64 = 9175;
const LABEL_BUG: &str = "bug";
const LABEL_HELP_WANTED: &str = "help wanted";

struct TrustedTracker;

#[async_trait]
impl Tracker for TrustedTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        Ok(vec![OpenIssueRecord {
            issue_number: ISSUE_NUMBER,
            title: "Discover seeds this title".to_string(),
            body: "Discover seeds this body".to_string(),
            labels: vec![
                READY_LABEL.to_string(),
                LABEL_BUG.to_string(),
                LABEL_HELP_WANTED.to_string(),
            ],
            weight: Some(TaskWeight::Medium),
            has_ready_label: true,
        }])
    }

    async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
        Ok(TrustOutcome::Trusted)
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        unreachable!("create_or_find_pr must not fire this cycle");
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        Ok(())
    }
}

struct PermissiveGitWorktree;

impl GitWorktree for PermissiveGitWorktree {
    fn fetch(&self) -> Result<()> {
        Ok(())
    }
    fn merge(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        Ok(())
    }
    fn create_worktree(&self, _path: &Path, _branch: &str, _start_point: &str) -> Result<()> {
        Ok(())
    }
    fn create_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        Ok(())
    }
    fn checkout_branch(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        Ok(())
    }
    fn commit_all_if_dirty(&self, _worktree_path: &Path, _message: &str) -> Result<()> {
        Ok(())
    }
    fn push(&self, _worktree_path: &Path, _branch: &str) -> Result<()> {
        Ok(())
    }
    fn cleanup_worktree(&self, _path: &Path) -> Result<()> {
        Ok(())
    }
    fn delete_local_branch(&self, _branch: &str) -> Result<()> {
        Ok(())
    }
    fn delete_remote_branch(&self, _branch: &str) -> Result<()> {
        Ok(())
    }
}

/// Fake runner that captures the [`InputBundle`] passed to `spawn` so
/// the test can assert directly on `issue.md`'s bytes.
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

fn build_test_config() -> Config {
    Config {
        language: "en".into(),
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
            trusted_reviewers: vec![],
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

/// Pin worktree_path on the seeded issue and flip it to
/// `DesignRunning`. Row 8 of the DesignRunning table (no design
/// `process_runs` row yet) emits `SpawnAction::Process { Design, [],
/// New }` so cycle's `build_inputs_for_spawn` is exercised this turn.
fn promote_to_design_running(
    db_path: &Path,
    tracker_issue_number: u64,
    worktree_path: &str,
) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET state = 'DesignRunning', worktree_path = ?2 \
         WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?, worktree_path,],
    )?;
    Ok(())
}

#[tokio::test]
async fn design_spawn_bundle_includes_labels_section_built_from_frozen_labels() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let issue_repo: Arc<dyn IssueRepository> = Arc::new(SqliteIssueRepository::new(conn));
    assert!(
        issue_repo.insert_idle_if_absent(&OpenIssueRecord {
            issue_number: ISSUE_NUMBER,
            title: "Discover seeds this title".to_string(),
            body: "Discover seeds this body".to_string(),
            labels: vec![
                READY_LABEL.to_string(),
                LABEL_BUG.to_string(),
                LABEL_HELP_WANTED.to_string(),
            ],
            weight: Some(TaskWeight::Medium),
            has_ready_label: true,
        })?,
        "test setup precondition: Discover must seed a fresh Idle row",
    );
    promote_to_design_running(&db_path, ISSUE_NUMBER, "/tmp/wt-175")?;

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

    let deps = CycleDeps {
        tracker: Arc::new(TrustedTracker) as Arc<dyn Tracker>,
        issue_repo: Arc::clone(&issue_repo),
        process_run_repo: Arc::clone(&process_run_repo),
        snapshot_repo,
        worktree: Arc::new(PermissiveGitWorktree),
        config: Arc::new(build_test_config()),
        pool: Arc::clone(&pool),
        repo_root: Arc::new(tmp.path().to_path_buf()),
    };
    cycle(&deps).await?;

    // Pre-condition: the cycle must have admitted one `Design` row.
    // If this fails the bundle assertion would be testing nothing.
    let running = process_run_repo.list_running()?;
    let design_row = running
        .iter()
        .find(|r| r.kind == ProcessRunKind::Design)
        .ok_or_else(|| anyhow::anyhow!("cycle must admit one Design Running row"))?;
    let _ = design_row;

    let bundle = captured
        .lock()
        .map_err(|_| anyhow::anyhow!("captured bundle mutex poisoned"))?
        .clone()
        .ok_or_else(|| anyhow::anyhow!("CapturingRunner must have observed one spawn"))?;

    let issue_md_bytes = bundle
        .files
        .get(Path::new("issue.md"))
        .ok_or_else(|| anyhow::anyhow!("InputBundle must carry `issue.md` for a Design spawn"))?;
    let issue_md = std::str::from_utf8(issue_md_bytes)
        .map_err(|e| anyhow::anyhow!("issue.md must be valid UTF-8: {e}"))?;

    // Title and body from Discover round-trip into the rendered file.
    assert!(
        issue_md.starts_with("# Discover seeds this title\n\n"),
        "issue.md must lead with the H1 title; got:\n{issue_md}",
    );
    assert!(
        issue_md.contains("Discover seeds this body"),
        "issue.md must carry the frozen body; got:\n{issue_md}",
    );

    // The load-bearing assertion: the Labels section is built from
    // the frozen labels Discover wrote (minus no filtering — every
    // label round-trips, including the canonical `agent:ready`).
    assert!(
        issue_md.contains("Labels:\n"),
        "Design spawn must carry the `Labels:` header; got:\n{issue_md}",
    );
    assert!(
        issue_md.contains(&format!("- {LABEL_BUG}\n")),
        "Labels section must list `bug` as a bullet; got:\n{issue_md}",
    );
    assert!(
        issue_md.contains(&format!("- {LABEL_HELP_WANTED}\n")),
        "Labels section must list `help wanted` as a bullet; got:\n{issue_md}",
    );
    assert!(
        issue_md.contains(&format!("- {READY_LABEL}\n")),
        "Labels section must round-trip every Discover label, including `{READY_LABEL}`; got:\n{issue_md}",
    );

    Ok(())
}
