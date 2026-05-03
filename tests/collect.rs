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
