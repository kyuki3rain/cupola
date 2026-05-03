//! Integration test for `T3.1 IssueSnapshot collection for Idle`.
//!
//! Seeds a real temp SQLite DB with `Idle` rows via the same Discover path
//! the daemon uses, then exercises `application::collect::build_world_snapshots`
//! against a mock open-issue view. The single behaviour T3.1 owns is
//! producing the open-vs-closed `IssueSnapshot` distinction needed by the
//! `Idle` rows of `decide`; the `weight` and `has_ready_label` fields ride
//! along from the open-set record as documented in
//! `docs/architecture/world-snapshot.md`.
//!
//! `ready_label_trusted` is intentionally not exercised here: T3.2 owns the
//! trust check and will replace the placeholder false this slice emits.

mod common;

use std::collections::HashMap;

use common::TestResult;
use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
use cupola::application::{collect, discover};
use cupola::domain::snapshot::{IssueSnapshot, WorldSnapshot};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::OpenIssueRecord;
use rusqlite::{Connection, params};
use tempfile::TempDir;

fn ready_record(number: u64, weight: Option<TaskWeight>) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: String::new(),
        labels: vec!["agent:ready".into()],
        weight,
        has_ready_label: true,
    }
}

fn unready_record(number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: format!("issue {number}"),
        body: String::new(),
        labels: vec!["kind:bug".into()],
        weight: None,
        has_ready_label: false,
    }
}

#[test]
fn collect_builds_open_or_closed_issue_snapshot_per_persisted_row() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    // Seed three persisted issues via Discover so the test exercises the
    // same insert path the daemon uses. All three start as `Idle`.
    let seed = vec![
        ready_record(7, Some(TaskWeight::Light)),
        ready_record(42, Some(TaskWeight::Medium)),
        ready_record(100, Some(TaskWeight::Heavy)),
    ];
    let inserted = discover::insert_new_ready_issues(&repo, &seed)?;
    assert_eq!(inserted, 3, "test seeding must report three fresh inserts");

    // Tracker view this cycle:
    //   #7   open, still has agent:ready
    //   #42  open, but ready label was removed (weight observation gone too)
    //   #100 absent → tracker reports the issue closed
    let open_set = vec![ready_record(7, Some(TaskWeight::Light)), unready_record(42)];

    let snapshots = collect::build_world_snapshots(&repo, &open_set)?;

    let by_num: HashMap<u64, WorldSnapshot> = snapshots.into_iter().collect();
    assert_eq!(
        by_num.len(),
        3,
        "every persisted issue must appear exactly once in the collected snapshots",
    );

    assert_eq!(
        by_num[&7].issue,
        IssueSnapshot::Open {
            has_ready_label: true,
            ready_label_trusted: false,
            weight: Some(TaskWeight::Light),
        },
        "issue still open with agent:ready must surface as Open(has_ready_label=true)",
    );
    assert_eq!(
        by_num[&42].issue,
        IssueSnapshot::Open {
            has_ready_label: false,
            ready_label_trusted: false,
            weight: None,
        },
        "issue open without agent:ready must surface as Open(has_ready_label=false)",
    );
    assert_eq!(
        by_num[&100].issue,
        IssueSnapshot::Closed,
        "persisted issue absent from list_open_issues must surface as Closed",
    );

    Ok(())
}

#[test]
fn collect_includes_terminal_state_rows() -> TestResult {
    // Regression guard for `list_known_tracker_issue_numbers`: it must return
    // every persisted row, including terminal `Completed` / `Paused` ones.
    // The earlier `list_active_issues` query intentionally filters to active
    // states; if Collect's read accidentally inherits that filter, terminal
    // rows would silently drop out of the world snapshot and persistent
    // cleanup actions for `Completed` issues would never re-fire.
    //
    // The test seeds one row through Discover (which only ever writes
    // `Idle`), then promotes it to a terminal state with raw SQL so the
    // schema's column defaults still apply. Discover-only seeding cannot
    // exercise this case because no use case in this slice writes terminal
    // states.
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola/cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    let seed = vec![
        ready_record(7, Some(TaskWeight::Light)),
        ready_record(42, Some(TaskWeight::Medium)),
    ];
    discover::insert_new_ready_issues(&repo, &seed)?;

    // Promote #42 to a terminal state directly. Using a fresh connection
    // sidesteps the repo's `Mutex<Connection>` and matches the pattern in
    // `tests/discover.rs` for verification-side SQL.
    let promote = Connection::open(&db_path)?;
    let updated = promote.execute(
        "UPDATE issues SET state = ?1 WHERE tracker_issue_number = ?2",
        params!["Completed", 42i64],
    )?;
    assert_eq!(updated, 1, "test setup must promote exactly one row");
    drop(promote);

    // Tracker no longer reports #42 — it is closed upstream too — so the
    // row must surface as `Closed`. The behaviour under test is *that it
    // surfaces at all*: a state-filtered query would drop it entirely and
    // `by_num.len()` would fall to 1.
    let open_set = vec![ready_record(7, Some(TaskWeight::Light))];
    let snapshots = collect::build_world_snapshots(&repo, &open_set)?;

    let by_num: HashMap<u64, WorldSnapshot> = snapshots.into_iter().collect();
    assert_eq!(
        by_num.len(),
        2,
        "terminal-state rows must remain in the snapshot list",
    );
    assert!(
        by_num.contains_key(&42),
        "the promoted Completed row must still appear in collected snapshots",
    );
    assert_eq!(
        by_num[&42].issue,
        IssueSnapshot::Closed,
        "tracker no longer lists #42, so its snapshot must be Closed",
    );

    Ok(())
}
