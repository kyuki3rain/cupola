//! Integration test for T5.7 — Resolve stale guard.
//!
//! Per `docs/tasks.md` (T5.7): "discard output when `registered_state !=
//! current_state`."
//!
//! Per `docs/architecture/polling-loop.md` Phase 1 pseudocode:
//!
//! ```text
//! for entry in spawn_pool.collect_exited():
//!     if entry.registered_state != DB.read_issue_state(entry.issue_id):
//!         mark run failed + is_stale=true + error_message, drop parsed_output
//!         continue
//! ```
//!
//! Per `docs/architecture/polling-loop.md` "Stale guard": "When a run is
//! stale, its output must not affect workflow retry logic or
//! post-processing decisions. Resolve therefore discards `parsed_output`
//! for stale runs."
//!
//! Per `docs/architecture/metadata.md`:
//!
//! - `is_stale`: `SET true | Resolve | registered_state != current_state at reap`
//! - `parsed_output`: `SET None | Resolve | failed exit, parse failure, or stale guard`
//! - `error_message`: `SET | Resolve | row flips to terminal Failed (... or stale guard)`
//!
//! T5.5 wired the success branch and T5.6 wired the parse-failure branch;
//! both pin `is_stale = false` on their primary verifications. T5.7 closes
//! the stale guard branch:
//!
//! - the agent exits with whatever envelope (here we deliberately surface
//!   a typed `parsed_output` to prove it gets DROPPED, not persisted)
//! - the issue's `state` column has changed since admission
//! - Resolve must flip the row to `Failed` + `is_stale = true`, leave
//!   `parsed_output = NULL`, write a stale-related `error_message`, clear
//!   `pid`, stamp `finished_at`, and propagate `final_session_id`
//!
//! Out of scope:
//! - the production wiring that reads current state from the DB inside
//!   the polling loop (the resolver's caller passes both states for now)
//! - non-zero exit handling (still owned by a later slice)
//! - post-spawn rate-limit handling (`AgentExit.rate_limit = Some(_)`,
//!   which separately writes `is_stale = true` through the rate-limit
//!   slice's own surface)
//!
//! The fake runner inlined here mirrors `tests/resolve_success.rs` /
//! `tests/resolve_parse_failure.rs`. Keeping the double inline matches
//! the convention T5.2/T5.3/T5.5/T5.6 established: extract only when a
//! third reuse site appears.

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
/// terminal branch the resolver took.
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

/// Primary T5.7 verification. After admission produces a Running row +
/// live handle, when the issue's persisted `state` has changed between
/// admission (`registered_state`) and reap (`current_state`), Resolve
/// must:
///
/// 1. observe the exit through `wait()`,
/// 2. UPDATE the row to `state = Failed`,
/// 3. flip `is_stale = true` (excluded from retry accounting),
/// 4. DROP the parsed_output the agent surfaced — leave the column NULL,
/// 5. write a stale-related `error_message`,
/// 6. clear `pid`,
/// 7. record `finished_at`,
/// 8. propagate `final_session_id` so a future Continue retry can resume
///    the session even though this run was discarded.
///
/// The deliberate-discard assertion (4) is what proves the stale guard
/// runs *before* the success branch: a regression that fell through to
/// `mark_succeeded` would leave the typed `PrDraft` payload visible.
#[tokio::test]
async fn resolve_drops_output_when_registered_state_differs_from_current_state() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(707))?,
            "test setup precondition: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(&db_path, 707)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // The runner deliberately surfaces a typed parsed_output on a clean
    // exit. If the stale guard mistakenly fell through to the success
    // branch, this PrDraft would land in the `parsed_output` column and
    // (4) would fail.
    let parsed = ParsedOutput::PrDraft {
        pr_title: "Stale-output that must be discarded".to_string(),
        pr_body: "If this body lands in parsed_output the stale guard fell through".to_string(),
    };
    let exit_program = ExitProgram {
        exit_status: AgentExitStatus::Code(0),
        final_session_id: Some("session-final-stale".to_string()),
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

    // The row was admitted while the issue sat in `Idle`. Simulate the
    // workflow advancing (or being paused) between admission and reap by
    // mutating Issue.state directly. Production wires this through
    // Persist; the test does not need that surface to exercise the guard.
    {
        let conn = Connection::open(&db_path)?;
        conn.execute(
            "UPDATE issues SET state = ?1 WHERE id = ?2",
            params![State::Paused.as_str(), issue_id],
        )?;
    }

    // Drive Resolve with the mismatched state pair the production
    // polling loop will hand it once T5.7's wiring lands.
    resolve_exited_run(
        &process_repo,
        admitted.runner.as_ref(),
        admitted.run_id,
        State::Idle,
        State::Paused,
        admitted.handle,
    )
    .await?;

    // (1)–(8) — assert through the persisted columns directly.
    let terminal = read_terminal(&db_path, admitted.run_id)?;
    assert_eq!(
        terminal.state, "Failed",
        "stale guard must flip Running -> Failed (per metadata.md error_message owners)",
    );
    assert_eq!(
        terminal.is_stale, 1,
        "stale guard must flip is_stale = true so the row is excluded from \
         consecutive_failures accounting",
    );
    assert!(
        terminal.parsed_output_json.is_none(),
        "stale guard must DROP parsed_output even though the agent surfaced one — \
         a regression that fell through to mark_succeeded would land the PrDraft here",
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
        error_message.to_lowercase().contains("stale"),
        "error_message must mention the stale guard (got {error_message:?})",
    );
    assert_eq!(
        terminal.session_id.as_deref(),
        Some("session-final-stale"),
        "Resolve must propagate final_session_id even on stale runs — a future \
         Continue retry needs the authoritative session id",
    );

    // After Resolve flipped the row terminal it must drop out of the
    // `list_running` projection.
    use cupola::application::port::process_run_repository::ProcessRunRepository;
    let still_running = process_repo.list_running()?;
    assert!(
        still_running.is_empty(),
        "no Running rows must remain after one resolved spawn; got {} row(s)",
        still_running.len(),
    );

    Ok(())
}
