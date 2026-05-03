use anyhow::Result;
use async_trait::async_trait;

use crate::domain::tracker::{LabelActorCtx, OpenIssueRecord, TrustOutcome};

/// Read-side contract any tracker adapter must satisfy.
///
/// Future tasks will extend this trait with PR observation and write methods
/// (`observe_pr`, `create_or_find_pr`, `close_pr`, ...). T2.1 nailed down the
/// `list_open_issues` contract Discover needs; T3.2 adds `check_label_actor`
/// so Collect can compute `ready_label_trusted` for open `Idle` issues with
/// `agent:ready` per `docs/architecture/world-snapshot.md`.
///
/// `#[async_trait]` is used so the trait stays object-safe and adapters can be
/// injected as `Box<dyn Tracker>` / `Arc<dyn Tracker>`, per
/// `docs/architecture/README.md`.
#[async_trait]
pub trait Tracker: Send + Sync {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>>;

    /// Decide whether the actor that most recently applied `ctx.label` to
    /// `ctx.issue_number` is trusted.
    ///
    /// Per `docs/architecture/tracker.md`, an `Err` here is a cycle-skip
    /// signal — it must NOT be folded into [`TrustOutcome::Untrusted`] by
    /// either the adapter or the caller. The Collect phase drops affected
    /// issues from the world snapshots so `decide` never sees a forged
    /// untrusted verdict.
    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome>;
}
