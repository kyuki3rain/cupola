//! Integration test for issue #115 `ProcessRunRepository::consecutive_failures`.
//!
//! Per `docs/architecture/data-model.md`'s `consecutive_failures derivation`
//! section:
//!
//! > For `(issue_id, kind, run_generation = issue.run_generation)`, scan
//! > `ProcessRun` rows by `index DESC`:
//! > - skip rows where `is_stale = true`
//! > - count rows where `state = Failed`
//! > - stop at the first `state = Succeeded` or `state = Running`
//!
//! Decide reads this counter to gate the retry-exhaustion `*Fixing ->
//! Paused` transitions. Until issue #115 introduced this surface, no
//! read path existed that reproduced these semantics, so the
//! retry-exhaustion `Paused` transitions were unreachable in
//! production.
//!
//! The test seeds rows in `idx ASC` order (the natural insertion
//! order) and asserts the count reads in `idx DESC` against the
//! trailing-Failed-run rule. The scenarios cover every doc bullet:
//!
//! 1. Empty triple → `0`.
//! 2. Trailing `Failed` rows are counted.
//! 3. A `Succeeded` row stops the count even when older `Failed`
//!    rows sit behind it.
//! 4. `Running` rows stop the count (a stuck spawn must not silently
//!    advance the issue into the retry-exhausted `Paused` arm).
//! 5. `is_stale` rows are skipped without resetting the count, so a
//!    stale row sandwiched between two genuine `Failed` rows counts
//!    as two consecutive failures.
//! 6. The `(kind)` partition is honoured: rows of a different `kind`
//!    must not count.
//! 7. The `(run_generation)` partition is honoured: rows from an
//!    older generation must not count, which is the post-`cupola
//!    reset` fence.

use anyhow::Result;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::port::process_run_repository::ProcessRunRepository;
use cupola::domain::process_run::ProcessRunKind;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

/// Seed one Idle issue via the production Discover write so the FK
/// target is valid and the row's defaults match what production sees.
fn seed_issue(repo: &SqliteIssueRepository, issue_number: u64) -> Result<()> {
    let inserted = repo.insert_idle_if_absent(&OpenIssueRecord {
        issue_number,
        title: format!("issue {issue_number}"),
        body: String::new(),
        labels: vec![READY_LABEL.into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    })?;
    assert!(
        inserted,
        "test precondition: Discover must seed a fresh row"
    );
    Ok(())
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

/// Direct-INSERT one `process_runs` row at a chosen `(idx, state,
/// is_stale, run_generation)`. The repository's own `insert_running`
/// always writes `Running + is_stale=0` and derives `idx`/`run_generation`
/// inside the INSERT, so the test bypasses it to plant the historical
/// terminal rows that `consecutive_failures` must read against.
#[allow(clippy::too_many_arguments)]
fn insert_process_run(
    db_path: &std::path::Path,
    issue_id: i64,
    kind: &str,
    idx: i64,
    run_generation: i64,
    state: &str,
    is_stale: bool,
) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "INSERT INTO process_runs ( \
            issue_id, kind, idx, run_generation, state, is_stale, \
            causes, acted_on_output, delivered_thread_ids, started_at \
         ) VALUES ( \
            ?1, ?2, ?3, ?4, ?5, ?6, '[]', 0, '[]', ?7 \
         )",
        params![
            issue_id,
            kind,
            idx,
            run_generation,
            state,
            i64::from(is_stale),
            "2026-01-01T00:00:00Z",
        ],
    )?;
    Ok(())
}

#[test]
fn empty_history_returns_zero() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let issue_repo = SqliteIssueRepository::new(conn);
    seed_issue(&issue_repo, 1)?;
    let issue_id = issue_id_for(&db_path, 1)?;

    let conn = bootstrap(&db_path)?;
    let runs = SqliteProcessRunRepository::new(conn);

    let count = runs.consecutive_failures(issue_id, ProcessRunKind::Impl, 0)?;
    assert_eq!(count, 0, "no rows for the triple → zero failures");
    Ok(())
}

#[test]
fn trailing_failed_rows_are_counted() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let issue_repo = SqliteIssueRepository::new(conn);
    seed_issue(&issue_repo, 1)?;
    let issue_id = issue_id_for(&db_path, 1)?;

    // Three trailing failures, with no preceding success.
    insert_process_run(&db_path, issue_id, "Impl", 0, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 1, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 2, 0, "Failed", false)?;

    let conn = bootstrap(&db_path)?;
    let runs = SqliteProcessRunRepository::new(conn);
    let count = runs.consecutive_failures(issue_id, ProcessRunKind::Impl, 0)?;
    assert_eq!(count, 3, "all three trailing Failed rows must count");
    Ok(())
}

#[test]
fn succeeded_row_stops_count_with_older_failures_behind_it() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let issue_repo = SqliteIssueRepository::new(conn);
    seed_issue(&issue_repo, 1)?;
    let issue_id = issue_id_for(&db_path, 1)?;

    // Pattern (idx ASC): Failed, Failed, Succeeded, Failed, Failed.
    // Scanning idx DESC → 2 trailing failures, then Succeeded stops
    // the scan even though two more Failed rows sit behind it.
    insert_process_run(&db_path, issue_id, "Impl", 0, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 1, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 2, 0, "Succeeded", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 3, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 4, 0, "Failed", false)?;

    let conn = bootstrap(&db_path)?;
    let runs = SqliteProcessRunRepository::new(conn);
    let count = runs.consecutive_failures(issue_id, ProcessRunKind::Impl, 0)?;
    assert_eq!(
        count, 2,
        "the trailing two Failed rows count; Succeeded stops the scan"
    );
    Ok(())
}

#[test]
fn running_row_stops_count() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let issue_repo = SqliteIssueRepository::new(conn);
    seed_issue(&issue_repo, 1)?;
    let issue_id = issue_id_for(&db_path, 1)?;

    // A Running row at the top of idx-DESC must stop the scan with
    // count = 0 — a stuck spawn must not silently advance the issue
    // toward the retry-exhausted Paused arm.
    insert_process_run(&db_path, issue_id, "Impl", 0, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 1, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 2, 0, "Running", false)?;

    let conn = bootstrap(&db_path)?;
    let runs = SqliteProcessRunRepository::new(conn);
    let count = runs.consecutive_failures(issue_id, ProcessRunKind::Impl, 0)?;
    assert_eq!(
        count, 0,
        "Running stops the scan even with Failed rows behind it"
    );
    Ok(())
}

#[test]
fn stale_rows_are_skipped_without_resetting_count() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let issue_repo = SqliteIssueRepository::new(conn);
    seed_issue(&issue_repo, 1)?;
    let issue_id = issue_id_for(&db_path, 1)?;

    // Pattern (idx ASC): Failed, Failed(stale), Failed.
    // Scanning idx DESC: Failed (count=1), Failed-stale skipped,
    // Failed (count=2). The stale row neither counts nor stops the
    // scan — the spec bullet "skip rows where is_stale = true" must
    // act like the row was never observed.
    insert_process_run(&db_path, issue_id, "Impl", 0, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 1, 0, "Failed", true)?;
    insert_process_run(&db_path, issue_id, "Impl", 2, 0, "Failed", false)?;

    let conn = bootstrap(&db_path)?;
    let runs = SqliteProcessRunRepository::new(conn);
    let count = runs.consecutive_failures(issue_id, ProcessRunKind::Impl, 0)?;
    assert_eq!(
        count, 2,
        "stale row in the middle is skipped; the two non-stale Failed rows count",
    );
    Ok(())
}

/// A stale `Succeeded` (or `Running`) row must also be skipped — the
/// spec bullet "skip rows where is_stale = true" applies regardless
/// of state. Without this, a stale-guarded successful run could
/// short-circuit the retry-exhaustion accounting and prematurely
/// reset the counter to zero.
#[test]
fn stale_succeeded_row_does_not_stop_scan() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let issue_repo = SqliteIssueRepository::new(conn);
    seed_issue(&issue_repo, 1)?;
    let issue_id = issue_id_for(&db_path, 1)?;

    // Pattern (idx ASC): Failed, Succeeded(stale), Failed.
    // Scanning idx DESC: Failed (count=1), Succeeded-stale skipped,
    // Failed (count=2). A stale Succeeded must not stop the scan.
    insert_process_run(&db_path, issue_id, "Impl", 0, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 1, 0, "Succeeded", true)?;
    insert_process_run(&db_path, issue_id, "Impl", 2, 0, "Failed", false)?;

    let conn = bootstrap(&db_path)?;
    let runs = SqliteProcessRunRepository::new(conn);
    let count = runs.consecutive_failures(issue_id, ProcessRunKind::Impl, 0)?;
    assert_eq!(
        count, 2,
        "stale Succeeded must be skipped just like stale Failed",
    );
    Ok(())
}

#[test]
fn other_kinds_are_excluded() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let issue_repo = SqliteIssueRepository::new(conn);
    seed_issue(&issue_repo, 1)?;
    let issue_id = issue_id_for(&db_path, 1)?;

    // Two failed Impl rows and three failed ImplFix rows on the same
    // issue. The query for `Impl` must see only the two Impl rows.
    insert_process_run(&db_path, issue_id, "Impl", 0, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 1, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "ImplFix", 0, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "ImplFix", 1, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "ImplFix", 2, 0, "Failed", false)?;

    let conn = bootstrap(&db_path)?;
    let runs = SqliteProcessRunRepository::new(conn);
    let impl_count = runs.consecutive_failures(issue_id, ProcessRunKind::Impl, 0)?;
    let impl_fix_count = runs.consecutive_failures(issue_id, ProcessRunKind::ImplFix, 0)?;
    assert_eq!(impl_count, 2, "Impl scan must not see ImplFix rows");
    assert_eq!(impl_fix_count, 3, "ImplFix scan must not see Impl rows");
    Ok(())
}

/// `cupola reset` bumps `Issue.run_generation`; new ProcessRuns inherit
/// the post-reset value. `consecutive_failures` for the new generation
/// must ignore prior-generation rows, otherwise a fresh post-reset
/// attempt would inherit the prior failure budget. This test pins the
/// fence: gen=0 has many failed rows; gen=1 has none yet.
#[test]
fn run_generation_fence_excludes_older_rows() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let issue_repo = SqliteIssueRepository::new(conn);
    seed_issue(&issue_repo, 1)?;
    let issue_id = issue_id_for(&db_path, 1)?;

    // Pre-reset (gen=0): three trailing failures.
    insert_process_run(&db_path, issue_id, "Impl", 0, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 1, 0, "Failed", false)?;
    insert_process_run(&db_path, issue_id, "Impl", 2, 0, "Failed", false)?;
    // Post-reset (gen=1): one failed row.
    insert_process_run(&db_path, issue_id, "Impl", 0, 1, "Failed", false)?;

    let conn = bootstrap(&db_path)?;
    let runs = SqliteProcessRunRepository::new(conn);

    let gen0_count = runs.consecutive_failures(issue_id, ProcessRunKind::Impl, 0)?;
    let gen1_count = runs.consecutive_failures(issue_id, ProcessRunKind::Impl, 1)?;
    let gen2_count = runs.consecutive_failures(issue_id, ProcessRunKind::Impl, 2)?;

    assert_eq!(
        gen0_count, 3,
        "pre-reset generation sees its own three failures"
    );
    assert_eq!(
        gen1_count, 1,
        "post-reset generation sees only its own row; prior gen is fenced off",
    );
    assert_eq!(
        gen2_count, 0,
        "a generation with no rows yet returns zero, not the pre-reset count",
    );
    Ok(())
}
