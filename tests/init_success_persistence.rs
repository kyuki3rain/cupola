//! Integration test for T4.4 `Init success persistence`.
//!
//! Primary verification per `docs/tasks.md` (T4.4) and the issue body:
//! `Integration` with seeded `Idle` issue.
//!
//! Per `docs/architecture/metadata.md`'s "Per-cycle persistence points" table,
//! a successful `InitializeWorkspace` is the sole owner of three immediate
//! Execute writes against the seeded `Idle` row:
//!
//! - SET `Issue.worktree_path` to the freshly created worktree path
//! - RESET `Issue.init_failure_count` to `0`
//! - CLEAR `Issue.last_init_error`
//!
//! The test seeds an `Idle` row whose retry counter is *non-zero* and whose
//! `last_init_error` is *non-null* on purpose: a future regression that only
//! sets `worktree_path` without resetting the failure bookkeeping would
//! silently leave a stale "this issue is in trouble" footprint behind, and
//! the smart-routing / retry rows downstream would mis-classify the issue.
//! Asserting all three columns at once rules that mode out.
//!
//! The use case is exercised through the public
//! `application::workspace::initialize_workspace` entry point plus the new
//! `IssueRepository::record_init_success` write so the contract this slice
//! adds — the persistence half — is what the assertions actually pin. The
//! existing `tests/initialize_workspace.rs` already covers the worktree /
//! branches / scaffold side; this file deliberately stays focused on the
//! database row.

use std::path::Path;
use std::process::Command;

use anyhow::Result;
use rusqlite::Connection;
use tempfile::TempDir;

use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::adapter::outbound::sqlite::{SqliteIssueRepository, bootstrap};
// `IssueRepository` must be in scope at the call site so the trait method
// `record_init_success` resolves on the concrete `SqliteIssueRepository`.
use cupola::application::port::issue_repository::IssueRepository;
use cupola::application::{discover, workspace};
use cupola::domain::task_weight::TaskWeight;
use cupola::domain::tracker::{OpenIssueRecord, READY_LABEL};

type TestResult = Result<()>;

/// Set up a fresh repo whose initial branch is `main` and whose first commit
/// gives `main` a real ref to point at. Mirrors the helper in
/// `tests/initialize_workspace.rs` so a future regression in `git init`
/// defaults does not make this test's setup environment-dependent.
///
/// Issue #230: also creates a bare repo at `remote` and wires it as
/// `origin` so `initialize_workspace`'s push of `cupola/{feature}/main`
/// has a target.
fn init_repo_with_main_commit(repo: &Path, remote: &Path) -> TestResult {
    let parent = remote
        .parent()
        .ok_or_else(|| anyhow::anyhow!("bare path {} has no parent", remote.display()))?;
    git(
        parent,
        &[
            "init",
            "--bare",
            "--initial-branch=main",
            remote
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("non-UTF-8 bare path {}", remote.display()))?,
        ],
    )?;

    git(repo, &["init", "--quiet"])?;
    git(repo, &["symbolic-ref", "HEAD", "refs/heads/main"])?;
    git(repo, &["config", "user.email", "test@example.com"])?;
    git(repo, &["config", "user.name", "Test"])?;
    git(
        repo,
        &[
            "remote",
            "add",
            "origin",
            remote
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("non-UTF-8 remote path {}", remote.display()))?,
        ],
    )?;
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

/// Pre-populate the seeded `Idle` row's failure bookkeeping so the success
/// path's "reset to 0 / clear" semantics have non-trivial fields to assert
/// against. Discover only writes the defaults (count=0, error=NULL), so a
/// test that left the row at defaults could silently mis-pass: a buggy
/// implementation that *only* set `worktree_path` would still satisfy the
/// downstream assertions.
fn seed_failed_init_attempt(db_path: &Path, tracker_issue_number: u64) -> TestResult {
    let conn = Connection::open(db_path)?;
    conn.execute(
        "UPDATE issues SET init_failure_count = ?1, last_init_error = ?2 \
         WHERE tracker_issue_number = ?3",
        rusqlite::params![
            2i64,
            "previous attempt failed",
            i64::try_from(tracker_issue_number)?
        ],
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

/// Primary T4.4 verification: a single successful `InitializeWorkspace`
/// must persist `Issue.worktree_path` and reset the init-failure
/// bookkeeping in one atomic step against the seeded `Idle` row.
#[test]
fn init_success_persists_worktree_path_and_clears_failure_fields() -> TestResult {
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    let repo_buf = tmp.path().join("repo");
    std::fs::create_dir(&repo_buf)?;
    init_repo_with_main_commit(&repo_buf, &remote)?;
    let repo = repo_buf.as_path();

    let db_path = repo.join(".cupola").join("cupola.db");
    let conn = bootstrap(&db_path)?;
    let repo_handle = SqliteIssueRepository::new(conn);

    let tracker_issue_number = 7u64;
    let inserted =
        discover::insert_new_ready_issues(&repo_handle, &[ready_record(tracker_issue_number)])?;
    assert_eq!(
        inserted, 1,
        "test setup must seed exactly one Idle row for tracker issue #{tracker_issue_number}",
    );

    // Plant a previous failed-init footprint so the success path's
    // "reset to 0 / clear" semantics can be observed against non-default
    // starting values, not just against the Discover defaults.
    seed_failed_init_attempt(&db_path, tracker_issue_number)?;
    let before = read_init_columns(&db_path, tracker_issue_number)?;
    assert_eq!(
        before,
        InitColumns {
            worktree_path: None,
            init_failure_count: 2,
            last_init_error: Some("previous attempt failed".into()),
        },
        "test setup precondition: failure footprint must be planted before the success path runs",
    );

    let cli = GitCli::new(repo);
    let feature_name = format!("issue-{tracker_issue_number}");
    let outcome = workspace::initialize_workspace(&cli, repo, &feature_name, "main")?;

    repo_handle.record_init_success(tracker_issue_number, &outcome.worktree_path)?;

    // Build the expected value via `to_str()` (the same conversion the
    // implementation uses) rather than `to_string_lossy()`, so a future
    // regression that lets a non-UTF-8 worktree path through would fail
    // this test instead of being silently masked by replacement chars.
    let expected_worktree_path = outcome
        .worktree_path
        .to_str()
        .ok_or_else(|| {
            anyhow::anyhow!(
                "test setup produced a non-UTF-8 worktree path ({}); the persistence \
                 contract requires UTF-8",
                outcome.worktree_path.display(),
            )
        })?
        .to_owned();

    let after = read_init_columns(&db_path, tracker_issue_number)?;
    assert_eq!(
        after,
        InitColumns {
            worktree_path: Some(expected_worktree_path),
            init_failure_count: 0,
            last_init_error: None,
        },
        "successful InitializeWorkspace must SET worktree_path, RESET init_failure_count to 0, \
         and CLEAR last_init_error in one Execute-owned write",
    );

    Ok(())
}
