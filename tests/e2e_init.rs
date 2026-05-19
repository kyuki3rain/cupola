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

use e2e::{E2eError, ensure_success, env::TestEnv, run_scenario};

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

        let claude_skills = env.work_dir().join(".claude/commands/cupola");
        if !claude_skills.is_dir() {
            return Err(E2eError::Fail(anyhow!(
                "expected skill directory missing after init: {}",
                claude_skills.display(),
            )));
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

/// A second `cupola init` against the same workspace must succeed
/// and must not stomp `.cupola/cupola.toml` after the user has edited
/// it. Integration-level coverage of the same invariant lives in
/// `tests/init_command.rs::init_is_idempotent_and_preserves_user_owned_files`;
/// this E2E variant proves it still holds when the release binary is
/// invoked twice against a hermetic temp tree the way an operator
/// would re-run init after editing config.
///
/// Not yet in the strategy doc catalogue (which jumps from S01 to
/// S02 = "doctor red"); a follow-up PR adds this as a named
/// scenario.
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
/// real ephemeral GitHub repo + `cupola doctor` green.
///
/// `TestEnv::with_ephemeral_repo()` skips with a `gh auth refresh -s
/// delete_repo` hint when the scope is missing; everything below
/// only runs in environments where the scope is granted.
///
/// **Status note:** this test still surfaces BUG-01 (doctor panics
/// on github tracker config) because the production bug fires
/// before the tracker is even queried. With BUG-01 fixed, the
/// `GITHUB_TOKEN` plumbing added below (`env.cupola()
/// .env("GITHUB_TOKEN", ...)`) lets the tracker probe authenticate
/// against the ephemeral repo and `cupola doctor` should exit 0
/// with every Start Readiness row green.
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

        // `TestEnv::cupola()` scrubs GITHUB_TOKEN by default (so a
        // developer's outer-shell env never leaks into scenarios that
        // assert "no token"). For *this* scenario doctor MUST
        // authenticate; re-inject the token here via `gh auth token`.
        let token = e2e::daemon::gh_auth_token()?;
        let doctor_out = env
            .cupola()
            .env("GITHUB_TOKEN", &token)
            .arg("doctor")
            .output()
            .context("failed to invoke `cupola doctor`")?;
        if !doctor_out.status.success() {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "`cupola doctor` exited {}; stdout=`{}` stderr=`{}`",
                doctor_out.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&doctor_out.stdout),
                String::from_utf8_lossy(&doctor_out.stderr),
            )));
        }

        let stdout = String::from_utf8_lossy(&doctor_out.stdout);
        if !stdout.contains("Start Readiness") {
            env.preserve_repo();
            return Err(E2eError::Fail(anyhow!(
                "doctor output did not include `Start Readiness`; stdout=`{stdout}`",
            )));
        }
        Ok(())
    })
}

fn render_cupola_toml(owner: &str, repo: &str) -> String {
    e2e::render::cupola_toml(owner, repo, 30, 1, None)
}

/// S17 — `cupola init --upgrade` overwrites Cupola-managed assets only.
///
/// Per `docs/testing/e2e-strategy.md §7 S17`:
///
/// Setup (after the implicit S01 baseline)
/// - Operator edits a managed file under `.cupola/settings/`.
/// - Operator edits user-owned `.cupola/cupola.toml`.
/// - Operator edits a user-owned file under `.cupola/specs/dummy/`.
///
/// Operation: `cupola init --upgrade`.
///
/// Four assertions:
/// 1. Managed files reverted to bundled content (the post-init read
///    captured before tampering IS the bundled content, so the
///    comparison is `after == pristine_managed`).
/// 2. `.cupola/cupola.toml` byte-identical to the user-edited body
///    (user-owned files are untouched).
/// 3. `.cupola/specs/dummy/requirements.md` byte-identical to the
///    user-authored body (user-owned dir is untouched).
/// 4. `.cupola/settings/.version` exists AND its post-upgrade content
///    matches the post-init content — in steady state (same bundled
///    version) "refreshed" means "rewritten to the same value", and
///    we assert that round-trip rather than just "file exists".
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag init`"]
fn s17_init_upgrade_overwrites_managed_assets_only() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S17.init_upgrade", || {
        let env = TestEnv::local()?;
        ensure_success(&env.run_cupola(&["init"])?, "cupola init (first run)")?;

        let work = env.work_dir();
        let managed = work.join(".cupola/settings/rules/design-principles.md");
        let user_config = work.join(".cupola/cupola.toml");
        let user_spec_dir = work.join(".cupola/specs/dummy");
        let user_spec = user_spec_dir.join("requirements.md");

        let pristine_managed =
            fs::read_to_string(&managed).context("expected design-principles.md after init")?;

        // Spec assertion 4 baseline: capture the .version body now so
        // we can confirm `init --upgrade` rewrites it to the same
        // value (steady-state "refresh" semantics).
        let version_path = work.join(".cupola/settings/.version");
        let pristine_version = fs::read_to_string(&version_path)
            .context("expected .cupola/settings/.version after init")?;

        // Pre-flight: scribble onto every category. The managed write
        // should be reverted; the user-owned writes must survive.
        fs::write(&managed, "# tampered managed file\n").context("seed managed override")?;
        let user_config_body = "language = \"ja\"\n[tracker]\nkind = \"github\"\n\
             owner = \"e2e-owner\"\nrepo = \"e2e-repo\"\ndefault_branch = \"main\"\n";
        fs::write(&user_config, user_config_body).context("seed user config")?;
        fs::create_dir_all(&user_spec_dir).context("create dummy spec dir")?;
        let user_spec_body = "# Dummy requirements\n\nuser-authored content\n";
        fs::write(&user_spec, user_spec_body).context("seed dummy spec")?;

        ensure_success(
            &env.run_cupola(&["init", "--upgrade"])?,
            "cupola init --upgrade",
        )?;

        let managed_after = fs::read_to_string(&managed).context("re-read managed file")?;
        if managed_after != pristine_managed {
            return Err(E2eError::Fail(anyhow!(
                "init --upgrade did NOT restore managed file {}\n\
                 --- expected (bundled) ---\n{pristine_managed}\n--- actual ---\n{managed_after}",
                managed.display(),
            )));
        }

        let config_after = fs::read_to_string(&user_config).context("re-read user config")?;
        if config_after != user_config_body {
            return Err(E2eError::Fail(anyhow!(
                "init --upgrade overwrote user-owned cupola.toml\n--- expected ---\n\
                 {user_config_body}\n--- actual ---\n{config_after}",
            )));
        }
        let spec_after = fs::read_to_string(&user_spec).context("re-read user spec")?;
        if spec_after != user_spec_body {
            return Err(E2eError::Fail(anyhow!(
                "init --upgrade overwrote user-owned spec file {}\n--- expected ---\n\
                 {user_spec_body}\n--- actual ---\n{spec_after}",
                user_spec.display(),
            )));
        }

        if !version_path.is_file() {
            return Err(E2eError::Fail(anyhow!(
                "expected .cupola/settings/.version after init --upgrade",
            )));
        }
        let version_after = fs::read_to_string(&version_path)
            .context("re-read .cupola/settings/.version after upgrade")?;
        if version_after.trim().is_empty() {
            return Err(E2eError::Fail(anyhow!(
                ".cupola/settings/.version is empty after init --upgrade",
            )));
        }
        if version_after != pristine_version {
            return Err(E2eError::Fail(anyhow!(
                ".cupola/settings/.version drifted across init --upgrade\n\
                 --- pristine ---\n{pristine_version}\n--- after ---\n{version_after}",
            )));
        }
        Ok(())
    })
}

/// S18 — Schema snapshot regression.
///
/// Per `docs/testing/e2e-strategy.md §7 S18`:
///
/// Operation: dump `sqlite3 .cupola/cupola.db .schema` after a
/// fresh `cupola init` and diff against
/// `tests/e2e/fixtures/schema.golden.sql`.
///
/// Single assertion: the diff is empty.
///
/// **Intent (per spec):** this scenario is the *forcing function*
/// that prevents accidental schema migrations. Any real schema
/// change MUST land in the same PR as a golden-file update; the
/// failure message below carries the exact command to run.
///
/// `require_sqlite3_cli` is the only Skip-gated prereq — a
/// developer without sqlite3 on PATH still gets every other init
/// scenario. The rusqlite path baked into cupola itself
/// re-creates the schema either way.
#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag init`"]
fn s18_schema_snapshot_regression() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("S18.schema_snapshot", || {
        e2e::prereqs::require_sqlite3_cli()?;
        let env = TestEnv::local()?;
        ensure_success(&env.run_cupola(&["init"])?, "cupola init")?;

        let actual = e2e::sqlite::dump_schema(env.work_dir())?;
        let golden_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/e2e/fixtures/schema.golden.sql");
        let golden = fs::read_to_string(&golden_path)
            .with_context(|| format!("read golden {}", golden_path.display()))?;

        let actual_norm = normalise(&actual);
        let golden_norm = normalise(&golden);
        if actual_norm != golden_norm {
            return Err(E2eError::Fail(anyhow!(
                "schema drift detected.\n\nTo update, run:\n  \
                 sqlite3 .cupola/cupola.db .schema > tests/e2e/fixtures/schema.golden.sql\n\n\
                 --- golden ({}) ---\n{golden}\n--- actual ---\n{actual}",
                golden_path.display(),
            )));
        }
        Ok(())
    })
}

fn normalise(s: &str) -> String {
    s.replace("\r\n", "\n").trim_end().to_string()
}
