//! Integration test for the Collect-side `ProcessesSnapshot` population
//! added by issue #172.
//!
//! `build_world_snapshots` previously stamped `WorldSnapshot.processes =
//! ProcessesSnapshot::default()` for every issue. That hard-coded empty
//! envelope blocked every `decide_*_running` and `decide_*_fixing` row
//! from reading the latest per-kind `ProcessSnapshot`, which is the
//! C-01 forward-progress regression issue #172 addresses.
//!
//! This test pins the read seam end-to-end: seed `process_runs` rows
//! across every `ProcessRunKind`, drive `build_world_snapshots`
//! through the production Collect entry point, and assert each
//! `ProcessesSnapshot` slot reflects the latest per-kind row, with
//! `consecutive_failures` flowing from the existing
//! `ProcessRunRepository::consecutive_failures` scan per the issue's
//! "consecutive_failures は別経路にする" design note.

use std::collections::HashMap;

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use cupola::adapter::outbound::sqlite::{
    SqliteIssueRepository, SqliteProcessRunRepository, bootstrap,
};
use cupola::application::collect;
use cupola::application::discover;
use cupola::application::port::tracker::Tracker;
use cupola::domain::process_run::{FixingCause, ParsedOutput, ProcessRunState, ThreadReply};
use cupola::domain::snapshot::WorldSnapshot;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{
    CreatePrRequest, LabelActorCtx, OpenIssueRecord, PrObservation, TrustOutcome,
};
use rusqlite::{Connection, params};
use tempfile::TempDir;

type TestResult = Result<(), Box<dyn std::error::Error>>;

const ISSUE_NUMBER: u64 = 73;

fn unready_open_record(number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: String::new(),
        labels: Vec::new(),
        weight: Some(TaskWeight::Medium),
        has_ready_label: false,
    }
}

fn ready_open_record(number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: String::new(),
        labels: vec!["agent:ready".into()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

/// Mock tracker for Collect tests that drive the `ProcessesSnapshot`
/// half only — the trust check and the PR-observation surfaces should
/// never be reached. The open-set is built with `has_ready_label =
/// false`, so the gate at `world-snapshot.md`'s "open + Idle + ready"
/// rule never fires, and no `process_runs.pr_number` is seeded, so
/// `observe_pr` is never invoked. A panic on every surface keeps a
/// regression in either gate from leaking into a silent pass.
struct UnusedTracker;

#[async_trait]
impl Tracker for UnusedTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        panic!("UnusedTracker::list_open_issues must not be reached from this test");
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        panic!(
            "UnusedTracker::check_label_actor unexpectedly called for issue #{}",
            ctx.issue_number,
        );
    }

    async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
        panic!("UnusedTracker::create_or_find_pr must not be reached from this test");
    }

    async fn observe_pr(&self, pr_number: u64) -> Result<Option<PrObservation>> {
        panic!("UnusedTracker::observe_pr unexpectedly called for pr #{pr_number}");
    }

    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        panic!(
            "UnusedTracker::remove_label unexpectedly called for issue #{issue_number} \
             label {label:?}",
        );
    }
}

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

fn bump_issue_run_generation(db_path: &std::path::Path, issue_id: i64, value: u32) -> Result<()> {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET run_generation = ?1 WHERE id = ?2",
        params![i64::from(value), issue_id],
    )?;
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

/// End-to-end verification of the new Collect read seam.
///
/// Seeds:
///   - Design: idx=0 Failed, idx=1 Failed, idx=2 Succeeded — proves the
///     latest-per-kind row wins (Succeeded) AND that
///     `consecutive_failures` reads `0` because the Succeeded row stops
///     the trailing-fail scan even though older Failed rows precede it.
///   - DesignFix: idx=0 Failed, idx=1 Failed — proves
///     `consecutive_failures = 2` flows through to the snapshot.
///   - Impl: idx=0 Succeeded with `parsed_output = PrDraft` — proves
///     the typed enum decodes through the snapshot and `acted_on_output
///     = false` rides through verbatim.
///   - ImplFix: idx=0 Succeeded with `parsed_output = ThreadReplies` +
///     `delivered_thread_ids = ["t-1"]` — proves the
///     pending-reply input (the set difference between thread_ids and
///     delivered_thread_ids) is materialisable from the snapshot.
#[tokio::test]
async fn build_world_snapshots_populates_processes_per_kind() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let issue_repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&issue_repo, &[ready_open_record(ISSUE_NUMBER)])?;
    let issue_id = issue_id_for(&db_path, ISSUE_NUMBER)?;
    bump_issue_run_generation(&db_path, issue_id, 4)?;

    // Design chain: two Failed, then Succeeded with a PrDraft.
    insert_process_run_row(
        &db_path,
        issue_id,
        "Design",
        0,
        4,
        "Failed",
        false,
        false,
        Some("s-design-0"),
        None,
        &[],
        &[],
    )?;
    insert_process_run_row(
        &db_path,
        issue_id,
        "Design",
        1,
        4,
        "Failed",
        false,
        false,
        Some("s-design-1"),
        None,
        &[],
        &[],
    )?;
    let design_latest_id = insert_process_run_row(
        &db_path,
        issue_id,
        "Design",
        2,
        4,
        "Succeeded",
        false,
        false,
        Some("s-design-2"),
        Some(&ParsedOutput::PrDraft {
            pr_title: "design pr".into(),
            pr_body: "design body".into(),
        }),
        &[],
        &[],
    )?;

    // DesignFix chain: two trailing Failed runs — consecutive_failures
    // must be 2.
    insert_process_run_row(
        &db_path,
        issue_id,
        "DesignFix",
        0,
        4,
        "Failed",
        false,
        false,
        Some("s-design-fix-0"),
        None,
        &[],
        &[FixingCause::ReviewComments],
    )?;
    let design_fix_latest_id = insert_process_run_row(
        &db_path,
        issue_id,
        "DesignFix",
        1,
        4,
        "Failed",
        false,
        false,
        Some("s-design-fix-1"),
        None,
        &[],
        &[FixingCause::ReviewComments],
    )?;

    // Impl chain: single Succeeded with PrDraft.
    let impl_latest_id = insert_process_run_row(
        &db_path,
        issue_id,
        "Impl",
        0,
        4,
        "Succeeded",
        false,
        false,
        Some("s-impl-0"),
        Some(&ParsedOutput::PrDraft {
            pr_title: "impl pr".into(),
            pr_body: "impl body".into(),
        }),
        &[],
        &[],
    )?;

    // ImplFix chain: Succeeded ThreadReplies with one already delivered.
    let impl_fix_parsed = ParsedOutput::ThreadReplies(vec![
        ThreadReply {
            thread_id: "t-1".into(),
            body: "ack 1".into(),
            resolved: true,
        },
        ThreadReply {
            thread_id: "t-2".into(),
            body: "ack 2".into(),
            resolved: false,
        },
    ]);
    let impl_fix_latest_id = insert_process_run_row(
        &db_path,
        issue_id,
        "ImplFix",
        0,
        4,
        "Succeeded",
        false,
        false,
        Some("s-impl-fix-0"),
        Some(&impl_fix_parsed),
        &["t-1"],
        &[FixingCause::CiFailure],
    )?;

    let open_set = vec![unready_open_record(ISSUE_NUMBER)];
    let trust = collect::TrustFilter {
        trusted_associations: &[],
        trusted_reviewers: &[],
    };
    let collected = collect::build_world_snapshots(
        &issue_repo,
        &UnusedTracker,
        &process_run_repo,
        &open_set,
        trust,
        3,
    )
    .await?;

    let by_num: HashMap<u64, WorldSnapshot> = collected
        .snapshots
        .into_iter()
        .map(|(prev, snap)| (prev.tracker_issue_number, snap))
        .collect();
    let world = by_num
        .get(&ISSUE_NUMBER)
        .ok_or_else(|| anyhow!("snapshot for seeded issue missing"))?;

    // --- Design slot ---
    let design = world
        .processes
        .design
        .as_ref()
        .ok_or("design slot must be populated")?;
    assert_eq!(design.run_id, design_latest_id, "latest Design row wins");
    assert_eq!(design.index, Some(2));
    assert_eq!(design.state, ProcessRunState::Succeeded);
    assert!(!design.acted_on_output);
    assert_eq!(
        design.consecutive_failures, 0,
        "Succeeded row stops the trailing-fail scan; older Failed rows must not count",
    );
    assert_eq!(design.session_id.as_deref(), Some("s-design-2"));
    assert_eq!(
        design.parsed_output,
        Some(ParsedOutput::PrDraft {
            pr_title: "design pr".into(),
            pr_body: "design body".into(),
        }),
    );

    // --- DesignFix slot ---
    let design_fix = world
        .processes
        .design_fix
        .as_ref()
        .ok_or("design_fix slot must be populated")?;
    assert_eq!(design_fix.run_id, design_fix_latest_id);
    assert_eq!(design_fix.index, Some(1));
    assert_eq!(design_fix.state, ProcessRunState::Failed);
    assert_eq!(
        design_fix.consecutive_failures, 2,
        "two trailing Failed DesignFix rows must surface as consecutive_failures=2",
    );
    assert_eq!(design_fix.causes, vec![FixingCause::ReviewComments]);

    // --- Impl slot ---
    let impl_snap = world
        .processes
        .impl_
        .as_ref()
        .ok_or("impl_ slot must be populated")?;
    assert_eq!(impl_snap.run_id, impl_latest_id);
    assert_eq!(impl_snap.state, ProcessRunState::Succeeded);
    assert_eq!(
        impl_snap.parsed_output,
        Some(ParsedOutput::PrDraft {
            pr_title: "impl pr".into(),
            pr_body: "impl body".into(),
        }),
    );
    assert_eq!(impl_snap.consecutive_failures, 0);

    // --- ImplFix slot ---
    let impl_fix = world
        .processes
        .impl_fix
        .as_ref()
        .ok_or("impl_fix slot must be populated")?;
    assert_eq!(impl_fix.run_id, impl_fix_latest_id);
    assert_eq!(impl_fix.parsed_output, Some(impl_fix_parsed));
    assert_eq!(
        impl_fix.delivered_thread_ids,
        vec!["t-1".to_string()],
        "Decide reads delivered_thread_ids to compute the pending-reply set difference",
    );
    assert_eq!(impl_fix.causes, vec![FixingCause::CiFailure]);

    Ok(())
}

/// An issue with no `process_runs` rows must surface a fully-empty
/// `ProcessesSnapshot` (every slot `None`) so the pre-issue-172 behaviour
/// — the `ProcessesSnapshot::default()` stamp — remains the observable
/// contract for newly seeded rows. A regression that returned
/// half-populated slots for unseeded kinds would break the existing
/// `decide_idle` / `decide_design_running` row tests that exercise the
/// "no prior run" path.
#[tokio::test]
async fn build_world_snapshots_leaves_processes_empty_for_unseeded_issue() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");
    let conn = bootstrap(&db_path)?;
    let issue_repo = SqliteIssueRepository::new(conn);
    let process_run_repo = SqliteProcessRunRepository::new(bootstrap(&db_path)?);

    discover::insert_new_ready_issues(&issue_repo, &[ready_open_record(ISSUE_NUMBER)])?;

    let open_set = vec![unready_open_record(ISSUE_NUMBER)];
    let trust = collect::TrustFilter {
        trusted_associations: &[],
        trusted_reviewers: &[],
    };
    let collected = collect::build_world_snapshots(
        &issue_repo,
        &UnusedTracker,
        &process_run_repo,
        &open_set,
        trust,
        3,
    )
    .await?;

    let (_, world) = collected
        .snapshots
        .into_iter()
        .next()
        .ok_or("snapshot must surface for the seeded issue")?;
    assert!(world.processes.design.is_none());
    assert!(world.processes.design_fix.is_none());
    assert!(world.processes.impl_.is_none());
    assert!(world.processes.impl_fix.is_none());
    Ok(())
}
