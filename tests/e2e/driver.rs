//! Shared scenario drivers that materialise a PATH-shadowing `claude`
//! shim under the test env and hand back the directory the daemon's
//! `DaemonOpts::path_prefix` should point at.
//!
//! `cupola start` resolves `claude` via PATH (see
//! `src/adapter/outbound/claude_code_runner.rs::ClaudeCodeRunner`) and
//! the daemon inherits the env it is spawned with. By materialising
//! the shim *inside* the test env (which is itself a TempDir) the
//! cleanup at scenario end falls out of `TestEnv::drop` without any
//! per-fixture wiring.
//!
//! Two shim variants ship in `scripts/e2e/fixtures/`:
//!
//! - `fake_claude_success.sh` (#212 infra + #213 parser) — emits a
//!   clean `result` envelope and writes a trivial commit in the
//!   worktree so the daemon's `git push` + `gh pr create`
//!   post-processing succeeds.
//! - `fake_claude_fail.sh` — exits 42. Used by S08 to drive an
//!   issue to `Paused` via retry exhaustion.
//!
//! S15 swaps between the two within one scenario by re-running
//! `install_fake_claude_shim` with the alternate fixture name —
//! PATH lookup happens per `Command::spawn`, so a fresh daemon spawn
//! after the swap sees whichever script is currently at the shim
//! path.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use anyhow::{Context, anyhow};

use super::E2eResult;
use super::env::TestEnv;

/// Install one of the bundled `scripts/e2e/fixtures/fake_claude_*.sh`
/// scripts at `.cupola/_e2e_bin/claude` (chmod 0755) and return the
/// containing directory so callers can pass it to
/// [`super::daemon::DaemonOpts::path_prefix`].
///
/// `fixture_filename` is the basename under `scripts/e2e/fixtures/`,
/// e.g. `"fake_claude_success.sh"` or `"fake_claude_fail.sh"`.
///
/// Idempotent — a second call with a different fixture overwrites the
/// previous shim in place, which is exactly the swap pattern S15
/// relies on between Paused-setup (fail shim) and Completed-setup
/// (success shim).
pub fn install_fake_claude_shim(env: &TestEnv, fixture_filename: &str) -> E2eResult<PathBuf> {
    let shim_src = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("scripts/e2e/fixtures")
        .join(fixture_filename);
    if !shim_src.exists() {
        return Err(anyhow!(
            "fixture script missing: {} — expected under scripts/e2e/fixtures/",
            shim_src.display(),
        )
        .into());
    }

    let shim_bin_dir = env.work_dir().join(".cupola/_e2e_bin");
    fs::create_dir_all(&shim_bin_dir).context("mkdir shim bin dir")?;

    let shim_target = shim_bin_dir.join("claude");
    fs::copy(&shim_src, &shim_target)
        .with_context(|| format!("copy {} -> {}", shim_src.display(), shim_target.display()))?;
    fs::set_permissions(&shim_target, fs::Permissions::from_mode(0o755))
        .with_context(|| format!("chmod 0755 on {}", shim_target.display()))?;
    Ok(shim_bin_dir)
}
