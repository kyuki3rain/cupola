//! Integration test for issue #121 — Resolve's non-zero-exit branch.
//!
//! Per `docs/architecture/polling-loop.md`:
//!
//! > if exit failed: mark run failed + error_message
//!
//! Per the issue's acceptance criteria:
//!
//! > `tests/claude_code_nonzero_exit.rs`: non-zero exit を Resolve に
//! > 渡し、`Failed` で persist されることを確認。
//!
//! Distinct from the rate-limit branch (`is_stale = true`) and the
//! parse-failure branch (clean exit with `parsed_output = None`):
//! non-zero exit lands `Failed + is_stale = false`, so the run
//! consumes retry budget. The session id still propagates so a future
//! `Continue` retry can resume the same conversation if one was
//! emitted.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::port::agent_runner::{
    AgentExit, AgentExitStatus, AgentHandle, AgentRequest, AgentRunner, InputBundle, KillSignal,
    ProbeReport, RunnerUnavailable, Slot, SlotRelease, SpawnError,
};
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::resolve::resolve_exited_run;
use cupola::application::spawn_pool::{AdmissionContext, AdmissionOutcome, admit_spawn};
use cupola::domain::decision::SpawnAction;
use cupola::domain::process_run::ProcessRunKind;
use cupola::domain::session::SessionMode;
use cupola::domain::state::State;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

#[derive(Clone)]
struct ExitProgram {
    exit_status: AgentExitStatus,
    final_session_id: Option<String>,
}

struct FakeRunnerInner {
    id: String,
    cap: usize,
    active: AtomicUsize,
    started_at: DateTime<Utc>,
    next_pid: AtomicU32,
    exit_program: ExitProgram,
}

#[derive(Clone)]
struct FakeRunner(Arc<FakeRunnerInner>);

impl FakeRunner {
    fn new(id: &str, cap: usize, started_at: DateTime<Utc>, exit_program: ExitProgram) -> Self {
        Self(Arc::new(FakeRunnerInner {
            id: id.to_string(),
            cap,
            active: AtomicUsize::new(0),
            started_at,
            next_pid: AtomicU32::new(7000),
            exit_program,
        }))
    }
}

#[async_trait]
impl AgentRunner for FakeRunner {
    fn id(&self) -> &str {
        &self.0.id
    }

    fn try_acquire_slot(&self) -> std::result::Result<Slot, RunnerUnavailable> {
        let mut current = self.0.active.load(Ordering::SeqCst);
        loop {
            if current >= self.0.cap {
                return Err(RunnerUnavailable::AtConcurrencyLimit);
            }
            match self.0.active.compare_exchange(
                current,
                current + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => break,
                Err(actual) => current = actual,
            }
        }
        let inner = Arc::clone(&self.0);
        let release: SlotRelease = Box::new(move || {
            inner.active.fetch_sub(1, Ordering::SeqCst);
        });
        Ok(Slot::for_runner_with_release(self, release))
    }

    async fn spawn(
        &self,
        mut slot: Slot,
        _req: AgentRequest,
    ) -> std::result::Result<Box<dyn AgentHandle>, SpawnError> {
        if slot.runner_id() != self.0.id {
            return Err(SpawnError::Other(anyhow::anyhow!(
                "fake runner {} got a slot stamped for {}",
                self.0.id,
                slot.runner_id(),
            )));
        }
        let release = slot.take_release();
        let pid = self.0.next_pid.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(FakeHandle {
            pid,
            started_at: self.0.started_at,
            release,
            exit_program: self.0.exit_program.clone(),
        }))
    }

    async fn probe(&self) -> Result<ProbeReport> {
        Ok(ProbeReport {
            runner_id: self.0.id.clone(),
            ok: true,
            message: None,
        })
    }
}

struct FakeHandle {
    pid: u32,
    started_at: DateTime<Utc>,
    release: Option<SlotRelease>,
    exit_program: ExitProgram,
}

impl Drop for FakeHandle {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            release();
        }
    }
}

#[async_trait]
impl AgentHandle for FakeHandle {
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
            exit_status: self.exit_program.exit_status,
            final_session_id: self.exit_program.final_session_id.clone(),
            rate_limit: None,
            // Non-zero exit short-circuits before the parse-failure /
            // success branches, so parsed_output is irrelevant here.
            // Pin `None` so a regression that reordered the branches
            // could not silently land a partial parse on a Failed row.
            parsed_output: None,
        })
    }
}

#[allow(clippy::expect_used, clippy::unwrap_used)]
fn fixed_started_at() -> DateTime<Utc> {
    match Utc.with_ymd_and_hms(2026, 1, 2, 3, 4, 5) {
        chrono::offset::LocalResult::Single(ts) => ts,
        _ => panic!("static fixed_started_at must round-trip"),
    }
}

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

fn issue_id_for(db_path: &std::path::Path, tracker_issue_number: u64) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let id = conn.query_row(
        "SELECT id FROM issues WHERE tracker_issue_number = ?1",
        params![i64::try_from(tracker_issue_number)?],
        |row| row.get::<_, i64>(0),
    )?;
    Ok(id)
}

fn sample_inputs() -> InputBundle {
    let mut files = BTreeMap::new();
    files.insert(PathBuf::from("issue.md"), b"# issue body".to_vec());
    InputBundle { files }
}

fn sample_context(issue_id: i64) -> AdmissionContext {
    AdmissionContext {
        issue_id,
        worktree: PathBuf::from("/tmp/cupola-fake-worktree"),
        language: "en".to_string(),
        model: Some("claude-sonnet-4-6".to_string()),
        inputs: sample_inputs(),
        feature_name: None,
    }
}

struct PersistedTerminal {
    state: String,
    is_stale: i64,
    parsed_output_json: Option<String>,
    error_message: Option<String>,
    session_id: Option<String>,
}

fn read_terminal(db_path: &std::path::Path, run_id: i64) -> Result<PersistedTerminal> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, is_stale, parsed_output, error_message, session_id \
         FROM process_runs WHERE id = ?1",
        params![run_id],
        |row| {
            Ok(PersistedTerminal {
                state: row.get(0)?,
                is_stale: row.get(1)?,
                parsed_output_json: row.get(2)?,
                error_message: row.get(3)?,
                session_id: row.get(4)?,
            })
        },
    )?;
    Ok(row)
}

async fn drive_resolve(
    db_path: &std::path::Path,
    issue_number: u64,
    exit_program: ExitProgram,
) -> Result<i64> {
    {
        let conn = bootstrap(db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        issue_repo.insert_idle_if_absent(&ready_record(issue_number))?;
    }
    let issue_id = issue_id_for(db_path, issue_number)?;
    let conn = bootstrap(db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let runner = FakeRunner::new("claude-code", 1, fixed_started_at(), exit_program);
    let runners: Vec<Arc<dyn AgentRunner>> = vec![Arc::new(runner)];
    let outcome = admit_spawn(
        &process_repo,
        &runners,
        sample_context(issue_id),
        SpawnAction::Process {
            kind: ProcessRunKind::Design,
            causes: vec![],
            session: SessionMode::New,
        },
    )
    .await?;
    let admitted = match outcome {
        AdmissionOutcome::Admitted(a) => a,
        AdmissionOutcome::Deferred(reason) => {
            return Err(anyhow::anyhow!("expected Admitted, got {reason:?}"));
        }
    };
    resolve_exited_run(
        &process_repo,
        admitted.runner.as_ref(),
        admitted.run_id,
        State::Idle,
        State::Idle,
        admitted.handle,
    )
    .await?;
    Ok(admitted.run_id)
}

/// Primary verification: an `AgentExit` carrying `Code(2)` lands as
/// `Failed + is_stale = false` with an error_message that names both
/// the substring (`non-zero exit:`) and the observed status (`code=2`).
/// The session id propagates intact for any future Continue retry.
#[tokio::test]
async fn nonzero_exit_code_lands_failed_is_stale_false() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let exit_program = ExitProgram {
        exit_status: AgentExitStatus::Code(2),
        final_session_id: Some("session-failed".to_string()),
    };
    let run_id = drive_resolve(&db_path, 902, exit_program).await?;
    let terminal = read_terminal(&db_path, run_id)?;

    assert_eq!(terminal.state, "Failed");
    assert_eq!(
        terminal.is_stale, 0,
        "non-zero exit consumes retry budget — is_stale must remain false",
    );
    assert!(
        terminal.parsed_output_json.is_none(),
        "Failed rows must not carry parsed_output (mark_failed explicitly clears it)",
    );

    let error_message = terminal
        .error_message
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("error_message must be set on Failed rows"))?;
    assert!(
        error_message.contains("non-zero exit:"),
        "error_message must carry the substring `non-zero exit:` so log scans \
         can route on it (got {error_message:?})",
    );
    assert!(
        error_message.contains("code=2"),
        "error_message must name the observed exit code (got {error_message:?})",
    );

    assert_eq!(
        terminal.session_id.as_deref(),
        Some("session-failed"),
        "session_id propagation lets a future Continue retry resume the conversation",
    );
    Ok(())
}

/// On Unix, a signal-terminated child surfaces as
/// `AgentExitStatus::Signal(N)`; the error_message must distinguish
/// that from a normal exit code so an operator can tell SIGTERM-on-
/// shutdown apart from a child that exited 15 on its own.
#[cfg(unix)]
#[tokio::test]
async fn signal_termination_names_signal_in_error_message() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let exit_program = ExitProgram {
        exit_status: AgentExitStatus::Signal(15), // SIGTERM
        final_session_id: None,
    };
    let run_id = drive_resolve(&db_path, 903, exit_program).await?;
    let terminal = read_terminal(&db_path, run_id)?;

    assert_eq!(terminal.state, "Failed");
    let error_message = terminal
        .error_message
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("error_message must be set"))?;
    assert!(
        error_message.contains("signal=15"),
        "error_message must name the signal number, not just exit code (got {error_message:?})",
    );
    Ok(())
}
