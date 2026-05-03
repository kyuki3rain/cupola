//! Integration test for T4.5 `Init failure persistence`.
//!
//! Primary verification per `docs/tasks.md` (T4.5) and the issue body:
//! `Integration` with forced git/worktree failure.
//!
//! Per `docs/architecture/metadata.md`'s "Per-cycle persistence points"
//! table and `docs/architecture/polling-loop.md`'s "Local actions / On
//! failure" list, a failed `InitializeWorkspace` is the sole owner of two
//! immediate Execute writes against the seeded `Idle` row:
//!
//! - `init_failure_count += 1` (NOT a blind SET to 1)
//! - SET `last_init_error` to the captured error message
//!
//! The test seeds an `Idle` row whose `init_failure_count` is *non-zero*
//! and whose `last_init_error` is *non-null* on purpose. Two regressions
//! would silently mis-pass against a row that started at the Discover
//! defaults (count=0, error=NULL):
//!
//! 1. A buggy implementation that overwrote `init_failure_count` with the
//!    literal `1` instead of `current + 1` would still satisfy a `== 1`
//!    assertion against a default row and quietly cap every issue's
//!    failure count at 1 — which would defeat T4.6's retry-exhaustion
//!    threshold. Starting from `2` and asserting `== 3` rules that mode out.
//! 2. A buggy implementation that left `last_init_error` untouched on
//!    write would still match the planted-NULL default. Planting a
//!    distinct *previous* error string and asserting the *new* string
//!    overwrites it pins the SET semantics.
//!
//! `worktree_path` is also asserted to remain `NULL` so a future
//! regression that conflates the success and failure write paths surfaces
//! here rather than in a downstream smart-routing row.
//!
//! The git failure is induced by passing a `start_point` that does not
//! resolve to any ref in the freshly-initialised repository. This exercises
//! the real `GitCli` adapter rather than a stubbed `GitWorktree`, which is
//! what the issue's "Integration with forced git/worktree failure"
//! verification calls for. The captured `anyhow` error message is the one
//! routed into `record_init_failure`, mirroring how Execute will hand the
//! `initialize_workspace` `Err` straight into the persistence path in the
//! production wiring slice.

use std::path::Path;
use std::process::Command;

use anyhow::Result;
use rusqlite::Connection;
use tempfile::TempDir;

use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
// `IssueRepository` must be in scope at the call site so the trait method
// `record_init_failure` resolves on the concrete `SqliteIssueRepository`.
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::{discover, workspace};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

/// Set up a fresh repo whose initial branch is `main` and whose first commit
/// gives `main` a real ref to point at. Mirrors the helper in
/// `tests/init_success_persistence.rs` so a future regression in `git init`
/// defaults does not make this test's setup environment-dependent.
fn init_repo_with_main_commit(repo: &Path) -> TestResult {
    git(repo, &["init", "--quiet"])?;
    git(repo, &["symbolic-ref", "HEAD", "refs/heads/main"])?;
    git(repo, &["config", "user.email", "test@example.com"])?;
    git(repo, &["config", "user.name", "Test"])?;
    std::fs::write(repo.join("README.md"), "test repo\n")?;
    git(repo, &["add", "README.md"])?;
    git(repo, &["commit", "--quiet", "-m", "initial"])?;
    Ok(())
}

fn git(dir: &Path, args: &[&str]) -> TestResult {
    let output = Command::new("git").args(args).current_dir(dir).output()?;
    if !output.status.success() {
        anyhow::bail!(
            "git {} failed ({}): {}",
            args.join(" "),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim(),
        );
    }
    Ok(())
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

/// Pre-populate the seeded `Idle` row's failure bookkeeping with concrete
/// non-default values so the failure path's increment / overwrite semantics
/// have something distinguishable to assert against. Discover only writes
/// the defaults (`count = 0`, `error = NULL`), so a test that left the row
/// at defaults could silently mis-pass — see the module-level comment for
/// the two specific regression modes this guards against.
fn seed_failed_init_attempt(
    db_path: &Path,
    tracker_issue_number: u64,
    count: i64,
    error: &str,
) -> TestResult {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET init_failure_count = ?1, last_init_error = ?2 \
         WHERE tracker_issue_number = ?3",
        rusqlite::params![count, error, i64::try_from(tracker_issue_number)?],
    )?;
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
struct InitColumns {
    worktree_path: Option<String>,
    init_failure_count: i64,
    last_init_error: Option<String>,
}

fn read_init_columns(db_path: &Path, tracker_issue_number: u64) -> Result<InitColumns> {
    let conn = Connection::open(db_path)?;
    let row = conn.query_row(
        "SELECT worktree_path, init_failure_count, last_init_error \
         FROM issues WHERE tracker_issue_number = ?1",
        rusqlite::params![i64::try_from(tracker_issue_number)?],
        |row| {
            Ok(InitColumns {
                worktree_path: row.get(0)?,
                init_failure_count: row.get(1)?,
                last_init_error: row.get(2)?,
            })
        },
    )?;
    Ok(row)
}

/// Primary T4.5 verification: a single failed `InitializeWorkspace` must
/// increment `Issue.init_failure_count` and persist `Issue.last_init_error`
/// in one atomic step against the seeded `Idle` row, while leaving
/// `worktree_path` untouched (still `NULL` here).
#[test]
fn init_failure_persists_increment_and_error_message() -> TestResult {
    let tmp = TempDir::new()?;
    let repo = tmp.path();
    init_repo_with_main_commit(repo)?;

    let db_path = repo.join(".cupola").join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo_handle = SqliteIssueRepository::new(conn);

    let tracker_issue_number = 11u64;
    let inserted =
        discover::insert_new_ready_issues(&repo_handle, &[ready_record(tracker_issue_number)])?;
    assert_eq!(
        inserted, 1,
        "test setup must seed exactly one Idle row for tracker issue #{tracker_issue_number}",
    );

    // Plant a *non-default* failure footprint so the failure path's
    // "+= 1 / SET" semantics can be observed against distinguishable
    // starting values, not just the Discover defaults. See module-level
    // comment for the two specific regression modes this rules out.
    let seeded_count = 2i64;
    let seeded_error = "previous attempt failed";
    seed_failed_init_attempt(&db_path, tracker_issue_number, seeded_count, seeded_error)?;
    let before = read_init_columns(&db_path, tracker_issue_number)?;
    assert_eq!(
        before,
        InitColumns {
            worktree_path: None,
            init_failure_count: seeded_count,
            last_init_error: Some(seeded_error.into()),
        },
        "test setup precondition: failure footprint must be planted before the failure path runs",
    );

    // Force a git failure by aiming the worktree at a `start_point` that
    // does not resolve to any ref in this fresh repo. This exercises the
    // real `GitCli` adapter, satisfying the issue's "Integration with
    // forced git/worktree failure" verification.
    let cli = GitCli::new(repo);
    let feature_name = format!("issue-{tracker_issue_number}");
    let bogus_start_point = "this-ref-does-not-exist";
    let init_error = workspace::initialize_workspace(&cli, repo, &feature_name, bogus_start_point)
        .err()
        .ok_or_else(|| {
            anyhow::anyhow!(
                "test setup expected initialize_workspace to fail against the bogus \
                     start_point {bogus_start_point:?}, but it returned Ok"
            )
        })?;
    // `{:#}` flattens the error chain into a single-line message — the same
    // shape Execute will route into the persistence path in production.
    let error_message = format!("{init_error:#}");
    assert_ne!(
        error_message, seeded_error,
        "test sanity: the captured init error must be distinguishable from the planted \
         seed error so the SET-vs-leave-untouched assertion below is meaningful",
    );

    repo_handle.record_init_failure(tracker_issue_number, &error_message)?;

    let after = read_init_columns(&db_path, tracker_issue_number)?;
    assert_eq!(
        after,
        InitColumns {
            worktree_path: None,
            init_failure_count: seeded_count + 1,
            last_init_error: Some(error_message),
        },
        "failed InitializeWorkspace must increment init_failure_count by exactly 1 and SET \
         last_init_error in one Execute-owned write, while leaving worktree_path NULL",
    );

    Ok(())
}
