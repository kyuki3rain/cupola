//! Discover phase of the polling loop.
//!
//! Authoritative for: R-PL.* (Discover) and the metadata-update rule that
//! Discover is the sole owner of `Issue` row INSERTs.
//!
//! See `docs/architecture/polling-loop.md` (Phase 2) and
//! `docs/architecture/metadata.md`. Discover is intentionally narrow: it
//! does not call the tracker itself — the bulk `list_open_issues` result is
//! reused later in the same cycle, so the cycle orchestrator hands the
//! already-fetched `OpenIssueRecord`s in. Discover then inserts each
//! ready-labelled, not-yet-known issue as a new `Idle` row and is silent on
//! everything else.

use anyhow::Result;

use crate::application::port::issue_repository::IssueRepository;
use crate::domain::tracker::OpenIssueRecord;

/// Persist every ready-labelled record from `open_set` that is not already
/// tracked in the database.
///
/// Returns the number of new rows actually inserted, primarily for
/// observability in the daemon's per-cycle log line. Records without
/// `agent:ready` are intentionally ignored at this stage; the trust check
/// runs later, in Collect/Decide, against the persisted `Idle` row.
pub fn insert_new_ready_issues<R: IssueRepository + ?Sized>(
    repo: &R,
    open_set: &[OpenIssueRecord],
) -> Result<usize> {
    let mut inserted = 0;
    for record in open_set {
        if !record.has_ready_label {
            continue;
        }
        if repo.insert_idle_if_absent(record)? {
            inserted += 1;
        }
    }
    Ok(inserted)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::domain::task_weight::TaskWeight;

    struct InMemoryRepo {
        seen: Mutex<Vec<u64>>,
    }

    impl InMemoryRepo {
        fn new() -> Self {
            Self {
                seen: Mutex::new(Vec::new()),
            }
        }
    }

    impl IssueRepository for InMemoryRepo {
        fn insert_idle_if_absent(&self, record: &OpenIssueRecord) -> Result<bool> {
            let mut seen = self
                .seen
                .lock()
                .map_err(|_| anyhow::anyhow!("in-memory repo mutex poisoned"))?;
            if seen.contains(&record.issue_number) {
                Ok(false)
            } else {
                seen.push(record.issue_number);
                Ok(true)
            }
        }

        fn list_active_issues(
            &self,
        ) -> Result<Vec<crate::application::port::issue_repository::IssueListingRow>> {
            // Discover tests do not exercise the read path; returning an
            // empty slice keeps the trait satisfied without inflating the
            // unit test scope.
            Ok(Vec::new())
        }

        fn list_all_issue_rows(
            &self,
        ) -> Result<Vec<crate::application::port::issue_repository::IssueListingRow>> {
            Ok(Vec::new())
        }

        fn list_issues_for_decide(&self) -> Result<Vec<crate::domain::issue::Issue>> {
            // Same rationale as `list_active_issues` above — Discover unit
            // tests only assert the insert path, so the read side is stubbed
            // to keep the fixture small.
            Ok(Vec::new())
        }

        fn record_init_success(
            &self,
            _tracker_issue_number: u64,
            _worktree_path: &std::path::Path,
        ) -> Result<()> {
            // Discover never invokes the init-success write path; a real
            // call from the use case under test would be a regression worth
            // failing the test loudly, not silently no-opping.
            panic!("InMemoryRepo::record_init_success must not be called from discover unit tests");
        }

        fn record_init_failure(
            &self,
            _tracker_issue_number: u64,
            _error_message: &str,
        ) -> Result<()> {
            // Same rationale as `record_init_success` above: the
            // failure-side write belongs to Execute, never to Discover, so
            // a call from this layer would be a regression worth surfacing
            // loudly rather than swallowing.
            panic!("InMemoryRepo::record_init_failure must not be called from discover unit tests");
        }

        fn update_state(
            &self,
            _tracker_issue_number: u64,
            _state: crate::domain::state::State,
        ) -> Result<()> {
            // Same rationale as the `record_init_*` stubs: state writes
            // belong to Persist, never to Discover. A call from this
            // layer would be a regression worth failing the test loudly,
            // not silently no-opping.
            panic!("InMemoryRepo::update_state must not be called from discover unit tests");
        }

        fn apply_persist_writes(
            &self,
            _tracker_issue_number: u64,
            _state: crate::domain::state::State,
            _metadata_updates: &crate::domain::decision::MetadataUpdates,
        ) -> Result<()> {
            // Persist writes belong to the cycle's Persist phase, not
            // Discover. A call from this layer is a regression worth
            // surfacing loudly.
            panic!(
                "InMemoryRepo::apply_persist_writes must not be called from discover unit tests"
            );
        }

        fn find_state_by_tracker_issue_number(
            &self,
            _tracker_issue_number: u64,
        ) -> Result<Option<crate::domain::state::State>> {
            // Same rationale as the other read/write stubs: the soft-reset
            // read path belongs to the `cupola reset` use case, not
            // Discover. Surface accidental reuse loudly.
            panic!(
                "InMemoryRepo::find_state_by_tracker_issue_number must not be called \
                 from discover unit tests"
            );
        }

        fn find_state_by_issue_id(
            &self,
            _issue_id: i64,
        ) -> Result<Option<crate::domain::state::State>> {
            // Same rationale as `find_state_by_tracker_issue_number`: the
            // by-id state read belongs to the polling-loop's Resolve
            // phase, not Discover.
            panic!(
                "InMemoryRepo::find_state_by_issue_id must not be called from discover unit tests"
            );
        }

        fn soft_reset_to_idle(&self, _tracker_issue_number: u64) -> Result<bool> {
            // Same rationale as `find_state_by_tracker_issue_number`: the
            // soft-reset write path is the `cupola reset` use case's, not
            // Discover's.
            panic!("InMemoryRepo::soft_reset_to_idle must not be called from discover unit tests");
        }

        fn find_worktree_path(
            &self,
            _tracker_issue_number: u64,
        ) -> Result<Option<std::path::PathBuf>> {
            // Same rationale as the soft-reset stubs: the hard-reset
            // read path belongs to the `cupola reset --hard` use case,
            // not Discover.
            panic!("InMemoryRepo::find_worktree_path must not be called from discover unit tests");
        }

        fn find_feature_name(&self, _tracker_issue_number: u64) -> Result<Option<String>> {
            // Same rationale as `find_worktree_path` above: the feature-name
            // read path belongs to the `cupola reset --hard` use case, not
            // Discover.
            panic!("InMemoryRepo::find_feature_name must not be called from discover unit tests");
        }

        fn find_pr_numbers_for_issue(&self, _tracker_issue_number: u64) -> Result<Vec<u64>> {
            panic!(
                "InMemoryRepo::find_pr_numbers_for_issue must not be called from discover unit tests"
            );
        }

        fn find_latest_pr_numbers(
            &self,
            _tracker_issue_number: u64,
        ) -> Result<crate::application::port::issue_repository::LatestPrNumbers> {
            panic!(
                "InMemoryRepo::find_latest_pr_numbers must not be called from discover unit tests"
            );
        }

        fn clear_hard_reset_artifacts(&self, _tracker_issue_number: u64) -> Result<()> {
            panic!(
                "InMemoryRepo::clear_hard_reset_artifacts must not be called from discover unit tests"
            );
        }

        fn clear_worktree_path(&self, _tracker_issue_number: u64) -> Result<()> {
            panic!("InMemoryRepo::clear_worktree_path must not be called from discover unit tests");
        }

        fn read_issue_for_decide(
            &self,
            _tracker_issue_number: u64,
        ) -> Result<Option<crate::domain::issue::Issue>> {
            // Decide-side reads belong to the cycle pipeline, not Discover.
            // Surface accidental reuse loudly so the regression is caught
            // at the integration boundary rather than masked by a stubbed
            // `None` that would look like a missing row.
            panic!(
                "InMemoryRepo::read_issue_for_decide must not be called from discover unit tests"
            );
        }
    }

    fn record(number: u64, has_ready_label: bool) -> OpenIssueRecord {
        OpenIssueRecord {
            issue_number: number,
            title: format!("issue {number}"),
            body: String::new(),
            labels: Vec::new(),
            weight: Some(TaskWeight::Medium),
            has_ready_label,
        }
    }

    #[test]
    fn inserts_only_ready_records_and_skips_already_known_ones() -> Result<()> {
        let repo = InMemoryRepo::new();

        let first_pass = vec![record(1, true), record(2, false), record(3, true)];
        let inserted = insert_new_ready_issues(&repo, &first_pass)?;
        assert_eq!(inserted, 2);

        let second_pass = vec![record(1, true), record(3, true), record(4, true)];
        let inserted = insert_new_ready_issues(&repo, &second_pass)?;
        assert_eq!(
            inserted, 1,
            "issues already inserted on a prior cycle must not count again",
        );
        Ok(())
    }
}
