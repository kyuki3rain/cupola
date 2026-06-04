# Claude Code rate-limit output fixtures

These fixtures back the **S1 spike** (`docs/tasks.md` S1 / issue #48): capture
real quota and window error output and lock the matcher contract for
`docs/architecture/agent-runner.md`'s `RateLimitKind`.

The Claude Code CLI is invoked by the cupola adapter in headless mode
(`claude --print --output-format json` or `--output-format stream-json`),
which emits a structured JSON `result` event on stdout carrying:

- `is_error: bool`
- `api_error_status: <integer>` — HTTP-style status from the upstream API
  call (e.g. `401`, `429`)
- `result: <string>` — human-readable error / completion text
- `subtype`, `stop_reason`, `session_id`, `usage`, etc.

The matcher contract is therefore **a function from one such `result`
JSON value to `Option<RateLimitHit>`**, classified by `api_error_status`
plus pattern-matching on `result` text for window kind.

## Sample provenance

| File | Provenance | Use |
|------|------------|-----|
| `result_401_invalid_api_key.json` | **Real capture** from `claude --bare -p --output-format json "say hi"` with an intentionally invalid `ANTHROPIC_API_KEY` (Claude Code 2.1.123, May 2026) | Negative case — proves the matcher does not over-classify HTTP auth failures as rate limits |
| `result_429_five_hour_limit.json` | **Synthetic**, `result` field text `"5-hour limit reached ∙ resets 12pm"` is the verbatim string reported in [anthropics/claude-code#6457](https://github.com/anthropics/claude-code/issues/6457) by the issue author with screenshots; surrounding fields adapted from the captured 401 envelope | Positive case — `RateLimitKind::FiveHourWindow` |
| `result_429_server_burst_limit.json` | **Synthetic**, `result` text `"API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited"` is the verbatim string from [anthropics/claude-code#53922](https://github.com/anthropics/claude-code/issues/53922) (reproduced by the issue author across many sessions) | Positive case — `RateLimitKind::Other("server_burst_limit")`. **Distinct from window/quota**: per the issue, the message itself states "not your usage limit", so this is a transient server-side burst limiter, not a workflow-level cooldown |
| `result_429_weekly_quota.json` | **Synthetic**, `result` text `"Claude AI usage limit reached, please try again after 2026-05-08T16:00:00Z"` is the documented format from the Anthropic support docs ("How do usage and length limits work?") | Positive case — `RateLimitKind::WeeklyQuota` |
| `result_429_hit_your_limit.json` | **Real capture** from `claude --print --output-format json "say hi"` once past quota, contributed via [issue #113](https://github.com/kyuki3rain/cupola/issues/113) (2026-06-04). `result` text `"You've hit your limit · resets 1:10pm (Asia/Tokyo)"` is the verbatim headless stdout | Positive case — `RateLimitKind::FiveHourWindow`. The first end-to-end headless 429 capture; the same-day clock-time reset denotes the 5-hour rolling window |
| `result_200_success.json` | **Synthetic**, mimics a successful run envelope | Negative case — non-error `result` events must classify as `None` |

The synthetic fixtures keep their `result` text **byte-for-byte** identical to
the documented strings in the linked issues / docs. The non-`result` fields
(timing, session_id, uuid) are sample values — they do not affect matcher
behavior, which keys exclusively off `api_error_status` + `result`.

## Re-verification path

The first end-to-end headless 429 capture has landed:
`result_429_hit_your_limit.json` is verbatim stdout from
`claude --print --output-format json` once past quota (issue #113). Its
wording — `"You've hit your limit · resets 1:10pm (Asia/Tokyo)"` — differs
from the older synthetic `"5-hour limit reached ∙ resets 12pm"` string, so
the matcher gained a dedicated `"hit your limit"` branch to classify it as
`FiveHourWindow`.

The remaining 5-hour-window, server-burst-limit, and weekly-quota strings
are still sourced from public Anthropic-owned issue trackers and support
docs and have not been captured end-to-end through
`--print --output-format json` — the original reporters were running
interactive Claude Code, not headless. The three synthetic 429 fixtures
(`result_429_five_hour_limit.json`, `result_429_server_burst_limit.json`,
`result_429_weekly_quota.json`) therefore still need a live headless
capture. To close that gap, a follow-up spike (or natural occurrence
during dogfooding) should capture the real headless JSON emitted on each
error class and replace the synthetic samples here with verbatim captures.
The current matcher tests will continue to pass against verbatim captures
so long as the documented `result` text remains stable; if Anthropic
changes the wording, the matcher needs to be updated and the new sample
replaces the synthetic one.
