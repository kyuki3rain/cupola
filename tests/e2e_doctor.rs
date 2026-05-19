//! E2E scenarios with the `doctor` tag.
//!
//! Run via `devbox run -- e2e --tag doctor`, which expands to
//! `cargo test --release --test e2e_doctor -- --ignored --test-threads=1`.
//! S01's doctor-green leg lives in `tests/e2e_init.rs` (per the
//! strategy doc's "primary tag" rule, since S01 starts from init).
//! This file owns S02 (doctor red on missing token).
//!
//! See `docs/testing/e2e-strategy.md` for the strategy this implements.

mod e2e;

use std::fs;

use anyhow::{Context, anyhow};

use e2e::{E2eError, ensure_success, env::TestEnv, file_snapshot, run_scenario};

/// S02 — Doctor red on missing token.
///
/// Per `docs/testing/e2e-strategy.md §7 S02`:
/// - Preconditions: S01 prerequisites met; runner unsets
///   `GH_TOKEN`/`GITHUB_TOKEN` and points `HOME` at a directory with
///   no `gh` config for the duration of this scenario.
/// - Operations: `cupola doctor`.
/// - Expected: exit code 1; **stdout** contains the rendered report
///   with a `❌` for the tracker-token Start Readiness item naming
///   the missing token; `.cupola/cupola.db` is unchanged on disk
///   (checksum identical to S01 end state).
///
/// `TestEnv::cupola()` isolates `HOME` and (since the §5.10 scrub
/// landed) also removes `GH_TOKEN`/`GITHUB_TOKEN` from the child's
/// env, so the "unset and isolated" precondition is automatic.
///
/// **Status note (2026-05-19):** this scenario surfaces a production
/// bug (BUG-01 in the E2E report): `cupola doctor` panics whenever
/// `cupola.toml` is configured with `tracker.kind = "github"`, because
/// `run_doctor_from_cwd` constructs the Octocrab tracker outside the
/// tokio runtime. The test asserts the spec's behaviour (exit 1 +
/// rendered tracker-token row), so it will FAIL until BUG-01 is fixed
/// — that's the intent. Do not "fix" by relaxing the assertion.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag doctor`"]
fn s02_doctor_red_on_missing_token() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S02.doctor_red_missing_token", || {
        let env = TestEnv::local()?;
        ensure_success(&env.run_cupola(&["init"])?, "cupola init")?;

        // Render a github-flavoured config so doctor actually exercises
        // the tracker-token row. owner/repo are placeholders — the
        // scenario's point is that no token resolves, not that the repo
        // exists.
        let config_path = env.work_dir().join(".cupola/cupola.toml");
        let cfg = e2e::render::cupola_toml("e2e-owner", "e2e-repo", 30, 1, None);
        fs::write(&config_path, cfg).context("write rendered cupola.toml")?;

        // Snapshot the DB before invoking doctor — the spec demands
        // bit-identical bytes afterwards, so the test must capture
        // both content and mtime up front.
        let db_path = env.work_dir().join(".cupola/cupola.db");
        let db_before = file_snapshot(&db_path)?;

        let out = env.run_cupola(&["doctor"])?;
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();

        // Per docs/commands/doctor.md and the spec: exit 1 on
        // start-readiness Fail. A panic exit (101) means BUG-01 fired
        // before the report rendered — flag it explicitly so the
        // failure message points at the right cause.
        match out.status.code() {
            Some(1) => {}
            Some(101) => {
                return Err(E2eError::Fail(anyhow!(
                    "cupola doctor panicked (exit 101) — BUG-01: tracker built outside tokio \
                     runtime.\nstderr:\n{stderr}"
                )));
            }
            other => {
                return Err(E2eError::Fail(anyhow!(
                    "expected exit 1 from `cupola doctor`, got {:?}; stdout=\n{stdout}\nstderr=\n{stderr}",
                    other,
                )));
            }
        }

        // The tracker-token row is the canonical "❌ token missing"
        // marker. Detecting it via substring keeps the assertion
        // independent of the exact wording (`gh-token`, `GH_TOKEN`, …).
        if !stdout.contains("tracker token") || !stdout.contains("❌") {
            return Err(E2eError::Fail(anyhow!(
                "doctor output missing `tracker token` ❌ row; stdout:\n{stdout}",
            )));
        }
        if !stdout.contains("Start Readiness") {
            return Err(E2eError::Fail(anyhow!(
                "doctor output missing Start Readiness header; stdout:\n{stdout}",
            )));
        }

        // Spec: cupola doctor must not mutate the DB.
        let db_after = file_snapshot(&db_path)?;
        if db_after != db_before {
            return Err(E2eError::Fail(anyhow!(
                "cupola doctor mutated .cupola/cupola.db (bytes or mtime changed)",
            )));
        }
        Ok(())
    })
}
