//! Integration test for T6.6 — Implementation-side `ImplementationRunning`
//! row 5 wired through to post-processing.
//!
//! Primary verification per `docs/tasks.md` (T6.6) and the issue body:
//! `Unit` row tests plus one integration path. The unit row coverage lives
//! alongside the new `decide_impl_running` / `decide_impl_review_waiting`
//! functions in `src/domain/decide.rs`. This file owns the single
//! integration path: an `ImplementationRunning` issue whose Impl `ProcessRun`
//! has produced a `PrDraft` and not yet been acted on must drive Decide →
//! Execute through to a real `git push` against the configured `origin` and a
//! real `Tracker::create_or_find_pr` call.
//!
//! The setup mirrors `tests/decide_design_post_processing.rs` for the same
//! reasons: each side of the chain — push, then create PR — has both a
//! "did it happen" and a "with what arguments" assertion. The two
//! impl-specific differences from the design integration test are the
//! branch suffix (`cupola/{feature_name}/main` per
//! `docs/architecture/decision.md`) and `strip_close_keywords = false`
//! (impl PRs intentionally keep "closes #N" so merging closes the issue).

use std::path::Path;
use std::process::Command;
use std::sync::Mutex;

use anyhow::{Result, anyhow};
use async_trait::async_trait;

use cupola::adapter::outbound::git_worktree::GitCli;
use cupola::application::execute::execute_post_processing;
use cupola::application::port::tracker::Tracker;
use cupola::domain::decide::decide_impl_running;
use cupola::domain::decision::PostProcessingAction;
use cupola::domain::issue::Issue;
use cupola::domain::process_run::{ParsedOutput, ProcessRunState};
use cupola::domain::snapshot::{IssueSnapshot, ProcessSnapshot, ProcessesSnapshot, WorldSnapshot};
use cupola::domain::state::State;

#[path = "common/mod.rs"]
mod common;
use common::RecordingPrProcessRunRepo;
use cupola::domain::tracker::{CreatePrRequest, LabelActorCtx, OpenIssueRecord, TrustOutcome};
use tempfile::TempDir;

type TestResult = Result<()>;

const MAX_RETRIES: u32 = 3;
const DEFAULT_BRANCH: &str = "main";
const FEATURE_NAME: &str = "issue-707";

fn path_str(path: &Path) -> Result<&str> {
    path.to_str()
        .ok_or_else(|| anyhow!("test setup: non-UTF-8 path {}", path.display()))
}

fn git(dir: &Path, args: &[&str]) -> TestResult {
    let output = Command::new("git").args(args).current_dir(dir).output()?;
    if !output.status.success() {
        return Err(anyhow!(
            "git {} failed ({}): {}",
            args.join(" "),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

fn git_stdout(dir: &Path, args: &[&str]) -> Result<String> {
    let output = Command::new("git").args(args).current_dir(dir).output()?;
    if !output.status.success() {
        return Err(anyhow!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8(output.stdout)?)
}

fn init_bare_remote(path: &Path) -> TestResult {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow!("test setup: bare path {} has no parent", path.display()))?;
    git(
        parent,
        &["init", "--bare", "--initial-branch=main", path_str(path)?],
    )?;
    Ok(())
}

fn init_repo_with_origin(repo: &Path, remote: &Path) -> TestResult {
    git(repo, &["init", "--quiet"])?;
    git(repo, &["symbolic-ref", "HEAD", "refs/heads/main"])?;
    git(repo, &["config", "user.email", "test@example.com"])?;
    git(repo, &["config", "user.name", "Test"])?;
    git(repo, &["remote", "add", "origin", path_str(remote)?])?;
    std::fs::write(repo.join("README.md"), "test repo\n")?;
    git(repo, &["add", "README.md"])?;
    git(repo, &["commit", "--quiet", "-m", "initial"])?;
    Ok(())
}

/// Tracker mock that records every `create_or_find_pr` call and returns a
/// canned PR number. Other methods panic so an unintended call is loud.
struct RecordingTracker {
    create_calls: Mutex<Vec<CreatePrRequest>>,
    canned_pr_number: u64,
}

impl RecordingTracker {
    fn new(canned_pr_number: u64) -> Self {
        Self {
            create_calls: Mutex::new(Vec::new()),
            canned_pr_number,
        }
    }

    fn create_calls(&self) -> Vec<CreatePrRequest> {
        self.create_calls
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

#[async_trait]
impl Tracker for RecordingTracker {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
        panic!("RecordingTracker::list_open_issues must not be called from this test");
    }

    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome> {
        panic!(
            "RecordingTracker::check_label_actor must not be called \
             (issue #{}, label {:?})",
            ctx.issue_number, ctx.label,
        );
    }

    async fn create_or_find_pr(&self, req: CreatePrRequest) -> Result<u64> {
        if let Ok(mut calls) = self.create_calls.lock() {
            calls.push(req);
        }
        Ok(self.canned_pr_number)
    }

    async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
        panic!("RecordingTracker::remove_label must not be called from this test");
    }
}

/// Primary T6.6 integration verification: an `ImplementationRunning` issue
/// with a successful Impl `ProcessRun` (`PrDraft`, `acted_on_output=false`)
/// and no impl PR yet must drive Decide through to a real `git push` and a
/// real `Tracker::create_or_find_pr` call. The chain (`Push` then `CreatePr`)
/// is asserted in field order so a regression that swapped the order — and
/// would therefore try to create a PR for a branch that was never pushed —
/// surfaces here, not as an opaque tracker-side error in production.
///
/// The two impl-side specifics this test pins are the branch suffix
/// (`cupola/{feature_name}/main`, per `docs/architecture/decision.md`) and
/// `strip_close_keywords = false` (impl PRs keep "closes #N" so a merge
/// closes the tracker issue).
#[tokio::test]
async fn impl_running_succeeded_emits_push_and_create_pr() -> TestResult {
    let tmp = TempDir::new()?;
    let remote = tmp.path().join("remote.git");
    init_bare_remote(&remote)?;

    let repo = tmp.path().join("repo");
    std::fs::create_dir_all(&repo)?;
    init_repo_with_origin(&repo, &remote)?;

    // The worktree path mirrors the production layout
    // (`{repo_root}/.cupola/worktrees/{feature_name}`). One commit on the
    // worktree branch makes `git push` non-trivially observable on the
    // remote.
    let worktree_path = repo.join(".cupola/worktrees").join(FEATURE_NAME);
    let branch = format!("cupola/{FEATURE_NAME}/main");
    git(
        &repo,
        &["worktree", "add", "-b", &branch, path_str(&worktree_path)?],
    )?;
    std::fs::write(worktree_path.join("impl.md"), "impl notes\n")?;
    git(&worktree_path, &["add", "impl.md"])?;
    git(&worktree_path, &["commit", "--quiet", "-m", "impl"])?;

    let head_sha = git_stdout(&worktree_path, &["rev-parse", "HEAD"])?
        .trim()
        .to_string();

    // Decide-side input: an ImplementationRunning issue with one Succeeded
    // impl run that produced a PrDraft and has not been acted on. impl_pr
    // is None because the test scenario is "PR not yet created".
    let prev = Issue::new(
        State::ImplementationRunning,
        Some(path_str(&worktree_path)?.to_string()),
        0,
        FEATURE_NAME,
    );
    let process = ProcessSnapshot::new(
        7777,
        ProcessRunState::Succeeded,
        false,
        false,
        Some(ParsedOutput::PrDraft {
            pr_title: "Impl: T6.6".into(),
            pr_body: "closes #38\n\nImpl body.".into(),
        }),
        0,
    );
    let snap = WorldSnapshot::new(
        IssueSnapshot::Open {
            has_ready_label: true,
            ready_label_trusted: true,
            weight: None,
        },
        None,
        None,
        ProcessesSnapshot::with_impl(process),
    );

    let decision = decide_impl_running(&prev, &snap, MAX_RETRIES, DEFAULT_BRANCH);

    // Decide-side: state stays ImplementationRunning (the row only emits
    // actions), and post_processing carries Push then CreatePr in
    // field/order.
    assert_eq!(
        decision.next_state,
        State::ImplementationRunning,
        "row 5 emits actions but stays in ImplementationRunning until next \
         cycle observes the PR",
    );
    assert_eq!(
        decision.post_processing.len(),
        2,
        "row 5 emits exactly Push then CreatePr (no other actions)",
    );
    match &decision.post_processing[0] {
        PostProcessingAction::Push {
            run_id,
            branch: pushed_branch,
        } => {
            assert_eq!(*run_id, 7777);
            assert_eq!(pushed_branch, &branch);
        }
        other => panic!("post_processing[0] expected Push, got {other:?}"),
    }
    match &decision.post_processing[1] {
        PostProcessingAction::CreatePr {
            run_id,
            head,
            base,
            title,
            body,
            strip_close_keywords,
        } => {
            assert_eq!(*run_id, 7777);
            assert_eq!(head, &branch);
            assert_eq!(base, DEFAULT_BRANCH);
            assert_eq!(title, "Impl: T6.6");
            assert_eq!(body, "closes #38\n\nImpl body.");
            assert!(
                !strip_close_keywords,
                "impl PRs keep close keywords so merging closes the issue",
            );
        }
        other => panic!("post_processing[1] expected CreatePr, got {other:?}"),
    }

    // Execute-side: pushing `branch` from `worktree_path` puts the commit
    // on `remote`, then `create_or_find_pr` is called with the matching
    // `head` / `base` / `title` / `body`.
    let worktree = GitCli::new(&repo);
    let tracker = RecordingTracker::new(123);
    let process_run_repo = RecordingPrProcessRunRepo::new();

    execute_post_processing(
        &worktree,
        &tracker,
        &process_run_repo,
        &worktree_path,
        &decision.post_processing,
    )
    .await?;

    // Push side: the remote now has the branch, pointing at the worktree's
    // HEAD commit.
    let remote_sha = git_stdout(&remote, &["rev-parse", &branch])?
        .trim()
        .to_string();
    assert_eq!(
        remote_sha, head_sha,
        "remote {branch} must point at the worktree HEAD after Push",
    );

    // CreatePr side: tracker.create_or_find_pr was called exactly once,
    // with the request the action carried. Asserting the full request
    // shape catches regressions that drop one of the request fields on
    // the way through Execute.
    let calls = tracker.create_calls();
    assert_eq!(
        calls.len(),
        1,
        "tracker.create_or_find_pr must be called exactly once for one CreatePr action",
    );
    assert_eq!(
        calls[0],
        CreatePrRequest {
            head: branch.clone(),
            base: DEFAULT_BRANCH.into(),
            title: "Impl: T6.6".into(),
            body: "closes #38\n\nImpl body.".into(),
            strip_close_keywords: false,
        },
    );

    // Persist side: `mark_pr_created` must run exactly once with the
    // run_id from the CreatePr action and the PR number `create_or_find_pr`
    // returned. Issue #154 wired this immediate persist into Execute so
    // the next cycle's Collect → Decide can advance past
    // `ImplementationRunning`.
    let persisted = process_run_repo.mark_pr_created_calls();
    assert_eq!(
        persisted,
        vec![(7777, 123)],
        "mark_pr_created must fire once with (run_id, pr_number) right after \
         a successful create_or_find_pr",
    );

    Ok(())
}
