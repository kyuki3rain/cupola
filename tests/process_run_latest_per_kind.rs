//! Integration test for the C-01 latest-per-kind read path
//! (`ProcessRunRepository::latest_per_kind_in_generation`) added by
//! issue #172.
//!
//! The new surface is the seam Collect uses to build a per-issue
//! `ProcessesSnapshot` from the SQLite table without exposing the
//! adapter's `MAX(idx)` projection through the port. The contract:
//!
//! - exactly one row per `ProcessRunKind` is returned, picked by the
//!   largest `idx` for the `(issue_id, kind, run_generation)` triple;
//! - rows from a different `run_generation` never enter the result —
//!   matching the same partitioning `consecutive_failures` already
//!   applies, so a `cupola reset` that bumps `Issue.run_generation`
//!   cleanly partitions off the prior chain;
//! - `delivered_thread_ids` round-trips through the column's JSON
//!   storage with insertion order preserved (Execute's
//!   `append_delivered_thread_id` writes are order-sensitive, and the
//!   Decide-side pending-reply set-difference computation reads them
//!   back in that order);
//! - `parsed_output` deserialises to the typed `Option<ParsedOutput>`
//!   enum rather than the JSON-string form, so Decide can branch on
//!   the variant directly without re-parsing in the application layer.

use anyhow::Result;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::{ProcessRunRepository, RawProcessRow};
use cupola::domain::process_run::{
    FixingCause, ParsedOutput, ProcessRunKind, ProcessRunState, ThreadReply,
};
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

fn bump_issue_run_generation(db_path: &std::path::Path, issue_id: i64, value: u32) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET run_generation = ?1 WHERE id = ?2",
        params![i64::from(value), issue_id],
    )?;
    Ok(())
}

/// Direct-SQL seed that fully populates one `process_runs` row at any
/// `idx` / `run_generation` the test asks for. The production write
/// surfaces (`insert_running`, `mark_succeeded`, etc.) are admission-
/// or transition-bound and could not seed the multi-row scenarios this
/// test needs without driving a whole resolve cycle. The columns set
/// here mirror the schema and metadata-doc semantics so the read-path
/// decoder under test sees the same shape Execute would write.
#[allow(clippy::too_many_arguments)]
fn insert_process_run_row(
    db_path: &std::path::Path,
    issue_id: i64,
    kind: &str,
    idx: i64,
    run_generation: u32,
    state: &str,
    is_stale: bool,
    acted_on_output: bool,
    session_id: Option<&str>,
    parsed_output: Option<&ParsedOutput>,
    delivered_thread_ids: &[&str],
    causes: &[FixingCause],
) -> Result<i64> {
    let conn = Connection::open(db_path)?;
    let parsed_json = match parsed_output {
        Some(p) => Some(serde_json::to_string(p)?),
        None => None,
    };
    let delivered_json = serde_json::to_string(delivered_thread_ids)?;
    let causes_json = serde_json::to_string(causes)?;
    conn.execute(
        "INSERT INTO process_runs ( \
            issue_id, kind, idx, run_generation, state, is_stale, \
            acted_on_output, session_id, parsed_output, \
            delivered_thread_ids, causes, started_at \
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            issue_id,
            kind,
            idx,
            i64::from(run_generation),
            state,
            i64::from(is_stale),
            i64::from(acted_on_output),
            session_id,
            parsed_json,
            delivered_json,
            causes_json,
            chrono::Utc::now().to_rfc3339(),
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Primary acceptance for issue #172: a mixed-kind, multi-generation
/// seed must surface as one row per `ProcessRunKind` (latest `idx`),
/// scoped to the requested `run_generation`. The assertions verify:
///
/// - kind coverage: every `ProcessRunKind` variant lights up in the
///   result;
/// - latest-per-kind: a higher-`idx` row wins over a lower-`idx`
///   sibling of the same kind;
/// - generation fence: a row with the same kind but a different
///   `run_generation` does NOT appear;
/// - JSON round-trips: `delivered_thread_ids` order is preserved and
///   `parsed_output` decodes to the typed `Option<ParsedOutput>` enum.
#[test]
fn latest_per_kind_returns_one_row_per_kind_in_generation() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(7))?);
    }
    let issue_id = issue_id_for(&db_path, 7)?;
    bump_issue_run_generation(&db_path, issue_id, 3)?;

    // --- Generation 3 seed: one or two rows per kind ---
    // Design: idx=0 Failed, idx=1 Succeeded (latest must win).
    insert_process_run_row(
        &db_path,
        issue_id,
        "Design",
        0,
        3,
        "Failed",
        false,
        false,
        Some("s-design-0"),
        None,
        &[],
        &[],
    )?;
    let design_latest_id = insert_process_run_row(
        &db_path,
        issue_id,
        "Design",
        1,
        3,
        "Succeeded",
        false,
        false,
        Some("s-design-1"),
        Some(&ParsedOutput::PrDraft {
            pr_title: "design pr title".into(),
            pr_body: "design pr body".into(),
        }),
        &[],
        &[],
    )?;

    // DesignFix: single row at idx=0, with ThreadReplies parsed_output
    // and a non-trivial delivered_thread_ids list whose order is the
    // sensitive part of the contract.
    let design_fix_thread_replies = ParsedOutput::ThreadReplies(vec![
        ThreadReply {
            thread_id: "t-1".into(),
            body: "reply 1".into(),
            resolved: false,
        },
        ThreadReply {
            thread_id: "t-2".into(),
            body: "reply 2".into(),
            resolved: true,
        },
    ]);
    let design_fix_id = insert_process_run_row(
        &db_path,
        issue_id,
        "DesignFix",
        0,
        3,
        "Succeeded",
        false,
        true,
        Some("s-design-fix-0"),
        Some(&design_fix_thread_replies),
        &["t-1", "t-2"],
        &[FixingCause::ReviewComments],
    )?;

    // Impl: single Running row, no parsed_output.
    let impl_id = insert_process_run_row(
        &db_path,
        issue_id,
        "Impl",
        0,
        3,
        "Running",
        false,
        false,
        None,
        None,
        &[],
        &[],
    )?;

    // ImplFix: stale row — must still surface in the snapshot view
    // because the doc's "skip stale" rule belongs to the
    // consecutive_failures scan, not the latest-per-kind projection.
    let impl_fix_id = insert_process_run_row(
        &db_path,
        issue_id,
        "ImplFix",
        0,
        3,
        "Failed",
        true,
        false,
        Some("s-impl-fix-0"),
        None,
        &[],
        &[FixingCause::CiFailure, FixingCause::Conflict],
    )?;

    // --- Generation fence: a stray Design row in run_generation = 2
    // must never appear in the result. This pins the fence: a buggy
    // implementation that scanned every row would return *two* Design
    // entries and trip the asserts below.
    let _stray_id = insert_process_run_row(
        &db_path,
        issue_id,
        "Design",
        99,
        2,
        "Succeeded",
        false,
        false,
        Some("s-stray"),
        Some(&ParsedOutput::PrDraft {
            pr_title: "wrong generation".into(),
            pr_body: "wrong generation".into(),
        }),
        &[],
        &[],
    )?;

    let conn = bootstrap(&db_path)?;
    let repo = SqliteProcessRunRepository::new(conn);

    let rows = repo.latest_per_kind_in_generation(issue_id, 3)?;

    // Index by kind for readable assertions.
    let by_kind: std::collections::HashMap<ProcessRunKind, &RawProcessRow> =
        rows.iter().map(|r| (r.kind, r)).collect();
    assert_eq!(
        rows.len(),
        4,
        "every ProcessRunKind seeded for the generation must appear exactly once",
    );

    let design = by_kind
        .get(&ProcessRunKind::Design)
        .ok_or_else(|| anyhow::anyhow!("Design row must surface"))?;
    assert_eq!(
        design.run_id, design_latest_id,
        "latest idx Design row must win over the older Failed row",
    );
    assert_eq!(design.index, 1);
    assert_eq!(design.state, ProcessRunState::Succeeded);
    assert_eq!(design.session_id.as_deref(), Some("s-design-1"));
    assert_eq!(
        design.parsed_output,
        Some(ParsedOutput::PrDraft {
            pr_title: "design pr title".into(),
            pr_body: "design pr body".into(),
        }),
        "PrDraft must round-trip through the column's JSON storage",
    );

    let design_fix = by_kind
        .get(&ProcessRunKind::DesignFix)
        .ok_or_else(|| anyhow::anyhow!("DesignFix row must surface"))?;
    assert_eq!(design_fix.run_id, design_fix_id);
    assert!(design_fix.acted_on_output);
    assert_eq!(
        design_fix.delivered_thread_ids,
        vec!["t-1".to_string(), "t-2".to_string()],
        "delivered_thread_ids must preserve insertion order through JSON storage",
    );
    assert_eq!(
        design_fix.parsed_output,
        Some(design_fix_thread_replies),
        "ThreadReplies enum must decode from the column with every nested field intact",
    );
    assert_eq!(design_fix.causes, vec![FixingCause::ReviewComments]);

    let impl_row = by_kind
        .get(&ProcessRunKind::Impl)
        .ok_or_else(|| anyhow::anyhow!("Impl row must surface"))?;
    assert_eq!(impl_row.run_id, impl_id);
    assert_eq!(impl_row.state, ProcessRunState::Running);
    assert!(impl_row.parsed_output.is_none());
    assert!(impl_row.session_id.is_none());

    let impl_fix = by_kind
        .get(&ProcessRunKind::ImplFix)
        .ok_or_else(|| anyhow::anyhow!("ImplFix row must surface even when is_stale=true"))?;
    assert_eq!(impl_fix.run_id, impl_fix_id);
    assert!(impl_fix.is_stale);
    assert_eq!(
        impl_fix.causes,
        vec![FixingCause::CiFailure, FixingCause::Conflict],
    );

    Ok(())
}

/// Empty result for a never-admitted `(issue_id, run_generation)`
/// pair. Mirrors the "no failures observed yet" answer
/// `consecutive_failures` returns for the same case: Collect's
/// per-issue helper relies on this to populate `ProcessesSnapshot`
/// with `None` slots for an issue that has never run any spawn yet.
#[test]
fn latest_per_kind_returns_empty_when_no_rows_seeded() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");

    {
        let conn = bootstrap(&db_path)?;
        let issue_repo = SqliteIssueRepository::new(conn);
        assert!(issue_repo.insert_idle_if_absent(&ready_record(11))?);
    }
    let issue_id = issue_id_for(&db_path, 11)?;

    let conn = bootstrap(&db_path)?;
    let repo = SqliteProcessRunRepository::new(conn);

    let rows = repo.latest_per_kind_in_generation(issue_id, 0)?;
    assert!(
        rows.is_empty(),
        "no process_runs rows must surface as an empty Vec, not an Err",
    );
    Ok(())
}
