//! `cupola init` Phase 3 — ensure the three required GitHub labels
//! (`agent:ready`, `weight:light`, `weight:heavy`) exist on the
//! tracker.
//!
//! Authoritative for: the "Phase 3 — Ensure GitHub labels" section
//! of `docs/commands/init.md`. Runs after Phase 1 (filesystem
//! bootstrap) and Phase 2 (interactive config). The use case calls
//! [`crate::application::port::tracker::Tracker::ensure_label`]
//! three times — once per label — and aggregates per-label
//! outcomes so the CLI can render `created` / `exists` / `failed`
//! rows.
//!
//! Phase 3 is intentionally NOT invoked from `init::run_full` —
//! `Tracker` construction requires a valid `Config` AND a working
//! tracker token, both of which can only be known after Phase 1
//! and Phase 2 complete. The CLI handler is the orchestrator: it
//! decides whether the preconditions hold and only then calls
//! [`ensure_required_labels`].

use crate::application::port::tracker::{EnsureLabelOutcome, Tracker};

/// One required label's name + color + description. Defined as a
/// constant table here so the values are the single source of
/// truth for both the docs (`docs/commands/init.md` Phase 3 table)
/// and the use case loop below.
pub struct RequiredLabel {
    pub name: &'static str,
    pub color: &'static str,
    pub description: &'static str,
}

/// The three labels `cupola doctor`'s operational-readiness check
/// expects. Per the doctor spec, `weight:medium` is intentionally
/// NOT here — a missing `weight:medium` is equivalent to "default
/// tier" (no label), so creating it would add noise.
///
/// Order is deterministic: `agent:ready` first (gates the entire
/// pipeline so it's the most important to render at the top), then
/// the two weight labels in the same order `doctor` reports them.
pub const REQUIRED_LABELS: &[RequiredLabel] = &[
    RequiredLabel {
        name: "agent:ready",
        color: "0e8a16",
        description: "Cupola can drive this issue",
    },
    RequiredLabel {
        name: "weight:light",
        color: "c2e0c6",
        description: "Light scope; default admission tier",
    },
    RequiredLabel {
        name: "weight:heavy",
        color: "d93f0b",
        description: "Heavy scope; reduced concurrency",
    },
];

/// Outcome of one label-ensure attempt in Phase 3, threaded back
/// to the CLI so it can render the documented per-label verb. The
/// `Failed` variant carries the rendered error string rather than
/// the original `anyhow::Error` so the renderer can stay sync /
/// `Display`-free and the use case stays the single owner of the
/// `{err:#}` chain rendering.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LabelEnsureRow {
    Created { name: &'static str },
    Existed { name: &'static str },
    Failed { name: &'static str, error: String },
}

impl LabelEnsureRow {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Created { name } | Self::Existed { name } | Self::Failed { name, .. } => name,
        }
    }

    pub fn verb(&self) -> &'static str {
        match self {
            Self::Created { .. } => "created",
            Self::Existed { .. } => "exists",
            Self::Failed { .. } => "failed (see logs)",
        }
    }
}

/// Call [`Tracker::ensure_label`] once per entry in
/// [`REQUIRED_LABELS`] and return one [`LabelEnsureRow`] per call,
/// in the same order. Per-label errors do not abort the loop — the
/// next label still gets a chance. The Phase 3 row block in
/// `cupola init`'s output is rendered from this Vec.
pub async fn ensure_required_labels(tracker: &dyn Tracker) -> Vec<LabelEnsureRow> {
    let mut rows = Vec::with_capacity(REQUIRED_LABELS.len());
    for spec in REQUIRED_LABELS {
        let row = match tracker
            .ensure_label(spec.name, spec.color, spec.description)
            .await
        {
            Ok(EnsureLabelOutcome::Created) => LabelEnsureRow::Created { name: spec.name },
            Ok(EnsureLabelOutcome::Existed) => LabelEnsureRow::Existed { name: spec.name },
            Err(err) => {
                // `tracing::warn!` is the operator's diagnostic
                // channel; the `failed (see logs)` row points at it.
                tracing::warn!(
                    label = spec.name,
                    error = %format!("{err:#}"),
                    "cupola init Phase 3: ensure_label failed",
                );
                LabelEnsureRow::Failed {
                    name: spec.name,
                    error: format!("{err:#}"),
                }
            }
        };
        rows.push(row);
    }
    rows
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::application::port::tracker::TrackerCapabilityNotImplemented;
    use crate::domain::tracker::{CreatePrRequest, LabelActorCtx, OpenIssueRecord, TrustOutcome};
    use anyhow::Result;
    use async_trait::async_trait;
    use std::sync::Mutex;

    /// Recording `Tracker` that captures every `ensure_label` call
    /// and returns canned outcomes per label name. Every other
    /// `Tracker` method panics — Phase 3 must not reach them.
    struct RecordingTracker {
        calls: Mutex<Vec<(String, String, String)>>,
        // Per-label canned response. Defaults to Created if the
        // map has no entry for the label being asked about.
        responses: Vec<(&'static str, Result<EnsureLabelOutcome, &'static str>)>,
    }

    impl RecordingTracker {
        fn always_created() -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                responses: Vec::new(),
            }
        }

        fn with(responses: Vec<(&'static str, Result<EnsureLabelOutcome, &'static str>)>) -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                responses,
            }
        }

        fn calls(&self) -> Vec<(String, String, String)> {
            self.calls.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl Tracker for RecordingTracker {
        async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
            panic!("RecordingTracker::list_open_issues must not be reached from Phase 3 test");
        }
        async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
            panic!("RecordingTracker::check_label_actor must not be reached from Phase 3 test");
        }
        async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
            panic!("RecordingTracker::create_or_find_pr must not be reached from Phase 3 test");
        }
        async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
            panic!("RecordingTracker::remove_label must not be reached from Phase 3 test");
        }
        async fn ensure_label(
            &self,
            name: &str,
            color: &str,
            description: &str,
        ) -> Result<EnsureLabelOutcome> {
            self.calls.lock().unwrap().push((
                name.to_string(),
                color.to_string(),
                description.to_string(),
            ));
            for (target, resp) in &self.responses {
                if *target == name {
                    return match resp {
                        Ok(o) => Ok(*o),
                        Err(msg) => Err(anyhow::anyhow!(*msg)),
                    };
                }
            }
            Ok(EnsureLabelOutcome::Created)
        }
    }

    #[tokio::test]
    async fn ensure_required_labels_calls_three_labels_in_order_with_documented_triples() {
        let tracker = RecordingTracker::always_created();
        let rows = ensure_required_labels(&tracker).await;

        // All three labels were called, in the documented order.
        let calls = tracker.calls();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[0].0, "agent:ready");
        assert_eq!(calls[1].0, "weight:light");
        assert_eq!(calls[2].0, "weight:heavy");

        // Colors / descriptions match the doc-promised triples.
        assert_eq!(calls[0].1, "0e8a16");
        assert_eq!(calls[0].2, "Cupola can drive this issue");
        assert_eq!(calls[1].1, "c2e0c6");
        assert_eq!(calls[2].1, "d93f0b");

        // Every outcome is Created when the tracker defaults to
        // creating; rows preserve the call order.
        assert_eq!(
            rows.iter().map(LabelEnsureRow::verb).collect::<Vec<_>>(),
            vec!["created", "created", "created"],
        );
    }

    #[tokio::test]
    async fn ensure_required_labels_collapses_existing_label_to_exists_row() {
        let tracker = RecordingTracker::with(vec![
            ("agent:ready", Ok(EnsureLabelOutcome::Existed)),
            ("weight:light", Ok(EnsureLabelOutcome::Existed)),
            ("weight:heavy", Ok(EnsureLabelOutcome::Existed)),
        ]);
        let rows = ensure_required_labels(&tracker).await;
        assert_eq!(
            rows.iter().map(LabelEnsureRow::verb).collect::<Vec<_>>(),
            vec!["exists", "exists", "exists"],
        );
        assert_eq!(tracker.calls().len(), 3);
    }

    #[tokio::test]
    async fn ensure_required_labels_continues_after_per_label_failure() {
        let tracker =
            RecordingTracker::with(vec![("weight:light", Err("simulated network failure"))]);
        let rows = ensure_required_labels(&tracker).await;
        assert_eq!(rows.len(), 3, "all three labels must be attempted");
        assert_eq!(rows[0].verb(), "created");
        assert!(
            matches!(&rows[1], LabelEnsureRow::Failed { error, .. } if error.contains("simulated network failure")),
            "weight:light must surface as Failed with the underlying error: {:?}",
            rows[1],
        );
        assert_eq!(rows[2].verb(), "created", "weight:heavy must still run");
    }

    /// Regression guard for the [`Tracker::ensure_label`] default
    /// impl: a tracker that does NOT implement the method must
    /// surface a `Failed` row (carrying the `TrackerCapabilityNotImplemented`
    /// wording) rather than crashing or silently succeeding.
    #[tokio::test]
    async fn ensure_required_labels_with_default_impl_surfaces_failed_rows() {
        struct DefaultImpl;
        #[async_trait]
        impl Tracker for DefaultImpl {
            async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>> {
                Ok(Vec::new())
            }
            async fn check_label_actor(&self, _ctx: LabelActorCtx) -> Result<TrustOutcome> {
                Ok(TrustOutcome::Untrusted)
            }
            async fn create_or_find_pr(&self, _req: CreatePrRequest) -> Result<u64> {
                Ok(0)
            }
            async fn remove_label(&self, _issue_number: u64, _label: &str) -> Result<()> {
                Ok(())
            }
            // Intentionally NOT overriding `ensure_label` — the
            // default returns TrackerCapabilityNotImplemented.
        }

        let rows = ensure_required_labels(&DefaultImpl).await;
        for row in &rows {
            match row {
                LabelEnsureRow::Failed { error, .. } => {
                    assert!(
                        error.contains("ensure_label"),
                        "Failed row must quote the unimplemented method name: {error}",
                    );
                }
                other => {
                    panic!("expected every row to be Failed for the default impl, got: {other:?}",)
                }
            }
        }
        // Suppress unused-import warning for `_` arm.
        let _ = TrackerCapabilityNotImplemented {
            capability: crate::application::port::tracker::TrackerCapability::EnsureLabel,
        };
    }
}
