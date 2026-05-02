use std::future::Future;

use anyhow::Result;

use crate::domain::tracker::OpenIssueRecord;

/// Read-side contract any tracker adapter must satisfy.
///
/// Future tasks will extend this trait with PR observation and write methods
/// (`observe_pr`, `create_or_find_pr`, `close_pr`, ...). T2.1 only nails down
/// the `list_open_issues` contract because that is all `Discover` needs to
/// produce `OpenIssueRecord`s.
pub trait Tracker: Send + Sync {
    fn list_open_issues(&self) -> impl Future<Output = Result<Vec<OpenIssueRecord>>> + Send;
}
