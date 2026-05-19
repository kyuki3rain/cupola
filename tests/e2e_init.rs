//! E2E scenarios with the `init` tag.
//!
//! Each scenario is `#[ignore]`'d so regular `cargo test` skips it.
//! Run via `devbox run -- e2e --tag init`, which expands to
//! `cargo test --release --test e2e_init -- --ignored --test-threads=1`.
//!
//! See `docs/testing/e2e-strategy.md` for the strategy this implements.

mod e2e;

use std::fs;

use anyhow::{Context, anyhow};

use e2e::{E2eError, E2eResult, env::TestEnv, run_scenario};

/// First-run smoke test. Exercises that the harness binary discovery
/// is correct, the local TestEnv works, and `cupola init` creates the
/// full bootstrap surface — all against the cargo-built `cupola`
/// binary (release when invoked via `devbox run -- e2e`, debug
/// otherwise).
///
/// This intentionally overlaps with `tests/init_command.rs`'s
/// `init_creates_required_artifacts_in_temp_git_repo`. The
/// integration test exists to catch regressions cheaply; this E2E
/// test is the canary that the *release* binary still works
/// end-to-end after wiring changes in `bootstrap/`.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag init`"]
fn s01_init_creates_workspace() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S01.init_creates_workspace", || {
        let env = TestEnv::local()?;

        let out = env.run_cupola(&["init"])?;
        ensure_success(&out, "cupola init")?;

        let cupola = env.work_dir().join(".cupola");
        for expected in [
            cupola.join("cupola.db"),
            cupola.join("cupola.toml"),
            cupola.join(".gitignore"),
            // `.cupola/settings/.version` is the asset-version marker
            // `init --upgrade` reads to decide whether managed assets
            // need refreshing (see src/application/init/assets.rs).
            cupola.join("settings/.version"),
        ] {
            if !expected.is_file() {
                return Err(E2eError::Fail(anyhow!(
                    "expected file missing after init: {}",
                    expected.display(),
                )));
            }
        }
        for expected in [cupola.join("specs"), cupola.join("settings")] {
            if !expected.is_dir() {
                return Err(E2eError::Fail(anyhow!(
                    "expected directory missing after init: {}",
                    expected.display(),
                )));
            }
        }

        // Strategy doc S01 lists all four skill files explicitly —
        // a missing one would still pass a directory-existence check
        // but break the `/cupola:*` slash commands at runtime.
        let claude_skills = env.work_dir().join(".claude/commands/cupola");
        for skill in [
            claude_skills.join("spec-design.md"),
            claude_skills.join("spec-impl.md"),
            claude_skills.join("fix.md"),
            claude_skills.join("steering.md"),
        ] {
            if !skill.is_file() {
                return Err(E2eError::Fail(anyhow!(
                    "expected skill file missing after init: {}",
                    skill.display(),
                )));
            }
        }

        // The runtime logs directory must NOT be eagerly created;
        // `cupola start` owns that. Catching this here also exercises
        // the integration assertion against the release binary.
        if env.work_dir().join(".cupola/logs").exists() {
            return Err(E2eError::Fail(anyhow!(
                "init must not eagerly create .cupola/logs/",
            )));
        }
        Ok(())
    })
}

/// S01b — `cupola init` is idempotent and preserves user config.
///
/// A second `cupola init` against the same workspace must succeed
/// and must not stomp `.cupola/cupola.toml` after the user has edited
/// it. Integration-level coverage of the same invariant lives in
/// `tests/init_command.rs::init_is_idempotent_and_preserves_user_owned_files`;
/// this E2E variant proves it still holds when the release binary is
/// invoked twice against a hermetic temp tree the way an operator
/// would re-run init after editing config.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag init`"]
fn init_is_idempotent_and_preserves_user_config() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("init_idempotent", || {
        let env = TestEnv::local()?;

        ensure_success(&env.run_cupola(&["init"])?, "cupola init (first run)")?;

        // Simulate the operator filling in the config template.
        let config_path = env.work_dir().join(".cupola/cupola.toml");
        let user_config = "language = \"ja\"\n[tracker]\nkind = \"github\"\n\
             owner = \"e2e-owner\"\nrepo = \"e2e-repo\"\ndefault_branch = \"main\"\n";
        fs::write(&config_path, user_config).context("failed to seed user config")?;

        ensure_success(&env.run_cupola(&["init"])?, "cupola init (second run)")?;

        let after = fs::read_to_string(&config_path).context("failed to re-read config")?;
        if after != user_config {
            return Err(E2eError::Fail(anyhow!(
                "init overwrote user-owned cupola.toml\n--- expected ---\n{user_config}\n\
                 --- actual ---\n{after}",
            )));
        }
        Ok(())
    })
}

/// Full S01 from the strategy doc: init + render config against a
/// real ephemeral GitHub repo + `cupola doctor` green. Skipped when
/// `gh` is not authenticated or `delete_repo` scope is missing — so a
/// developer running `devbox run -- e2e --tag init` without a
/// configured GitHub account still gets the first two scenarios.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag init`"]
fn s01_init_then_doctor_green_against_ephemeral_repo() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S01.init_doctor_green", || {
        let mut env = TestEnv::with_ephemeral_repo()?;

        // Seed the labels Cupola expects before driving any cycle.
        // Init / doctor do not strictly require them, but their
        // absence is itself a doctor-flagged warning — keep this
        // step here so the harness exercises the full label setup
        // even though we are not driving polling yet.
        if let Some(repo) = env.ephemeral_repo() {
            repo.create_default_labels()?;
        }

        let init_out = env.run_cupola(&["init"])?;
        if let Err(e) = ensure_success(&init_out, "cupola init") {
            env.preserve_repo();
            return Err(e);
        }

        // Replace the templated cupola.toml with one that points at
        // the ephemeral repo. Defaults from the template (max_retries
        // etc.) are inherited by omission.
        let owner = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("with_ephemeral_repo() returned env without repo"))?
            .owner()
            .to_owned();
        let name = env
            .ephemeral_repo()
            .ok_or_else(|| anyhow!("with_ephemeral_repo() returned env without repo"))?
            .name()
            .to_owned();

        let config = render_cupola_toml(&owner, &name);
        fs::write(env.work_dir().join(".cupola/cupola.toml"), config)
            .context("failed to write rendered cupola.toml")?;

        let doctor_out = env.run_cupola(&["doctor"])?;
        if !doctor_out.status.success() {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "`cupola doctor` exited {}; stdout=`{}` stderr=`{}`",
                doctor_out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&doctor_out.stdout),
                String::from_utf8_lossy(&doctor_out.stderr),
            )));
        }

        // Doctor green = "Start Readiness all ✅, Operational Readiness no ❌"
        // per docs/testing/e2e-strategy.md §7 S01. The string `❌` is
        // reserved for Fail rows in Start Readiness (per the existing
        // `tests/doctor_command.rs` golden), so its absence anywhere in
        // stdout proves no Start-Readiness check failed. `⚠️` may still
        // appear in Operational Readiness (e.g. label warnings) and is
        // explicitly tolerated.
        let stdout = String::from_utf8_lossy(&doctor_out.stdout);
        let required_substrings = [
            "Start Readiness",
            "Operational Readiness",
            "✅ tracker token",
        ];
        for needle in required_substrings {
            if !stdout.contains(needle) {
                env.preserve_repo();
                return Err(E2eError::Fail(anyhow!(
                    "doctor output missing required substring `{needle}`; \
                     stdout=`{stdout}`",
                )));
            }
        }
        if stdout.contains("❌") {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "doctor output contains a failing (❌) row but exit code was 0; \
                 stdout=`{stdout}`",
            )));
        }
        Ok(())
    })
}

fn render_cupola_toml(owner: &str, repo: &str) -> String {
    // Keys mirror docs/testing/e2e-strategy.md §7 S01 step 2:
    // `polling_interval_secs = 30` shortens daemon-mode E2E waits
    // (still a no-op for the init+doctor scenario here, but the
    // template is the canonical one the polling scenarios will
    // reuse). `[[agent.runners]]` includes all four required
    // `RunnerConfig` fields (id / kind / priority / max_concurrent).
    format!(
        r#"language = "ja"
polling_interval_secs = 30

[tracker]
kind = "github"
owner = "{owner}"
repo = "{repo}"
default_branch = "main"

[[agent.runners]]
id = "primary"
kind = "claude-code"
priority = 100
max_concurrent = 1

[log]
level = "info"
"#
    )
}

fn ensure_success(out: &std::process::Output, label: &str) -> E2eResult<()> {
    if out.status.success() {
        return Ok(());
    }
    Err(E2eError::Fail(anyhow!(
        "`{label}` exited {}; stdout=`{}` stderr=`{}`",
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    )))
}
