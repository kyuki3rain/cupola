//! Integration test for T5.5 — Resolve success path.
//!
//! Per `docs/tasks.md` (T5.5): "reap one successful process and persist
//! `Succeeded + parsed_output`."
//!
//! T5.4 admits a `SpawnAction::Process` and inserts the `Running` row
//! plus returns the live `AgentHandle`. T5.5 closes the loop on the
//! success branch only:
//!
//! 1. await the handle's `wait()` to observe the agent exit;
//! 2. on a clean `Code(0)` exit with a parsed structured output, flip the
//!    `process_runs` row to `state = Succeeded` and persist
//!    `parsed_output`, `pid = NULL`, `finished_at`, and (when the adapter
//!    surfaces one) the authoritative `final_session_id`.
//!
//! Out of scope here, lining up with neighbouring slices in
//! `docs/tasks.md`:
//!
//! - T5.6 — parse-failure path (mark `Failed` with a parse-related
//!   `error_message`).
//! - T5.7 — stale guard (`registered_state != current_state`).
//! - non-zero exit handling and post-spawn rate-limit
//!   (`AgentExit.rate_limit`) still defer to later slices.
//!
//! The fake runner inlined here is structurally similar to the one in
//! `tests/spawn_admission.rs` but tuned to deliver a typed `AgentExit`
//! whose `parsed_output` and `final_session_id` the resolver must
//! propagate intact. Keeping it inline matches the convention T5.2/T5.3
//! established: extract only when a third reuse site appears.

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

/// Fixed exit envelope the inline fake runner returns from `wait()`.
/// Stored on the inner state so the test can vary it per `FakeRunner`
/// without sharing mutable state across tests.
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

/// Read the columns Resolve writes on success directly through SQL so
/// the assertion does not depend on a query helper that lives in a
/// later slice. `parsed_output` round-trips as JSON; the test caller
/// decodes it into the typed enum to assert the exact variant payload.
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

/// Primary T5.5 verification. After admission produces a Running row +
/// live handle, Resolve must:
///
/// 1. await the handle and observe the success exit,
/// 2. UPDATE the row to `state = Succeeded`,
/// 3. persist `parsed_output` as JSON matching the variant the adapter
///    surfaced,
/// 4. clear `pid` (the OS PID is gone after exit),
/// 5. record `finished_at`,
/// 6. write the `final_session_id` the adapter observed at exit time.
///
/// Asserting the JSON round-trip on `parsed_output` (as opposed to just
/// "non-null") is what proves Resolve persisted the actual variant the
/// runner produced — a regression that wrote the wrong variant or a
/// stub `Empty` would fail decode equality but slip past a non-null
/// check.
#[tokio::test]
async fn resolve_persists_succeeded_with_parsed_output_and_session_id() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(404))?,
            "test setup precondition: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(&db_path, 404)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // Wire the fake runner so `wait()` returns the exact (success,
    // parsed-output, session-id) envelope T5.5 must persist.
    let parsed = ParsedOutput::PrDraft {
        pr_title: "Add resolve success path".to_string(),
        pr_body: "Closes T5.5".to_string(),
    };
    let exit_program = ExitProgram {
        exit_status: AgentExitStatus::Code(0),
        final_session_id: Some("session-final-abc".to_string()),
        parsed_output: Some(parsed.clone()),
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

    // Drive Resolve's success path. The function is intentionally
    // narrow at T5.5: caller hands over the live handle and the
    // resolver awaits the exit + persists the terminal row. T5.7
    // added the `(registered_state, current_state)` pair the stale
    // guard compares — passing matching `Idle` values keeps this
    // test on the success branch.
    resolve_exited_run(
        &process_repo,
        admitted.runner.as_ref(),
        admitted.run_id,
        State::Idle,
        State::Idle,
        admitted.handle,
    )
    .await?;

    // (1)–(6) — assert through the persisted columns directly.
    let terminal = read_terminal(&db_path, admitted.run_id)?;
    assert_eq!(
        terminal.state, "Succeeded",
        "Resolve must flip Running -> Succeeded on a clean exit",
    );
    assert_eq!(
        terminal.is_stale, 0,
        "stale guard belongs to T5.7; success-path runs must not be marked stale",
    );
    assert!(
        terminal.pid.is_none(),
        "Resolve clears pid because the process is gone after wait()",
    );
    assert_eq!(
        terminal.session_id.as_deref(),
        Some("session-final-abc"),
        "Resolve must persist the authoritative final_session_id from AgentExit",
    );
    assert!(
        terminal.finished_at.is_some(),
        "Resolve must stamp finished_at on terminal transitions",
    );
    assert!(
        terminal.error_message.is_none(),
        "success path leaves error_message NULL",
    );
    let parsed_persisted: ParsedOutput = serde_json::from_str(
        terminal
            .parsed_output_json
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("expected parsed_output JSON, got NULL"))?,
    )?;
    assert_eq!(
        parsed_persisted, parsed,
        "Resolve must persist the exact ParsedOutput variant the adapter surfaced",
    );

    // After Resolve flipped the row terminal it must drop out of the
    // `list_running` projection. A regression that silently skipped the
    // UPDATE would leave the row Running and slip past the column-level
    // assertions if `mark_succeeded` happened to also INSERT.
    use cupola::application::port::process_run_repository::ProcessRunRepository;
    let still_running = process_repo.list_running()?;
    assert!(
        still_running.is_empty(),
        "no Running rows must remain after one resolved spawn; got {} row(s)",
        still_running.len(),
    );

    Ok(())
}

/// `final_session_id = None` must leave any prior `session_id` column
/// untouched rather than overwriting with NULL. Per
/// `docs/architecture/metadata.md` Resolve only "SET / overwrite"s
/// when the backend surfaces an authoritative final id; otherwise the
/// existing column stays as written by Execute (or as the schema
/// default). T5.5 has no Execute write surface for `session_id` yet,
/// so the row's prior value is the SQL default — but we still pin the
/// COALESCE-style behaviour now so a future Execute slice that writes
/// at spawn-time is not retroactively broken by a regression here.
#[tokio::test]
async fn resolve_leaves_session_id_untouched_when_exit_carries_none() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(505))?);
    }
    let issue_id = issue_id_for(&db_path, 505)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let parsed = ParsedOutput::Empty;
    let exit_program = ExitProgram {
        exit_status: AgentExitStatus::Code(0),
        final_session_id: None,
        parsed_output: Some(parsed.clone()),
    };
    let runner = FakeRunner::new("claude-code", 1, fixed_started_at(), exit_program);
    let runners: Vec<Arc<dyn AgentRunner>> = vec![Arc::new(runner.clone())];

    let action = SpawnAction::Process {
        kind: ProcessRunKind::Impl,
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

    // Stamp the column with a sentinel through raw SQL to simulate a
    // future Execute slice that writes session_id immediately after
    // spawn. Resolve's job is to leave it alone when the exit carries
    // no authoritative final id.
    {
        let conn = Connection::open(&db_path)?;
        conn.execute(
            "UPDATE process_runs SET session_id = ?1 WHERE id = ?2",
            params!["session-pre-resolve", admitted.run_id],
        )?;
    }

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
    assert_eq!(terminal.state, "Succeeded");
    assert_eq!(
        terminal.session_id.as_deref(),
        Some("session-pre-resolve"),
        "Resolve must preserve a pre-existing session_id when AgentExit \
         carries no final_session_id",
    );
    let parsed_persisted: ParsedOutput = serde_json::from_str(
        terminal
            .parsed_output_json
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("expected parsed_output JSON, got NULL"))?,
    )?;
    assert_eq!(parsed_persisted, parsed);

    Ok(())
}
