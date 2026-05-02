use anyhow::Result;
use async_trait::async_trait;

use crate::domain::tracker::OpenIssueRecord;

/// Read-side contract any tracker adapter must satisfy.
///
/// Future tasks will extend this trait with PR observation and write methods
/// (`observe_pr`, `create_or_find_pr`, `close_pr`, ...). T2.1 only nails down
/// the `list_open_issues` contract because that is all `Discover` needs to
/// produce `OpenIssueRecord`s.
///
/// `#[async_trait]` is used so the trait stays object-safe and adapters can be
/// injected as `Box<dyn Tracker>` / `Arc<dyn Tracker>`, per
/// `docs/architecture/README.md`.
#[async_trait]
pub trait Tracker: Send + Sync {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>>;
}
