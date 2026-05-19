//! E2E scenarios with the `tracker` tag.
//!
//! Per the strategy doc's "primary tag" rule, every scenario in the
//! catalogue lives in the file matching its *first* listed tag. The
//! tracker tag is always a secondary tag — its scenarios appear here
//! as a manifest so `--tag tracker` resolves to a concrete cargo test
//! target, while the actual assertions live in the primary-tag files.
//!
//! The manifest:
//!
//! | Scenario | Primary file |
//! |---|---|
//! | S03 — discover trusted issue | `tests/e2e_polling.rs` |
//! | S04 — untrusted ready, label removed | `tests/e2e_polling.rs` |
//! | S05 — initialize workspace, spawn Design | `tests/e2e_polling.rs` |
//! | S06 — Design PR merged, smart-route Impl | `tests/e2e_polling.rs` |
//! | S07 — Impl PR merged → Completed | `tests/e2e_polling.rs` |
//! | S10 — hard reset closes PRs/branches | `tests/e2e_lifecycle.rs` |
//! | S11 — issue closed by human → terminal | `tests/e2e_polling.rs` |
//!
//! Running `devbox run -- e2e --tag tracker` therefore returns this
//! file's single placeholder test. To exercise the tracker scenarios
//! end-to-end, run their primary tag: `--tag polling --tag lifecycle`.

mod e2e;

use e2e::{E2eError, run_scenario};

#[test]
#[ignore = "E2E scenario; run via `devbox run -- e2e --tag tracker`"]
fn tracker_scenarios_live_in_primary_tag_files() -> Result<(), Box<dyn std::error::Error>> {
    run_scenario("tracker_manifest", || {
        Err(E2eError::Skip(
            "S03–S07/S10/S11 carry the tracker tag as a secondary; they are implemented in \
             their primary-tag files. Run `--tag polling --tag lifecycle` to drive them."
                .into(),
        ))
    })
}
