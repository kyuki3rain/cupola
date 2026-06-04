//! Claude Code rate-limit matcher — **S1 spike output**.
//!
//! Issue: <https://github.com/kyuki3rain/cupola/issues/48>
//! Task source: `docs/tasks.md` S1.
//!
//! This module is a **spike artefact**. It locks the matcher contract that
//! a future Claude Code adapter slice will use to translate runtime output
//! into the [`RateLimitHit`] surface defined by
//! `docs/architecture/agent-runner.md`. The function is intentionally
//! *not* wired into [`crate::adapter::outbound::claude_code::ClaudeCodeHandle`]
//! yet — that integration belongs to a downstream production slice that
//! also adds the bounded tail buffer the architecture doc calls for.
//!
//! # Headless output contract (verified May 2026, Claude Code 2.1.123)
//!
//! Cupola spawns Claude Code with `--print` plus either
//! `--output-format json` or `--output-format stream-json`. In both modes
//! the authoritative trailer is one JSON object of shape
//! `{ "type": "result", "subtype": "success", ... }` carrying:
//!
//! - `is_error`: boolean — true for any non-clean exit (auth failure,
//!   rate limit, network error, etc.)
//! - `api_error_status`: integer — HTTP-style status from the upstream
//!   API call (e.g. `401` auth failure, `429` rate limit). Absent on
//!   the success path
//! - `result`: string — human-readable error / completion text. For
//!   rate-limit hits this carries the wording shown in the interactive
//!   TUI (e.g. `"5-hour limit reached ∙ resets 12pm"`)
//!
//! The 401 envelope was captured end-to-end by running
//! `claude --bare -p --output-format json "say hi"` with an intentionally
//! invalid `ANTHROPIC_API_KEY`. The `result_429_hit_your_limit.json`
//! envelope is a **real headless 429 capture** contributed via issue #113
//! (`claude --print --output-format json "say hi"` once past quota,
//! `"You've hit your limit · resets 1:10pm (Asia/Tokyo)"`). The remaining
//! 429 envelopes are synthesised from verbatim user-reported strings in
//! [`anthropics/claude-code#6457`](https://github.com/anthropics/claude-code/issues/6457)
//! (5-hour window) and
//! [`anthropics/claude-code#53922`](https://github.com/anthropics/claude-code/issues/53922)
//! (server-side burst limiter), plus the documented "usage limit reached,
//! please try again after <time>" wording from Anthropic's support docs
//! (weekly quota). See `tests/fixtures/claude_code/README.md` for the
//! provenance table and the re-verification path that replaces the
//! remaining synthetic fixtures with real captures once a live quota hit
//! is observed under headless mode.
//!
//! # Why this is a spike, not production code
//!
//! - The bounded tail buffer that replaces [`tokio::io::sink`] in the
//!   `claude_code` adapter is not yet implemented — the production
//!   integration depends on that buffer being merged.
//! - Three of the 429-class fixture `result` strings (older 5-hour
//!   window wording, server-side burst limit, weekly quota) are
//!   documented in public Anthropic-owned sources but not yet captured
//!   live in headless JSON. The 401 envelope and the
//!   `result_429_hit_your_limit.json` envelope (issue #113) are real
//!   headless captures. The matcher contract holds against the
//!   documented strings today; the production slice should re-verify the
//!   remaining synthetic 429 cases against live captures.
//! - No reset-time parser is locked here — the architecture doc allows a
//!   conservative 1-hour fallback when an adapter cannot extract a
//!   precise `until`, so this matcher returns `until: None` for the
//!   informal `"resets 12pm"` form and only sets `until` when the
//!   payload carries an unambiguous RFC3339 timestamp.
//!
//! # R-AR.14 fallback policy ownership
//!
//! The matcher only **detects** a rate-limit hit; it does not own the
//! cooldown duration. When this matcher returns `until: None`, the
//! runner-side method
//! [`crate::adapter::outbound::claude_code_runner::ClaudeCodeRunner::record_rate_limit`]
//! substitutes the conservative 1-hour fallback and emits a
//! `tracing::warn!` so the imprecision is auditable per
//! `docs/requirements.md` R-AR.14. Keep the split intentional: the
//! matcher stays pure (input → classification), and policy lives in
//! the runner where it can be tested against the cooldown state.

// Issue #121 wires this matcher into `claude_code::ClaudeCodeHandle::wait`.
// The previous `#![allow(dead_code)]` lives in git history; the function
// is no longer dead.

use chrono::{DateTime, Utc};
use serde_json::Value;

use crate::application::port::agent_runner::{RateLimitHit, RateLimitKind};

/// HTTP status the upstream API returns on rate-limit refusal. The
/// matcher requires this to match before scanning `result` text — a
/// 401 / 500 / network-flake response with similar wording must not be
/// classified as a rate limit.
const HTTP_STATUS_RATE_LIMITED: i64 = 429;

/// Classify one Claude Code `--print --output-format json` `result`
/// event into a [`RateLimitHit`], or `None` if the event is not a
/// rate-limit hit.
///
/// The function is total: any input that does not match the rate-limit
/// shape returns `None`. Callers should pass the final `result` event;
/// for stream-json output the caller is responsible for picking the
/// last `type: "result"` JSON object out of the NDJSON stream before
/// invoking the matcher.
///
/// **Classification rules (in order):**
///
/// 1. `is_error == true` and `api_error_status == 429` are required.
///    Anything else returns `None` (success runs, auth failures, server
///    errors, network errors).
/// 2. `result` text is matched case-insensitively against window /
///    quota signatures. **The server-burst-limit branch is checked
///    before the "usage limit" branch on purpose**: the verbatim issue
///    #53922 string carries the substring `"(not your usage limit)"`,
///    which would otherwise trip the quota branch and mislabel a
///    transient server burst as a longer-window quota. The order is:
///    - contains `"5-hour"` → [`RateLimitKind::FiveHourWindow`]
///    - contains `"server is temporarily limiting"` or
///      `"not your usage limit"` →
///      [`RateLimitKind::Other`]`("server_burst_limit")`. This case is
///      explicitly *not* a window/quota, per the verbatim text in
///      issue #53922 — but the polling loop's three-paths-one-outcome
///      handling is uniform, so it still surfaces as a rate-limit hit
///    - contains `"hit your limit"` → [`RateLimitKind::FiveHourWindow`].
///      This is the real headless capture from issue #113
///      (`"You've hit your limit · resets 1:10pm (Asia/Tokyo)"`), the
///      generic wording newer Claude Code releases emit for the 5-hour
///      rolling window; its same-day clock-time reset distinguishes it
///      from the weekly cap (which resets on a weekday/date)
///    - contains `"weekly"` *or* `"usage limit"` →
///      [`RateLimitKind::WeeklyQuota`] (covers both the literal
///      `"weekly limit reached"` form and the documented `"Claude AI
///      usage limit reached, please try again after <time>"` form;
///      Anthropic uses both phrasings for the longer-window quota)
///    - otherwise → [`RateLimitKind::Other`]`("unclassified_429")`
/// 3. `until` is best-effort: only an RFC3339 timestamp following
///    `"after "` is parsed. Informal phrases like `"resets 12pm"` are
///    deliberately not parsed; per `docs/architecture/agent-runner.md`
///    the runner falls back to a conservative 1-hour cooldown when no
///    precise hint is available.
pub fn detect_rate_limit(result_event: &Value) -> Option<RateLimitHit> {
    if !result_event.get("is_error").and_then(Value::as_bool)? {
        return None;
    }
    let status = result_event
        .get("api_error_status")
        .and_then(Value::as_i64)?;
    if status != HTTP_STATUS_RATE_LIMITED {
        return None;
    }
    let text = result_event.get("result").and_then(Value::as_str)?;
    let lower = text.to_ascii_lowercase();

    let kind = if lower.contains("5-hour") {
        RateLimitKind::FiveHourWindow
    } else if lower.contains("server is temporarily limiting")
        || lower.contains("not your usage limit")
    {
        // Must precede the "usage limit" / "hit your limit" branches —
        // the verbatim issue #53922 message includes "(not your usage
        // limit)" and would otherwise mis-classify as a quota/window.
        RateLimitKind::Other("server_burst_limit".to_string())
    } else if lower.contains("hit your limit") {
        // Real headless capture (issue #113):
        // "You've hit your limit · resets 1:10pm (Asia/Tokyo)". Newer
        // Claude Code releases emit this generic wording in place of the
        // older "5-hour limit reached" string. The reset hint is a
        // same-day *clock time* ("resets 1:10pm"), which denotes the
        // 5-hour rolling window — the weekly cap instead resets on a
        // weekday/date. The informal clock time is not RFC3339, so
        // `until` stays `None` and the runner applies its 1-hour
        // fallback cooldown (same cooldown a WeeklyQuota mislabel would
        // produce, since neither carries a parseable timestamp here).
        RateLimitKind::FiveHourWindow
    } else if lower.contains("weekly") || lower.contains("usage limit") {
        // "weekly" covers any "weekly limit reached" wording; "usage
        // limit" covers the documented `"Claude AI usage limit
        // reached, please try again after <time>"` form. Both fall
        // into the same WeeklyQuota bucket because Anthropic's longer
        // quota window is communicated through both phrasings.
        RateLimitKind::WeeklyQuota
    } else {
        RateLimitKind::Other("unclassified_429".to_string())
    };

    let until = parse_until_after(text);
    Some(RateLimitHit { kind, until })
}

/// Pull an RFC3339 timestamp following `"after "` out of the result
/// text. Returns `None` for informal phrasings (e.g. `"resets 12pm"`)
/// — the runner-side cooldown then defaults to the conservative
/// 1-hour fallback per `docs/architecture/agent-runner.md` §
/// "Detection responsibility".
fn parse_until_after(text: &str) -> Option<DateTime<Utc>> {
    let lower = text.to_ascii_lowercase();
    let needle = "after ";
    let start = lower.find(needle)? + needle.len();
    let remainder = text.get(start..)?;
    // Take everything up to the first whitespace / sentence terminator —
    // the documented form is `"... after 2026-05-08T16:00:00Z"` so a
    // trailing period or comma would otherwise be consumed by chrono.
    let token: &str = remainder
        .split(|c: char| c.is_whitespace() || matches!(c, '.' | ',' | ';' | ':' if false))
        .next()?;
    let token = token.trim_end_matches(['.', ',', ';']);
    DateTime::parse_from_rfc3339(token)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn result_with(is_error: bool, api_error_status: Option<i64>, text: &str) -> Value {
        let mut obj = serde_json::json!({
            "type": "result",
            "is_error": is_error,
            "result": text,
        });
        if let Some(s) = api_error_status {
            obj["api_error_status"] = Value::from(s);
        }
        obj
    }

    #[test]
    fn success_event_classifies_as_not_rate_limited() {
        let v = result_with(false, None, "Done.");
        assert!(detect_rate_limit(&v).is_none());
    }

    #[test]
    fn auth_failure_401_is_not_a_rate_limit() {
        let v = result_with(true, Some(401), "Invalid API key · Fix external API key");
        assert!(
            detect_rate_limit(&v).is_none(),
            "401 must never be classified as a rate limit",
        );
    }

    #[test]
    fn five_hour_window_429_classifies_as_five_hour_window() {
        let v = result_with(true, Some(429), "5-hour limit reached ∙ resets 12pm");
        let hit = detect_rate_limit(&v).expect("expected rate-limit classification");
        assert_eq!(hit.kind, RateLimitKind::FiveHourWindow);
        assert!(
            hit.until.is_none(),
            "informal 'resets 12pm' must not be parsed — the runner uses \
             the 1-hour fallback cooldown per the architecture doc",
        );
    }

    #[test]
    fn server_burst_limit_429_classifies_as_other_not_quota() {
        let v = result_with(
            true,
            Some(429),
            "API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited",
        );
        let hit = detect_rate_limit(&v).expect("expected rate-limit classification");
        match hit.kind {
            RateLimitKind::Other(label) => {
                assert_eq!(label, "server_burst_limit");
            }
            other => panic!("expected RateLimitKind::Other, got {other:?}"),
        }
    }

    #[test]
    fn weekly_usage_limit_429_with_rfc3339_until_parses_until() {
        let v = result_with(
            true,
            Some(429),
            "Claude AI usage limit reached, please try again after 2026-05-08T16:00:00Z",
        );
        let hit = detect_rate_limit(&v).expect("expected rate-limit classification");
        assert_eq!(hit.kind, RateLimitKind::WeeklyQuota);
        let until = hit
            .until
            .expect("RFC3339 timestamp must round-trip into until");
        assert_eq!(
            until.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "2026-05-08T16:00:00Z",
        );
    }

    #[test]
    fn hit_your_limit_429_classifies_as_five_hour_window() {
        // Real headless capture wording (issue #113). The matcher must
        // recognise this generic "you've hit your limit" phrasing — the
        // older "5-hour" literal is absent — and bucket it as the 5-hour
        // rolling window based on its same-day clock-time reset.
        let v = result_with(
            true,
            Some(429),
            "You've hit your limit · resets 1:10pm (Asia/Tokyo)",
        );
        let hit = detect_rate_limit(&v).expect("expected rate-limit classification");
        assert_eq!(hit.kind, RateLimitKind::FiveHourWindow);
        assert!(
            hit.until.is_none(),
            "informal 'resets 1:10pm (Asia/Tokyo)' must not be parsed — \
             the runner uses the 1-hour fallback cooldown",
        );
    }

    #[test]
    fn unclassified_429_falls_back_to_other_unclassified_label() {
        // No window / quota / burst signature in the text, but the HTTP
        // status is 429. The matcher must still report a rate-limit hit
        // (so the runner's cooldown fires) with a clearly-labelled
        // bucket, not silently swallow the signal as `None`.
        let v = result_with(true, Some(429), "Rate limited.");
        let hit = detect_rate_limit(&v).expect("expected rate-limit classification");
        match hit.kind {
            RateLimitKind::Other(label) => {
                assert_eq!(label, "unclassified_429");
            }
            other => panic!("expected RateLimitKind::Other, got {other:?}"),
        }
    }

    /// Fixture-driven coverage: feed full `result` envelopes captured /
    /// synthesised in `tests/fixtures/claude_code/` through the matcher
    /// so the contract is exercised on the same JSON shape the adapter
    /// will see at runtime. The unit tests above cover field-level
    /// decisions; this sub-module covers full-envelope round-trips.
    ///
    /// Fixture provenance is documented in
    /// `tests/fixtures/claude_code/README.md`. The 401 envelope is a
    /// real headless capture; the 429 envelopes are synthesised from
    /// verbatim strings published in Anthropic's own issue tracker /
    /// support docs.
    mod fixture_round_trip {
        use super::*;

        const REAL_401_INVALID_API_KEY: &str =
            include_str!("../../../tests/fixtures/claude_code/result_401_invalid_api_key.json");
        const SYNTH_429_FIVE_HOUR_LIMIT: &str =
            include_str!("../../../tests/fixtures/claude_code/result_429_five_hour_limit.json");
        const SYNTH_429_SERVER_BURST_LIMIT: &str =
            include_str!("../../../tests/fixtures/claude_code/result_429_server_burst_limit.json");
        const SYNTH_429_WEEKLY_QUOTA: &str =
            include_str!("../../../tests/fixtures/claude_code/result_429_weekly_quota.json");
        const REAL_429_HIT_YOUR_LIMIT: &str =
            include_str!("../../../tests/fixtures/claude_code/result_429_hit_your_limit.json");
        const SYNTH_200_SUCCESS: &str =
            include_str!("../../../tests/fixtures/claude_code/result_200_success.json");

        fn parse(fixture: &str) -> Value {
            serde_json::from_str(fixture).expect("fixture must be valid JSON")
        }

        fn classify(fixture: &str) -> RateLimitHit {
            detect_rate_limit(&parse(fixture))
                .expect("expected detect_rate_limit to classify fixture as a rate-limit hit")
        }

        /// Real-capture negative case: a 401 from an invalid
        /// `ANTHROPIC_API_KEY` must never be classified as a rate-limit
        /// hit. This is the load-bearing guard against the adapter
        /// triggering a runner-wide cooldown on what is actually an
        /// auth-config problem an operator needs to fix immediately.
        #[test]
        fn real_401_invalid_api_key_envelope_is_not_a_rate_limit() {
            let event = parse(REAL_401_INVALID_API_KEY);
            assert!(
                detect_rate_limit(&event).is_none(),
                "401 auth failure must not be classified as a rate-limit",
            );
        }

        /// 5-hour window hit (the FiveHourWindow variant of
        /// `RateLimitKind`). Source string: anthropics/claude-code#6457
        /// ("5-hour limit reached ∙ resets 12pm"). The informal
        /// `"resets 12pm"` is deliberately not parsed — the architecture
        /// doc allows a 1-hour fallback when the adapter cannot extract
        /// a precise reset time.
        #[test]
        fn synthesised_five_hour_window_classifies_correctly() {
            let hit = classify(SYNTH_429_FIVE_HOUR_LIMIT);
            assert_eq!(hit.kind, RateLimitKind::FiveHourWindow);
            assert!(
                hit.until.is_none(),
                "informal 'resets 12pm' must not be parsed into a precise until",
            );
        }

        /// Server-side burst limit (issue #53922): the message itself
        /// states "(not your usage limit)". This must classify as a
        /// rate-limit hit (so the cooldown machinery still engages) but
        /// with the `Other("server_burst_limit")` label, not as a
        /// window/quota — the distinction matters for any future
        /// telemetry that wants to separate transient server-side
        /// throttling from real usage limits.
        #[test]
        fn synthesised_server_burst_limit_classifies_as_other() {
            let hit = classify(SYNTH_429_SERVER_BURST_LIMIT);
            match hit.kind {
                RateLimitKind::Other(label) => {
                    assert_eq!(label, "server_burst_limit");
                }
                other => {
                    panic!("expected RateLimitKind::Other(\"server_burst_limit\"), got {other:?}",)
                }
            }
        }

        /// Weekly / longer-window usage limit. The documented Anthropic
        /// wording carries an explicit RFC3339 timestamp after `"after "`;
        /// the matcher must round-trip that into `until` so the runner
        /// can avoid the 1-hour fallback when a precise reset is
        /// available.
        #[test]
        fn synthesised_weekly_quota_with_rfc3339_until_round_trips_through_matcher() {
            let hit = classify(SYNTH_429_WEEKLY_QUOTA);
            assert_eq!(hit.kind, RateLimitKind::WeeklyQuota);
            let until = hit
                .until
                .expect("RFC3339 timestamp in 'after <ts>' must round-trip into until");
            assert_eq!(
                until.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                "2026-05-08T16:00:00Z",
            );
        }

        /// Real headless capture (issue #113): the verbatim stdout from
        /// `claude --print --output-format json "say hi"` once the
        /// account is past quota — `"You've hit your limit · resets
        /// 1:10pm (Asia/Tokyo)"`. This is the load-bearing real-world
        /// validation of the matcher contract: unlike the synthetic
        /// strings sourced from interactive-mode reports, this envelope
        /// actually flowed through the headless adapter path. It must
        /// classify as the 5-hour rolling window (same-day clock-time
        /// reset) with no precise `until` (the clock time is not
        /// RFC3339, so the runner falls back to its 1-hour cooldown).
        #[test]
        fn real_hit_your_limit_classifies_as_five_hour_window() {
            let hit = classify(REAL_429_HIT_YOUR_LIMIT);
            assert_eq!(hit.kind, RateLimitKind::FiveHourWindow);
            assert!(
                hit.until.is_none(),
                "informal 'resets 1:10pm (Asia/Tokyo)' must not be parsed into a precise until",
            );
        }

        /// Negative companion to the 429 cases: a clean success envelope
        /// must not classify as a rate-limit hit. Without this assertion
        /// a refactor that defaulted `is_error` to `true` would silently
        /// mark every successful run as rate-limited and freeze the
        /// runner pool.
        #[test]
        fn synthesised_success_envelope_is_not_a_rate_limit() {
            let event = parse(SYNTH_200_SUCCESS);
            assert!(
                detect_rate_limit(&event).is_none(),
                "successful exits must not be classified as rate-limited",
            );
        }
    }
}
