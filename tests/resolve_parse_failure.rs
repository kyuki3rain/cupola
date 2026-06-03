//! Integration test for T5.6 — Resolve parse-failure path.
//!
//! Per `docs/tasks.md` (T5.6): "persist `Failed` when structured output
//! parsing fails."
//!
//! Per `docs/architecture/agent-runner.md`: "If the adapter cannot
//! produce a valid typed `ParsedOutput`, Resolve marks the run `Failed`
//! with a parse-related `error_message`. Parse failure is a normal
//! retry-consuming failure; it is not converted into synthetic success
//! output."
//!
//! Per `docs/architecture/polling-loop.md`: "There is no fallback that
//! converts parse failure into synthetic success output: parse failure
//! is an ordinary `Failed` run and consumes retry budget."
//!
//! T5.5 wired the success branch (`AgentExit { exit_status = Code(0),
//! parsed_output = Some(_) }` → `Succeeded`). T5.6 closes the adjacent
//! parse-failure branch only:
//!
//! - clean exit (`AgentExit::exit_status.success() == true`)
//! - `parsed_output == None` (the adapter could not produce a typed
//!   value)
//! - `rate_limit == None` (rate-limit signals are still owned by a
//!   later slice)
//!
//! On that branch, Resolve must flip the `process_runs` row to
//! `state = Failed` with a parse-related `error_message`, leave
//! `parsed_output` NULL, clear `pid`, stamp `finished_at`, and (per
//! `docs/architecture/metadata.md`) leave `is_stale = false` — the
//! stale guard is T5.7's territory.
//!
//! Out of scope:
//! - non-zero exit handling (still owned by a later slice; the
//!   resolver continues to refuse rather than re-route)
//! - post-spawn rate-limit handling (`AgentExit.rate_limit = Some(_)`)
//! - the stale guard (`registered_state != current_state`)
//!
//! The fake runner inlined here mirrors `tests/resolve_success.rs` but
//! is tuned to deliver a typed `AgentExit` whose `parsed_output` is
//! `None` on a clean exit. Keeping the double inline matches the
//! convention T5.2/T5.3/T5.5 established: extract only when a third
//! reuse site appears.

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
    ParsedOutput, ProbeReport, RunnerUnavailable, Slot, SlotRelease, SpawnError,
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
    parsed_output: Option<ParsedOutput>,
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
            parsed_output: self.exit_program.parsed_output.clone(),
        })
    }
}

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

/// Mirrors `tests/resolve_success.rs::PersistedTerminal` so the
/// assertions read the same column projection regardless of which
/// terminal branch the resolver took. Sharing a definition across the
/// two test files would force a `mod common` resolver-helpers module
/// before a third caller exists, so this is duplicated deliberately
/// per the existing convention.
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

/// Primary T5.6 verification. After admission produces a Running row +
/// live handle, when the agent exits cleanly but the adapter could not
/// surface a typed `ParsedOutput`, Resolve must:
///
/// 1. observe the exit through `wait()`,
/// 2. UPDATE the row to `state = Failed`,
/// 3. write a parse-related `error_message`,
/// 4. leave `parsed_output` NULL (no synthetic success output),
/// 5. clear `pid` (the OS PID is gone after exit),
/// 6. record `finished_at`,
/// 7. leave `is_stale = false` (stale guard is T5.7's territory).
///
/// Asserting on `error_message` substring (rather than exact text) keeps
/// the test resilient to phrasing tweaks while still pinning the
/// observable signal: a regression that swallowed parse failure into a
/// silent `Succeeded` would leave `error_message` NULL and fail the
/// `.is_some()` check; a regression that mislabelled the failure (e.g.
/// "non-zero exit") would fail the substring check.
#[tokio::test]
async fn resolve_persists_failed_with_error_message_when_parse_fails() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(606))?,
            "test setup precondition: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(&db_path, 606)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // Wire the fake runner so `wait()` returns a clean exit with
    // `parsed_output = None` — the exact envelope the parse-failure
    // branch must observe.
    let exit_program = ExitProgram {
        exit_status: AgentExitStatus::Code(0),
        final_session_id: Some("session-final-parse-fail".to_string()),
        parsed_output: None,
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

    // Drive Resolve. The parse-failure branch must persist a terminal
    // `Failed` row rather than propagating an `Err`. T5.7 added the
    // `(registered_state, current_state)` pair the stale guard
    // compares — passing matching `Idle` values keeps this test on
    // the parse-failure branch.
    resolve_exited_run(
        &process_repo,
        admitted.runner.as_ref(),
        admitted.run_id,
        State::Idle,
        State::Idle,
        admitted.handle,
    )
    .await?;

    // (1)–(7) — assert through the persisted columns directly.
    let terminal = read_terminal(&db_path, admitted.run_id)?;
    assert_eq!(
        terminal.state, "Failed",
        "Resolve must flip Running -> Failed when the adapter surfaces no ParsedOutput",
    );
    assert_eq!(
        terminal.is_stale, 0,
        "stale guard belongs to T5.7; parse-failure runs must not be marked stale",
    );
    assert!(
        terminal.pid.is_none(),
        "Resolve clears pid because the process is gone after wait()",
    );
    assert!(
        terminal.finished_at.is_some(),
        "Resolve must stamp finished_at on terminal transitions",
    );
    assert!(
        terminal.parsed_output_json.is_none(),
        "parse failure must leave parsed_output NULL — no synthetic success output",
    );
    let error_message = terminal
        .error_message
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("expected error_message to be populated, got NULL"))?;
    assert!(
        error_message.to_lowercase().contains("pars"),
        "error_message must mention parse failure (got {error_message:?})",
    );
    assert_eq!(
        terminal.session_id.as_deref(),
        Some("session-final-parse-fail"),
        "Resolve must persist final_session_id on parse failure too — a future \
         Continue retry needs the authoritative session id even when the prior \
         run could not be parsed",
    );

    // After Resolve flipped the row terminal it must drop out of the
    // `list_running` projection. A regression that wrote `error_message`
    // without flipping `state` would still appear in `list_running` and
    // be re-reaped on the next Resolve cycle.
    use cupola::application::port::process_run_repository::ProcessRunRepository;
    let still_running = process_repo.list_running()?;
    assert!(
        still_running.is_empty(),
        "no Running rows must remain after one resolved spawn; got {} row(s)",
        still_running.len(),
    );

    Ok(())
}
