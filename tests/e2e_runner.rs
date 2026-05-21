//! E2E scenarios with the `runner` tag.
//!
//! Covers S14 (runner pool concurrency cap). S05 and S08 are also
//! tagged `runner` but their primary tag is `polling`, so they live
//! in `tests/e2e_polling.rs`. Run via `devbox run -- e2e --tag runner`.

mod e2e;

use e2e::{E2eError, prereqs, run_scenario};

/// S14 — Runner pool concurrency cap.
///
/// Per `docs/testing/e2e-strategy.md §7 S14`:
///
/// Setup
/// - Render `cupola.toml` with the single `[[agent.runners]]`
///   entry overridden to `max_concurrent = 2`
///   (`tests/e2e/render.rs::cupola_toml` already accepts the
///   parameter — no new helper needed).
/// - Create three trusted `agent:ready` issues back-to-back.
///
/// Operations: observe `process_runs.state='Running'` counts via
/// polled SQLite queries (`tests/e2e/sqlite.rs::open_ro` +
/// `tests/e2e/wait.rs::poll_until`) while the daemon runs.
///
/// Two assertions:
/// - At **no** observation does the running-count exceed 2.
/// - The third issue stays `Idle` until one of the first two
///   completes (i.e. `process_runs.state` for issue 3 is never
///   `Running` while issues 1 and 2 are both running).
///
/// **Real `claude` IS a prereq** — three concurrent spawns.
///
/// Runs against a real ephemeral repo + real Claude. The daemon
/// supervisor (`tests/e2e/daemon.rs`) and render/sqlite helpers are
/// wired; the runner CLI flags were migrated to the slash-command
/// shape in issue #207. SKIPs cleanly when `gh` is missing, `gh
/// auth status` fails, the `delete_repo` scope is absent, or
/// `claude --version` does not succeed — that is the full set of
/// preflight gates wired below. Note that there is no `claude
/// login` probe today: an installed-but-unauthenticated `claude`
/// passes preflight and then returns `{"is_error": true, "result":
/// "Not logged in"}` from inside the daemon's HOME isolation. That
/// macOS Keychain reach failure mode (#212) is resolved by routing
/// preflight through `fake_claude_success.sh`. The remaining
/// blocker for flipping S14 is #213: `adapter/outbound/claude_code.
/// rs` returns `parsed_output=None` unconditionally, so the daemon
/// cannot drive any issue through Design → DesignReviewWaiting and
/// the runner-pool cap can't be observed.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag runner`"]
fn s14_runner_pool_concurrency_cap() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S14.runner_pool_cap", || {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;
        prereqs::require_claude_cli()?;
        Err(E2eError::Skip(
            "S14 needs three concurrent claude spawns under a supervised daemon. Credential \
             gap is resolved by fake_claude_success.sh (#212), but #213 (per-skill output \
             parser returns parsed_output=None) still blocks Design → DesignReviewWaiting, \
             so the runner-pool cap can't be observed. Render and sqlite helpers are already \
             wired."
                .into(),
        ))
    })
}
