//! Integration test for issue #121 — Resolve's post-spawn rate-limit
//! branch.
//!
//! Per `docs/architecture/polling-loop.md`:
//!
//! > Post-spawn detection: `wait()` returns
//! > `AgentExit.rate_limit = Some(...)`. Resolve marks the run
//! > `Failed + is_stale=true`.
//!
//! Per the issue's acceptance criteria:
//!
//! > `tests/claude_code_rate_limit_resolve.rs`: rate-limit exit pattern
//! > を含む `AgentExit` を Resolve に渡し、`Failed + is_stale=true` で
//! > persist されることを確認。
//!
//! The fake-runner shape mirrors `tests/resolve_stale_guard.rs` so the
//! repo + admission + resolve pipeline is exercised end-to-end with a
//! real SQLite. The deviation from the stale-guard test: the registered
//! and current state are equal here, so the only branch that can fire
//! is the rate-limit one. A regression that fell through to the
//! success path or the parse-failure path would land the run in a
//! different terminal column.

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
    ProbeReport, RateLimitHit, RateLimitKind, RunnerUnavailable, Slot, SlotRelease, SpawnError,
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
    rate_limit: Option<RateLimitHit>,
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
            rate_limit: self.exit_program.rate_limit.clone(),
            // Per the architecture doc, rate-limited runs do not flow
            // structured output through Resolve; the `is_stale = true`
            // flag would discard it anyway. Pin `None` here so a
            // regression that propagated stale parsed_output past the
            // rate-limit branch would surface in the asserted column.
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
    pid: Option<i64>,
    session_id: Option<String>,
    parsed_output_json: Option<String>,
    finished_at: Option<String>,
    error_message: Option<String>,
}

fn read_terminal(db_path: &std::path::Path, run_id: i64) -> Result<PersistedTerminal> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, is_stale, pid, session_id, parsed_output, finished_at, error_message \
         FROM process_runs WHERE id = ?1",
        params![run_id],
        |row| {
            Ok(PersistedTerminal {
                state: row.get(0)?,
                is_stale: row.get(1)?,
                pid: row.get(2)?,
                session_id: row.get(3)?,
                parsed_output_json: row.get(4)?,
                finished_at: row.get(5)?,
                error_message: row.get(6)?,
            })
        },
    )?;
    Ok(row)
}

/// Primary verification: a 5-hour-window rate-limit hit lands as
/// `Failed + is_stale = true` with an `error_message` that names the
/// rate-limit kind. The session id propagates so a future `Continue`
/// retry can resume the same conversation even though *this* run was
/// discarded.
#[tokio::test]
async fn five_hour_window_rate_limit_lands_failed_is_stale_true() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(900))?,
            "test setup precondition: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(&db_path, 900)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let exit_program = ExitProgram {
        // Per the architecture doc the agent process may still exit
        // non-zero on a rate-limit hit; the rate_limit signal takes
        // precedence over the exit code in Resolve's branch order.
        // Pinning a non-zero status here proves that ordering.
        exit_status: AgentExitStatus::Code(1),
        final_session_id: Some("session-rate-limit".to_string()),
        rate_limit: Some(RateLimitHit {
            kind: RateLimitKind::FiveHourWindow,
            until: Utc.with_ymd_and_hms(2026, 5, 8, 16, 0, 0).single(),
        }),
    };
    let runner = FakeRunner::new("claude-code", 1, fixed_started_at(), exit_program);
    let runners: Vec<Arc<dyn AgentRunner>> = vec![Arc::new(runner.clone())];

    let action = SpawnAction::Process {
        kind: ProcessRunKind::Design,
        causes: vec![],
        session: SessionMode::New,
    };
    let outcome = admit_spawn(&process_repo, &runners, sample_context(issue_id), action).await?;
    let admitted = match outcome {
        AdmissionOutcome::Admitted(a) => a,
        AdmissionOutcome::Deferred(reason) => {
            return Err(anyhow::anyhow!(
                "expected Admitted, got Deferred({reason:?})"
            ));
        }
    };

    // Drive Resolve with matching states so the stale-guard branch is
    // not the path under test — the rate-limit branch is.
    resolve_exited_run(
        &process_repo,
        admitted.runner.as_ref(),
        admitted.run_id,
        State::Idle,
        State::Idle,
        admitted.handle,
    )
    .await?;

    let terminal = read_terminal(&db_path, admitted.run_id)?;
    assert_eq!(
        terminal.state, "Failed",
        "rate-limit must flip Running -> Failed (per metadata.md)",
    );
    assert_eq!(
        terminal.is_stale, 1,
        "rate-limit must flip is_stale = true so the row is excluded \
         from consecutive_failures accounting",
    );
    assert!(
        terminal.parsed_output_json.is_none(),
        "rate-limited rows must not carry parsed_output (mark_stale clears the column)",
    );
    assert!(
        terminal.pid.is_none(),
        "Resolve clears pid because the process is gone after wait()",
    );
    assert!(
        terminal.finished_at.is_some(),
        "Resolve must stamp finished_at on terminal transitions",
    );

    let error_message = terminal
        .error_message
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("expected error_message to be populated, got NULL"))?;
    assert!(
        error_message.contains("rate limited"),
        "error_message must mention rate-limit (got {error_message:?})",
    );
    assert!(
        error_message.contains("five_hour_window"),
        "error_message must name the rate-limit kind for log routing \
         (got {error_message:?})",
    );

    assert_eq!(
        terminal.session_id.as_deref(),
        Some("session-rate-limit"),
        "Resolve must propagate final_session_id even on rate-limited runs — a \
         future Continue retry needs the authoritative session id",
    );

    use cupola::application::port::process_run_repository::ProcessRunRepository;
    let still_running = process_repo.list_running()?;
    assert!(
        still_running.is_empty(),
        "no Running rows must remain after rate-limit reap; got {} row(s)",
        still_running.len(),
    );
    Ok(())
}

/// Coverage companion: a `RateLimitKind::Other(label)` adapter-supplied
/// name must round-trip into the `error_message` so transient backend
/// labels (e.g. "server_burst_limit" from issue #53922) are visible to
/// log scans without depending on a hard-coded enum projection.
#[tokio::test]
async fn other_rate_limit_kind_label_round_trips_into_error_message() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        issue_repo.insert_idle_if_absent(&ready_record(901))?;
    }
    let issue_id = issue_id_for(&db_path, 901)?;
    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let exit_program = ExitProgram {
        exit_status: AgentExitStatus::Code(0),
        final_session_id: None,
        rate_limit: Some(RateLimitHit {
            kind: RateLimitKind::Other("server_burst_limit".to_string()),
            until: None,
        }),
    };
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

    let terminal = read_terminal(&db_path, admitted.run_id)?;
    let error_message = terminal
        .error_message
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("error_message must be set"))?;
    assert!(
        error_message.contains("server_burst_limit"),
        "Other(label) must round-trip verbatim into error_message (got {error_message:?})",
    );
    Ok(())
}
