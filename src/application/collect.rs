//! Collect phase of the polling loop.
//!
//! Authoritative for: R-PL.* (Collect) and R-IT.* observation rules covered
//! by the slices that have landed so far. T3.1 owns only the `IssueSnapshot`
//! portion of the per-issue [`WorldSnapshot`]: every persisted issue is
//! classified `Open` or `Closed` against the bulk `list_open_issues` view
//! reused from Discover, and the open-set record's `weight` /
//! `has_ready_label` ride along onto the `Open` variant.
//!
//! See `docs/architecture/polling-loop.md` (Phase 3) and
//! `docs/architecture/world-snapshot.md`.
//!
//! `ready_label_trusted` is intentionally a placeholder `false` here. T3.2
//! adds the trust check; emitting a constant now would falsely mark
//! agent-ready labels as trusted and accidentally satisfy the smart-routing
//! rows that T3.4 will start enforcing. The placeholder lets the structure
//! land without inventing a trust verdict no caller is yet ready to
//! consume.

use std::collections::HashMap;

use anyhow::Result;

use crate::application::port::issue_repository::IssueRepository;
use crate::domain::snapshot::{IssueSnapshot, WorldSnapshot};
use crate::domain::tracker::OpenIssueRecord;

/// Build the per-issue [`WorldSnapshot`] envelope for every persisted issue
/// returned by `repo.list_known_tracker_issue_numbers()`.
///
/// `open_set` is the `list_open_issues` payload Discover already used this
/// cycle. Membership in that slice — keyed by `issue_number` — is the
/// authoritative `Open` vs `Closed` signal for Collect; doing the lookup
/// here keeps the tracker call count flat at one bulk fetch per cycle, as
/// required by the observation budget in `world-snapshot.md`.
///
/// `open_set` is indexed once into a [`HashMap`] up front so the per-row
/// classification is O(1) rather than O(open_set). The persisted-issue list
/// grows unboundedly with workload, so a linear scan per row would make
/// Collect quadratic in the long run.
///
/// The returned vector is in the same ascending order
/// `list_known_tracker_issue_numbers` emits, so log lines and test
/// assertions stay stable across cycles.
pub fn build_world_snapshots<R: IssueRepository + ?Sized>(
    repo: &R,
    open_set: &[OpenIssueRecord],
) -> Result<Vec<(u64, WorldSnapshot)>> {
    let known = repo.list_known_tracker_issue_numbers()?;
    let open_by_number: HashMap<u64, &OpenIssueRecord> = open_set
        .iter()
        .map(|record| (record.issue_number, record))
        .collect();
    Ok(known
        .into_iter()
        .map(|number| {
            let issue = match open_by_number.get(&number) {
                Some(record) => IssueSnapshot::Open {
                    has_ready_label: record.has_ready_label,
                    ready_label_trusted: false,
                    weight: record.weight,
                },
                None => IssueSnapshot::Closed,
            };
            (number, WorldSnapshot { issue })
        })
        .collect())
}
