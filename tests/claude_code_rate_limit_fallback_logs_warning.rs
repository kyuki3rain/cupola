//! Integration test for issue #176 — R-AR.14 fallback cooldown log.
//!
//! `docs/requirements.md` R-AR.14 says:
//!
//! > Where a precise reset hint cannot be extracted for a known
//! > rate-limit signal, the adapter sets a conservative 1-hour
//! > fallback cooldown and logs the imprecision.
//!
//! `ClaudeCodeRunner::record_rate_limit` owns the fallback policy:
//! when `until` is `None` it substitutes
//! `FALLBACK_COOLDOWN` (= 3600s) and must emit a `tracing::warn!`
//! event so operators can audit which rate-limit signals are landing
//! without a precise reset hint. This test installs a thread-local
//! capturing `Subscriber` (raw — no `tracing-subscriber` dependency,
//! no shared global state) and asserts that calling
//! `record_rate_limit(.., None)` emits exactly one warn carrying the
//! runner id, the kind, and the "applying" wording. The companion
//! case with `until = Some(..)` must emit *no* warn — fallback is
//! only used when the matcher could not extract a precise hint.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use chrono::Utc;

use cupola::adapter::outbound::claude_code_runner::{ClaudeCodeRunner, RunnerConfig};
use cupola::application::port::agent_runner::{AgentRunner, RateLimitKind};

/// Minimal raw `tracing::Subscriber` that records every WARN+ event's
/// fields as a flat string. Adapted from the
/// `cupola-old/src/application/polling/resolve.rs` test helper — no
/// dependency on `tracing-subscriber`, no shared global state, so two
/// tests in this binary can each install their own capturing
/// subscriber via `tracing::subscriber::with_default`.
struct CapturingSubscriber {
    events: Arc<Mutex<Vec<String>>>,
    next_id: AtomicU64,
}

impl CapturingSubscriber {
    fn new() -> (Self, Arc<Mutex<Vec<String>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        (
            Self {
                events: events.clone(),
                next_id: AtomicU64::new(1),
            },
            events,
        )
    }
}

impl tracing::Subscriber for CapturingSubscriber {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        metadata.level() <= &tracing::Level::WARN
    }
    fn new_span(&self, _span: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        // Span ids must be unique and non-zero.
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        tracing::span::Id::from_u64(id)
    }
    fn record(&self, _span: &tracing::span::Id, _values: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _span: &tracing::span::Id, _follows: &tracing::span::Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        struct Collector(String);
        impl tracing::field::Visit for Collector {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.0.push_str(&format!(" {}={:?}", field.name(), value));
            }
            fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
                self.0.push_str(&format!(" {}={}", field.name(), value));
            }
            fn record_i64(&mut self, field: &tracing::field::Field, value: i64) {
                self.0.push_str(&format!(" {}={}", field.name(), value));
            }
            fn record_u64(&mut self, field: &tracing::field::Field, value: u64) {
                self.0.push_str(&format!(" {}={}", field.name(), value));
            }
        }
        let mut prefix = format!("{}:", event.metadata().target());
        let mut c = Collector(std::mem::take(&mut prefix));
        event.record(&mut c);
        if let Ok(mut g) = self.events.lock() {
            g.push(c.0);
        }
    }
    fn enter(&self, _span: &tracing::span::Id) {}
    fn exit(&self, _span: &tracing::span::Id) {}
}

fn fake_logs_dir() -> PathBuf {
    PathBuf::from("/tmp/cupola-test-logs-issue-176")
}

/// R-AR.14: when `record_rate_limit` falls back to the 1-hour cooldown
/// because no precise `until` was supplied, it must emit a single
/// `tracing::warn!` carrying the runner id, the kind, and the
/// "applying" wording so operators can audit the imprecision.
#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn record_rate_limit_emits_warn_when_falling_back() {
    let runner = ClaudeCodeRunner::new(RunnerConfig::new("primary", 1, fake_logs_dir()));
    let (sub, events) = CapturingSubscriber::new();

    tracing::subscriber::with_default(sub, || {
        runner.record_rate_limit(RateLimitKind::WeeklyQuota, None);
    });

    let captured = events.lock().expect("events mutex").clone();
    let warnings: Vec<&String> = captured.iter().filter(|s| s.contains("applying")).collect();
    assert_eq!(
        warnings.len(),
        1,
        "expected exactly one fallback warn, got {captured:?}",
    );
    let warn = warnings[0];
    assert!(
        warn.starts_with("agent-runner:"),
        "warn target should be `agent-runner` (got {warn:?})",
    );
    // Accept either `runner_id=primary` (Display via record_debug) or
    // `runner_id="primary"` (record_str) — tracing's exact dispatch
    // depends on how the field value is captured.
    assert!(
        warn.contains("runner_id") && warn.contains("primary"),
        "warn should carry the runner id (got {warn:?})",
    );
    assert!(
        warn.contains("kind") && warn.contains("WeeklyQuota"),
        "warn should carry the rate-limit kind (got {warn:?})",
    );
    assert!(
        warn.contains("3600"),
        "warn should mention the 3600s fallback duration (got {warn:?})",
    );
}

/// Companion: when a precise `until` is supplied the fallback branch
/// must not fire — no warn should be emitted. Guards against future
/// edits that accidentally widen the warn to every rate-limit hit.
#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn record_rate_limit_stays_silent_when_until_is_precise() {
    let runner = ClaudeCodeRunner::new(RunnerConfig::new("primary", 1, fake_logs_dir()));
    let until = Utc::now() + chrono::Duration::seconds(120);
    let (sub, events) = CapturingSubscriber::new();

    tracing::subscriber::with_default(sub, || {
        runner.record_rate_limit(RateLimitKind::FiveHourWindow, Some(until));
    });

    let captured = events.lock().expect("events mutex").clone();
    let fallback_warns: Vec<&String> = captured.iter().filter(|s| s.contains("applying")).collect();
    assert!(
        fallback_warns.is_empty(),
        "no fallback warn should fire for a precise until (got {captured:?})",
    );
}

/// Edge case (Copilot review on PR #186): if a later precise cooldown
/// is already in place, the runner's later-window guard keeps the
/// existing entry and the fallback `until` is **not** persisted. The
/// "applying fallback cooldown" warn must not fire in this case —
/// firing it would tell operators the cooldown was applied when in
/// fact the runner state is unchanged.
#[test]
#[allow(clippy::expect_used, clippy::unwrap_used)]
fn record_rate_limit_skips_warn_when_existing_longer_cooldown_kept() {
    let runner = ClaudeCodeRunner::new(RunnerConfig::new("primary", 1, fake_logs_dir()));
    // Pre-seed a longer cooldown: 2h precise > 1h fallback.
    let longer = Utc::now() + chrono::Duration::seconds(7200);
    runner.record_rate_limit(RateLimitKind::WeeklyQuota, Some(longer));

    let (sub, events) = CapturingSubscriber::new();
    tracing::subscriber::with_default(sub, || {
        // Imprecise hit arrives: fallback computes 1h, but the
        // existing 2h cooldown wins the later-window guard.
        runner.record_rate_limit(RateLimitKind::TokenQuota, None);
    });

    let captured = events.lock().expect("events mutex").clone();
    let fallback_warns: Vec<&String> = captured.iter().filter(|s| s.contains("applying")).collect();
    assert!(
        fallback_warns.is_empty(),
        "no `applying` warn should fire when existing longer cooldown is kept (got {captured:?})",
    );

    // Sanity check: the existing longer cooldown survived.
    let snap = runner
        .cooldown_snapshot()
        .expect("cooldown should still be recorded");
    assert_eq!(snap.1, RateLimitKind::WeeklyQuota);
    let delta = (snap.0 - longer).num_seconds().abs();
    assert!(
        delta < 5,
        "existing cooldown should be unchanged (drift {delta}s)",
    );
}
