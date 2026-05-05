//! S1 spike harness — Claude Code rate-limit signal detection.
//!
//! Issue: <https://github.com/kyuki3rain/cupola/issues/48>
//! Task source: `docs/tasks.md` S1.
//!
//! These tests load the real `claude --print --output-format json`
//! output captured under known error states (the `result_*.json`
//! fixtures in `tests/fixtures/claude_code/`) and feed them to the
//! matcher so the contract is exercised end-to-end on the same JSON
//! shape an adapter slice will see at runtime. The unit tests
//! co-located with the matcher itself cover field-level decisions; this
//! suite covers the full envelope.
//!
//! Provenance for each fixture is documented in
//! `tests/fixtures/claude_code/README.md`. The 401 envelope is a real
//! capture; the 429 envelopes are synthesised from verbatim strings
//! published in Anthropic's own issue tracker / support docs, which is
//! the most authoritative substitute for a live quota hit at spike
//! time.

use cupola::adapter::outbound::claude_code_rate_limit::detect_rate_limit;
use cupola::application::port::agent_runner::{RateLimitHit, RateLimitKind};
use serde_json::Value;

type TestResult = Result<(), Box<dyn std::error::Error>>;

const REAL_401_INVALID_API_KEY: &str =
    include_str!("fixtures/claude_code/result_401_invalid_api_key.json");
const SYNTH_429_FIVE_HOUR_LIMIT: &str =
    include_str!("fixtures/claude_code/result_429_five_hour_limit.json");
const SYNTH_429_SERVER_BURST_LIMIT: &str =
    include_str!("fixtures/claude_code/result_429_server_burst_limit.json");
const SYNTH_429_WEEKLY_QUOTA: &str =
    include_str!("fixtures/claude_code/result_429_weekly_quota.json");
const SYNTH_200_SUCCESS: &str = include_str!("fixtures/claude_code/result_200_success.json");

fn parse(fixture: &str) -> Result<Value, serde_json::Error> {
    serde_json::from_str(fixture)
}

fn classify(fixture: &str) -> Result<RateLimitHit, Box<dyn std::error::Error>> {
    let event = parse(fixture).map_err(|e| -> Box<dyn std::error::Error> {
        format!("fixture must be valid JSON: {e}").into()
    })?;
    match detect_rate_limit(&event) {
        Some(hit) => Ok(hit),
        None => Err("expected detect_rate_limit to classify fixture as a rate-limit hit".into()),
    }
}

/// Real-capture negative case: a 401 from an invalid `ANTHROPIC_API_KEY`
/// must never be classified as a rate-limit hit. This is the load-bearing
/// guard against the adapter triggering a runner-wide cooldown on what is
/// actually an auth-config problem an operator needs to fix immediately.
#[test]
fn real_401_invalid_api_key_envelope_is_not_a_rate_limit() -> TestResult {
    let event = parse(REAL_401_INVALID_API_KEY)?;
    if let Some(hit) = detect_rate_limit(&event) {
        return Err(format!(
            "401 auth failure must not be classified as a rate-limit, got {hit:?}",
        )
        .into());
    }
    Ok(())
}

/// 5-hour window hit (the FiveHourWindow variant of `RateLimitKind`).
/// Source string: anthropics/claude-code#6457 ("5-hour limit reached ∙
/// resets 12pm"). The informal `"resets 12pm"` is deliberately not
/// parsed — the architecture doc allows a 1-hour fallback when the
/// adapter cannot extract a precise reset time.
#[test]
fn synthesised_five_hour_window_classifies_correctly() -> TestResult {
    let hit = classify(SYNTH_429_FIVE_HOUR_LIMIT)?;
    assert_eq!(hit.kind, RateLimitKind::FiveHourWindow);
    if hit.until.is_some() {
        return Err(format!(
            "informal 'resets 12pm' must not be parsed into a precise until, got {:?}",
            hit.until,
        )
        .into());
    }
    Ok(())
}

/// Server-side burst limit (issue #53922): the message itself states
/// "(not your usage limit)". This must classify as a rate-limit hit
/// (so the cooldown machinery still engages) but with the
/// `Other("server_burst_limit")` label, not as a window/quota — the
/// distinction matters for any future telemetry that wants to separate
/// transient server-side throttling from real usage limits.
#[test]
fn synthesised_server_burst_limit_classifies_as_other() -> TestResult {
    let hit = classify(SYNTH_429_SERVER_BURST_LIMIT)?;
    match hit.kind {
        RateLimitKind::Other(label) if label == "server_burst_limit" => Ok(()),
        other => Err(format!(
            "expected RateLimitKind::Other(\"server_burst_limit\"), got {other:?}"
        )
        .into()),
    }
}

/// Weekly / longer-window usage limit. The documented Anthropic
/// wording carries an explicit RFC3339 timestamp after `"after "`;
/// the matcher must round-trip that into `until` so the runner can
/// avoid the 1-hour fallback when a precise reset is available.
#[test]
fn synthesised_weekly_quota_with_rfc3339_until_round_trips_through_matcher() -> TestResult {
    let hit = classify(SYNTH_429_WEEKLY_QUOTA)?;
    assert_eq!(hit.kind, RateLimitKind::WeeklyQuota);
    let until = match hit.until {
        Some(ts) => ts,
        None => {
            return Err("RFC3339 timestamp in 'after <ts>' must round-trip into until".into());
        }
    };
    assert_eq!(
        until.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        "2026-05-08T16:00:00Z",
    );
    Ok(())
}

/// Negative companion to the 429 cases: a clean success envelope must
/// not classify as a rate-limit hit. Without this assertion a refactor
/// that defaulted `is_error` to `true` would silently mark every
/// successful run as rate-limited and freeze the runner pool.
#[test]
fn synthesised_success_envelope_is_not_a_rate_limit() -> TestResult {
    let event = parse(SYNTH_200_SUCCESS)?;
    if let Some(hit) = detect_rate_limit(&event) {
        return Err(format!(
            "successful exits must not be classified as rate-limited, got {hit:?}",
        )
        .into());
    }
    Ok(())
}
