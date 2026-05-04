//! Integration test for `T2.3 Discover inserts new Idle issues`.
//!
//! Wires a mock [`Tracker`] (no real HTTP) to a real temp SQLite database
//! created by the existing [`bootstrap`] helper, and asserts that the
//! Discover use case persists one ready-labelled open issue as `Idle`.
//!
//! The non-ready issue in the same payload exists to lock in the
//! polling-loop rule that Discover only inserts open issues that already
//! carry the `agent:ready` label.

use std::sync::Mutex;

use anyhow::Result;
use async_trait::async_trait;
use rusqlite::{Connection, params};
use tempfile::TempDir;

use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
use cupola::application::discover;
use cupola::application::port::tracker::Tracker;
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{CreatePrRequest, LabelActorCtx, OpenIssueRecord, TrustOutcome};

type TestResult = Result<()>;

struct StubTracker {
    issues: Mutex<Vec<OpenIssueRecord>>,
}

impl StubTracker {
    fn new(issues: Vec<OpenIssueRecord>) -> Self {
        Self {
            issues: Mutex::new(issues),
        }
    }
}

#[async_trait]
impl Tracker for StubTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        let guard = self
            .issues
            .lock()
            .map_err(|_| anyhow::anyhow!("stub tracker mutex poisoned"))?;
        Ok(guard.clone())
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        // Discover never invokes the trust check — the only purpose of this
        // stub is to satisfy the trait. A panic surfaces the regression
        // immediately if Discover ever starts calling into it.
        panic!(
            "Discover stub tracker received an unexpected check_label_actor call \
             for issue #{}, label {:?}",
            ctx.issue_number, ctx.label,
        );
    }

    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()> {
        // Discover does no tracker writes. As with `check_label_actor`, a
        // panic here surfaces a future regression where Discover starts
        // emitting label removals as a loud failure rather than a silent
        // mutation.
        panic!(
            "Discover stub tracker received an unexpected remove_label call \
             for issue #{issue_number}, label {label:?}",
        );
    }

    async fn create_or_find_pr(&self, req: CreatePrRequest) -> Result<u64> {
        // Discover never reaches post-processing — same regression-guard
        // rationale as the other write methods above.
        panic!(
            "Discover stub tracker received an unexpected create_or_find_pr call \
             (head {:?})",
            req.head,
        );
    }
}

fn ready_record(number: u64, title: &str) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: title.to_string(),
        body: "body".to_string(),
        labels: vec!["agent:ready".to_string(), "weight:medium".to_string()],
        weight: Some(TaskWeight::Medium),
        has_ready_label: true,
    }
}

fn unready_record(number: u64) -> OpenIssueRecord {
    OpenIssueRecord {
        issue_number: number,
        title: "no ready label".to_string(),
        body: String::new(),
        labels: vec!["kind:bug".to_string()],
        weight: None,
        has_ready_label: false,
    }
}

#[tokio::test]
async fn discover_inserts_new_ready_issue_as_idle() -> TestResult {
    let tmp = TempDir::new()?;
    let db_path = tmp.path().join(".cupola").join("cupola.db");

    let conn = bootstrap(&db_path)?;
    let repo = SqliteIssueRepository::new(conn);

    let tracker = StubTracker::new(vec![ready_record(42, "T2.3 Discover"), unready_record(43)]);
    let open = tracker.list_open_issues().await?;

    let inserted = discover::insert_new_ready_issues(&repo, &open)?;
    assert_eq!(
        inserted, 1,
        "only the ready-labelled issue must be persisted",
    );

    let verify = Connection::open(&db_path)?;
    let total: i64 = verify.query_row("SELECT COUNT(*) FROM issues", [], |row| row.get(0))?;
    assert_eq!(total, 1, "the non-ready issue must not be persisted");

    let (state, feature_name): (String, String) = verify.query_row(
        "SELECT state, feature_name FROM issues WHERE tracker_issue_number = ?1",
        params![42i64],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!(state, "Idle");
    assert_eq!(feature_name, "issue-42");
    Ok(())
}
