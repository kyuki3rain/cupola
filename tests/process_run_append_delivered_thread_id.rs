//! Integration test for T7.5 — Per-thread eager persistence.
//!
//! Primary verification per `docs/tasks.md` (T7.5) and the issue body:
//! `Integration` crash-window simulation around reply progression.
//!
//! The metadata spec (`docs/architecture/metadata.md`) names this an
//! "Immediate Execute-owned write": after each successful
//! `ReplyAndResolveThread` the matching `thread_id` must be APPENDed to
//! `ProcessRun.delivered_thread_ids` *before the next thread is
//! attempted*. The point is recoverable progress — if the daemon crashes
//! after replying to thread A but before thread B, the next cycle must
//! see `delivered_thread_ids = ["A"]` so it can skip A and only retry B,
//! rather than re-replying to A and producing duplicate GitHub comments.
//!
//! This slice introduces the storage primitive that makes that
//! recoverable. The future Execute-side wiring that calls
//! `append_delivered_thread_id` after each successful
//! `Tracker::reply_and_resolve_thread` is the job of a later slice;
//! pinning the persistence shape now means that wiring slice can plug
//! straight into a tested write surface.
//!
//! The crash-window simulation closes and reopens the SQLite database
//! between every per-thread append. A buggy implementation that buffered
//! the writes in a `Mutex`-guarded `Vec` and flushed on `Drop` would
//! still make the in-process assertions pass, but a fresh connection
//! would observe the column unchanged. Reopening proves the row was
//! durable on disk *before* the next thread was attempted.

use anyhow::Result;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
// `IssueRepository` and `ProcessRunRepository` must be in scope so the
// trait methods resolve on the concrete repository handles below.
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::domain::process_run::{NewProcessRun, ParsedOutput, ProcessRunKind, ThreadReply};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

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

/// Read every column the append touches (or must leave alone) directly
/// through SQL, returning the persisted JSON for `delivered_thread_ids`
/// rather than a parsed `Vec<String>`. Reading the raw text catches a
/// regression that, say, encoded `["A","B"]` as a CSV string or wrapped
/// each id in an extra layer of quotes — both would deserialize back
/// into a `Vec<String>` of length 2 in some buggy paths and slip past a
/// projection that hides the storage shape.
struct PersistedRow {
    state: String,
    is_stale: i64,
    pid: Option<i64>,
    session_id: Option<String>,
    pr_number: Option<i64>,
    parsed_output_json: Option<String>,
    acted_on_output: i64,
    delivered_thread_ids_json: String,
    error_message: Option<String>,
    finished_at: Option<String>,
}

fn read_row(db_path: &std::path::Path, run_id: i64) -> Result<PersistedRow> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT state, is_stale, pid, session_id, pr_number, parsed_output, \
                acted_on_output, delivered_thread_ids, error_message, finished_at \
         FROM process_runs WHERE id = ?1",
        params![run_id],
        |row| {
            Ok(PersistedRow {
                state: row.get(0)?,
                is_stale: row.get(1)?,
                pid: row.get(2)?,
                session_id: row.get(3)?,
                pr_number: row.get(4)?,
                parsed_output_json: row.get(5)?,
                acted_on_output: row.get(6)?,
                delivered_thread_ids_json: row.get(7)?,
                error_message: row.get(8)?,
                finished_at: row.get(9)?,
            })
        },
    )?;
    Ok(row)
}

fn parse_delivered(json: &str) -> Result<Vec<String>> {
    Ok(serde_json::from_str(json)?)
}

/// Walk the production write paths up to the row shape Execute observes
/// when it starts dispatching review-thread replies: the row is
/// `Succeeded` with `parsed_output = ThreadReplies(...)`,
/// `acted_on_output = false`, and `delivered_thread_ids = []`. Returns
/// the new row's id so the caller can target it on subsequent writes.
fn seed_succeeded_thread_replies_run(
    db_path: &std::path::Path,
    issue_number: u64,
    threads: &[ThreadReply],
) -> Result<i64> {
    {
        let conn = bootstrap(db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(
            issue_repo.insert_idle_if_absent(&ready_record(issue_number))?,
            "test setup precondition: Discover must seed a fresh Idle row",
        );
    }
    let issue_id = issue_id_for(db_path, issue_number)?;

    let conn = bootstrap(db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    let run_id = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::ImplFix,
        causes: vec![],
    })?;
    let parsed = ParsedOutput::ThreadReplies(threads.to_vec());
    process_repo.mark_succeeded(run_id, &parsed, Some("session-final-fix"))?;

    Ok(run_id)
}

/// Primary T7.5 verification — crash-window simulation across three
/// successful per-thread appends.
///
/// After Resolve has flipped an `ImplFix` run to `Succeeded` with
/// `parsed_output = ThreadReplies([A, B, C])`, Execute walks the threads
/// one at a time. After each successful
/// `Tracker::reply_and_resolve_thread`, Execute appends the matching
/// `thread_id` to `delivered_thread_ids` *before attempting the next
/// thread*. The simulated "crash" between every append is what proves
/// the write is eager:
///
/// - In-process the repository handle is dropped (releasing the SQLite
///   connection) and a fresh `bootstrap`+`SqliteProcessRunRepository`
///   pair is constructed, mirroring what the next daemon cycle sees on
///   restart.
/// - Each fresh handle reads the current `delivered_thread_ids` straight
///   from disk via a fourth, independent connection. A buggy
///   implementation that batched the writes (kept them in memory and
///   flushed on `Drop`) would lose intermediate progress here, even
///   though an in-process round-trip would look fine.
///
/// At the end of the loop the surviving columns must match the row
/// shape Resolve persisted: `state` is still `Succeeded`, `is_stale` is
/// still false, `parsed_output` still holds the original ThreadReplies
/// payload, `session_id` still holds the authoritative final id, and
/// `acted_on_output` is still false (the deferred persist that flips it
/// is owned by a later slice and must not be triggered by a per-thread
/// append).
#[test]
fn append_delivered_thread_id_eagerly_persists_each_id() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    let threads = vec![
        ThreadReply {
            thread_id: "PRRT_A".to_string(),
            body: "fixed A".to_string(),
            resolved: true,
        },
        ThreadReply {
            thread_id: "PRRT_B".to_string(),
            body: "fixed B".to_string(),
            resolved: false,
        },
        ThreadReply {
            thread_id: "PRRT_C".to_string(),
            body: "fixed C".to_string(),
            resolved: true,
        },
    ];
    let run_id = seed_succeeded_thread_replies_run(&db_path, 705, &threads)?;
    let parsed_at_seed = ParsedOutput::ThreadReplies(threads.clone());

    // Sanity-check the seed shape: a regression in `mark_succeeded` that
    // pre-populated `delivered_thread_ids` would otherwise mask the
    // append-from-empty behaviour this slice introduces.
    let seeded = read_row(&db_path, run_id)?;
    assert_eq!(seeded.state, "Succeeded");
    assert_eq!(seeded.acted_on_output, 0);
    assert_eq!(
        parse_delivered(&seeded.delivered_thread_ids_json)?,
        Vec::<String>::new(),
        "seeded row must arrive with delivered_thread_ids = []",
    );

    // The crash-window simulation: drop the previous handle, open a
    // fresh bootstrap+repo pair, append one id, then verify the append
    // is durable from a third independent connection. Repeating per
    // thread proves each append lands before the next attempt.
    for (idx, expected_so_far) in [
        (0, vec!["PRRT_A".to_string()]),
        (1, vec!["PRRT_A".to_string(), "PRRT_B".to_string()]),
        (
            2,
            vec![
                "PRRT_A".to_string(),
                "PRRT_B".to_string(),
                "PRRT_C".to_string(),
            ],
        ),
    ] {
        let conn = bootstrap(&db_path)?;
        let process_repo = SqliteProcessRunRepository::new(conn);
        process_repo.append_delivered_thread_id(run_id, &threads[idx].thread_id)?;
        // Drop happens at end of scope, simulating a crash that takes
        // the in-process handle with it.
        drop(process_repo);

        let after = read_row(&db_path, run_id)?;
        assert_eq!(
            parse_delivered(&after.delivered_thread_ids_json)?,
            expected_so_far,
            "after appending {} (idx={idx}), the on-disk row must reflect every \
             id appended so far in insertion order",
            threads[idx].thread_id,
        );
    }

    // End-of-loop: every column the append must leave alone is still
    // what Resolve persisted. Each is asserted individually because a
    // regression that, say, also cleared `parsed_output` or re-flipped
    // `acted_on_output` would slip past a coarser "row still exists"
    // check.
    let post = read_row(&db_path, run_id)?;
    assert_eq!(
        post.state, "Succeeded",
        "state must remain Succeeded; append is an immediate persist, not a re-resolve",
    );
    assert_eq!(
        post.is_stale, 0,
        "is_stale stays false; the stale guard owns its own write surface",
    );
    assert!(
        post.pid.is_none(),
        "pid was already cleared by Resolve and must not be repopulated",
    );
    assert_eq!(
        post.session_id.as_deref(),
        Some("session-final-fix"),
        "session_id must remain the authoritative final id Resolve persisted",
    );
    assert!(
        post.pr_number.is_none(),
        "pr_number stays NULL on a ThreadReplies run; the PrDraft path owns that column",
    );
    let parsed_persisted: ParsedOutput = serde_json::from_str(
        post.parsed_output_json
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("expected parsed_output JSON, got NULL"))?,
    )?;
    assert_eq!(
        parsed_persisted, parsed_at_seed,
        "parsed_output must remain the ThreadReplies Resolve persisted; \
         Decide re-uses it on crash-replay to skip already-delivered ids",
    );
    assert_eq!(
        post.acted_on_output, 0,
        "acted_on_output stays false; the deferred persist that flips it \
         after every thread is delivered is owned by a later slice and \
         must not fire from a per-thread append",
    );
    assert!(
        post.error_message.is_none(),
        "success path must not leave an error_message behind",
    );
    assert!(
        post.finished_at.is_some(),
        "finished_at was stamped by Resolve and must remain set",
    );

    Ok(())
}

/// `append_delivered_thread_id` must be gated by `state = 'Succeeded' AND
/// acted_on_output = 0`. Either side of that gate is a contract
/// violation the caller must see rather than have silently swallowed:
///
/// - `state != 'Succeeded'` (still Running, or already Failed) means the
///   row never passed Resolve's success path; an append here would
///   shoehorn a delivered id onto a row that should not exist in this
///   shape.
/// - `acted_on_output = 1` means the deferred end-of-batch persist
///   already fired; an append after that is a duplicate-write footgun
///   that would silently grow the array past the boundary Decide uses
///   to decide whether the chain is complete.
///
/// Surfacing both as `Err` (rather than no-op success) matches the
/// contract every other terminal write surface in this trait carries
/// (mark_succeeded / mark_failed / mark_stale / mark_pr_created).
#[test]
fn append_delivered_thread_id_rejects_rows_outside_the_succeeded_pre_acted_window() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(805))?);
    }
    let issue_id = issue_id_for(&db_path, 805)?;

    let conn = bootstrap(&db_path)?;
    let process_repo = SqliteProcessRunRepository::new(conn);

    // Case 1: still `Running`. A row freshly admitted by Execute has not
    // yet been reaped by Resolve and is not eligible for per-thread
    // appends.
    let still_running = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::ImplFix,
        causes: vec![],
    })?;
    let result = process_repo.append_delivered_thread_id(still_running, "PRRT_X");
    assert!(
        result.is_err(),
        "append_delivered_thread_id on a Running row must return Err, not silently no-op",
    );
    let row = read_row(&db_path, still_running)?;
    assert_eq!(
        parse_delivered(&row.delivered_thread_ids_json)?,
        Vec::<String>::new(),
        "the Err path must not have mutated the column on a Running row",
    );

    // Case 2: `Succeeded` but `acted_on_output = true`. Walk the row
    // through the post-T6.4 shape (mark_succeeded → append one id →
    // simulate the deferred persist) so the gate is exercised against
    // the same caller pattern Execute will produce on a real crash
    // re-fire — a regression that flipped the gate to `acted_on_output
    // IS NOT NULL` would surface as a swallowed second append here.
    let already_acted = process_repo.insert_running(&NewProcessRun {
        issue_id,
        kind: ProcessRunKind::ImplFix,
        causes: vec![],
    })?;
    process_repo.mark_succeeded(
        already_acted,
        &ParsedOutput::ThreadReplies(vec![ThreadReply {
            thread_id: "PRRT_done".to_string(),
            body: "done".to_string(),
            resolved: true,
        }]),
        None,
    )?;
    process_repo.append_delivered_thread_id(already_acted, "PRRT_done")?;
    // Flip `acted_on_output` to 1 directly — the deferred-persist write
    // surface for the ThreadReplies path is owned by a later slice and
    // is not yet defined as a trait method, but the storage shape it
    // produces is the gate this slice must respect.
    {
        let direct = Connection::open(&db_path)?;
        direct.execute(
            "UPDATE process_runs SET acted_on_output = 1 WHERE id = ?1",
            params![already_acted],
        )?;
    }
    let result = process_repo.append_delivered_thread_id(already_acted, "PRRT_late");
    assert!(
        result.is_err(),
        "append_delivered_thread_id on a Succeeded row whose acted_on_output \
         already flipped to true must return Err, not silently grow the array",
    );
    let row = read_row(&db_path, already_acted)?;
    assert_eq!(
        parse_delivered(&row.delivered_thread_ids_json)?,
        vec!["PRRT_done".to_string()],
        "the Err path must not have appended PRRT_late onto an already-acted row",
    );

    Ok(())
}
