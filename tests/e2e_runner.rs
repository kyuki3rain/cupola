//! E2E scenarios with the `runner` tag.
//!
//! Covers S14 (runner pool concurrency cap). S05 and S08 are also
//! tagged `runner` but their primary tag is `polling`, so they live
//! in `tests/e2e_polling.rs`. Run via `devbox run -- e2e --tag runner`.

mod e2e;

use std::collections::HashSet;
use std::fs;
use std::time::{Duration, Instant};

use anyhow::{Context, anyhow};

use e2e::daemon::{DaemonOpts, DaemonSupervisor, gh_auth_token};
use e2e::env::TestEnv;
use e2e::{E2eError, ensure_success, prereqs, run_scenario};

/// S14 — Runner pool concurrency cap.
///
/// Per `docs/testing/e2e-strategy.md §7 S14`:
///
/// Setup
/// - Render `cupola.toml` with the single `[[agent.runners]]`
///   entry overridden to `max_concurrent = 2`.
/// - Create three trusted `agent:ready` issues back-to-back.
///
/// Operations: observe `process_runs.state='Running'` counts via
/// polled SQLite queries while the daemon runs.
///
/// Two assertions:
/// - At **no** observation does the running-count exceed 2.
/// - The third issue stays out of the running set until one of the
///   first two completes (i.e. `process_runs.state` for issue 3 is
///   never `Running` while issues 1 and 2 are both running).
///
/// **Real `claude` is intentionally NOT a prereq** — the body uses
/// `fake_claude_success.sh` for all three spawns. The fake shim
/// returns near-instantly, so the "two concurrent at any moment"
/// observation needs a tight sampling cadence (the polling
/// observation loop runs every 200 ms) and a small but real backlog
/// — three issues created back-to-back guarantee the third has to
/// wait for the first two to clear their slot.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag runner`"]
fn s14_runner_pool_concurrency_cap() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S14.runner_pool_cap", || {
        prereqs::require_gh_authenticated()?;
        prereqs::require_delete_repo_scope()?;

        let mut env = TestEnv::with_ephemeral_repo()?;
        let (owner, name) = {
            let repo = env
                .ephemeral_repo()
                .ok_or_else(|| anyhow!("with_ephemeral_repo returned env without repo"))?;
            repo.create_default_labels()?;
            (repo.owner().to_owned(), repo.name().to_owned())
        };

        if let Err(e) = ensure_success(&env.run_cupola(&["init"])?, "cupola init") {
            env.preserve_repo();
            return Err(e);
        }
        // max_concurrent = 2 is the cap under test.
        let cfg = e2e::render::cupola_toml(&owner, &name, 30, 2, None);
        fs::write(env.work_dir().join(".cupola/cupola.toml"), cfg)
            .context("write rendered cupola.toml")?;

        let shim_bin_dir = e2e::driver::install_fake_claude_shim(&env, "fake_claude_success.sh")?;

        let token = gh_auth_token()?;
        let mut daemon = DaemonSupervisor::start(
            &env,
            DaemonOpts {
                polling_interval_secs: Some(30),
                github_token: Some(token),
                path_prefix: Some(shim_bin_dir),
                ..Default::default()
            },
        )?;

        // Create the three issues back-to-back so they enter the
        // queue inside the same polling cycle. Each issue is a Light
        // job — the runner cap is the only gating constraint.
        let mut issue_numbers: Vec<u64> = Vec::with_capacity(3);
        for i in 0..3 {
            let n = env
                .ephemeral_repo()
                .ok_or_else(|| anyhow!("ephemeral repo gone mid-scenario"))?
                .create_issue(
                    &format!("S14 backlog #{i}"),
                    "fake-claude smoke for S14 concurrency cap",
                    "agent:ready,weight:light",
                )?;
            issue_numbers.push(n);
        }

        // Sample loop: until all three issues clear the daemon's
        // attention (each lands in some non-`Running` state) or the
        // deadline elapses, check the running set every 200 ms and
        // (1) assert the cap is respected, (2) collect the set of
        // issues that ever appeared as `Running` simultaneously with
        // each pair. The 200 ms cadence is well under the typical
        // ~1 s end-to-end fake-shim spawn so we are guaranteed to
        // observe at least one `Running` snapshot per spawn.
        let deadline = Instant::now() + Duration::from_secs(10 * 60);
        let mut max_running_observed: u64 = 0;
        // Tripped when the third issue is observed Running while
        // BOTH of the first two are also Running — the slot-cap
        // violation the scenario is designed to catch. Running
        // concurrently with just one of the earlier two is the
        // expected steady state under max_concurrent=2 (one of the
        // first pair has finished and freed its slot).
        let mut third_concurrent_with_pair = false;
        let issue_set: HashSet<u64> = issue_numbers.iter().copied().collect();
        let first = issue_numbers[0];
        let second = issue_numbers[1];
        let third = issue_numbers[2];

        loop {
            let conn = e2e::sqlite::open_ro(env.work_dir())?;
            let running_count = e2e::sqlite::count_total_running_process_runs(&conn)?;
            max_running_observed = max_running_observed.max(running_count);
            if running_count > 2 {
                let _ = daemon.stop();
                env.preserve_repo();
                return Err(E2eError::Fail(anyhow!(
                    "runner-pool cap violated: observed {running_count} concurrent Running rows; \
                     cap was max_concurrent=2",
                )));
            }
            let running = e2e::sqlite::running_issue_numbers(&conn)?;
            let running_in_set: HashSet<u64> = running
                .iter()
                .copied()
                .filter(|n| issue_set.contains(n))
                .collect();
            if running_in_set.contains(&third)
                && running_in_set.contains(&first)
                && running_in_set.contains(&second)
            {
                // All three Running simultaneously — the third has
                // jumped its slot. Under max_concurrent=2 the third
                // must wait until at least one of the first two
                // completes. Note: this overlaps with the global
                // `running_count > 2` cap check above, but the
                // subset-scoped variant guards against a subtle
                // scheduling bug where the third is admitted while
                // the first two are still Running and the count cap
                // is briefly observed at exactly 3 — by checking
                // membership on our specific issue set we surface
                // the violation independent of any unrelated rows
                // that might happen to share the DB.
                third_concurrent_with_pair = true;
            }
            // Settled when every issue has reached
            // `DesignReviewWaiting` (or further) — no more Running
            // rows for these issues mean the runner-pool cap has
            // played out completely.
            let all_settled = issue_numbers.iter().try_fold(true, |acc, n| {
                let st = e2e::sqlite::issue_state(&conn, *n)?;
                Ok::<bool, E2eError>(acc && st.as_deref() == Some("DesignReviewWaiting"))
            })?;
            drop(conn);
            if all_settled {
                break;
            }
            if Instant::now() > deadline {
                let _ = daemon.stop();
                env.preserve_repo();
                return Err(E2eError::Fail(anyhow!(
                    "S14 deadline elapsed before all three issues reached \
                     DesignReviewWaiting; max running observed was {max_running_observed}",
                )));
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        let _ = daemon.stop();

        if third_concurrent_with_pair {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "expected the third issue to wait until at least one of the first two cleared \
                 its slot; observed all three Running concurrently",
            )));
        }

        // Sanity tail: we must have observed at least one `Running`
        // snapshot. A zero observation would mean the polling cadence
        // missed every spawn — the assertion above would still pass
        // trivially, so guard against that silent-PASS failure mode.
        if max_running_observed == 0 {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "never observed a Running process_runs row across the entire S14 run; \
                 the cap-respected assertion would be vacuous — investigate sampling timing",
            )));
        }
        Ok(())
    })
}
