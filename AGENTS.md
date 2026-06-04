# Development Environment

This repository has the minimum local and CI development loop required to start implementation work.

## Local Tooling

- Use `devbox` for the standard developer entrypoints.
- Current baseline packages:
  - `rustup`
  - `git`
  - `sqlite`
- `rustup default stable` and `rust-analyzer` setup are handled by the `devbox` shell init hook.

## Standard Commands

Run these through `devbox`:

```bash
devbox run -- cargo test
devbox run -- cargo fmt -- --check
devbox run -- cargo clippy --all-targets -- -D warnings
```

Convenience scripts are also available:

```bash
devbox run -- build
devbox run -- check
devbox run -- test
devbox run -- test-unit
devbox run -- test-integration
devbox run -- fmt
devbox run -- fmt-check
devbox run -- clippy
devbox run -- lint
devbox run -- ci
devbox run -- cupola --help
```

## Current Baseline

- `cargo test` passes locally.
- `cargo fmt -- --check` passes locally.
- `cargo clippy --all-targets -- -D warnings` passes locally.
- A minimal library target and integration smoke test exist so CI is not running against zero tests.

## CI

- GitHub Actions workflow: `.github/workflows/ci.yml`
- Triggered on:
  - push to `main`
  - pull requests targeting `main`
- Current CI steps:
  - `cargo fmt -- --check`
  - `cargo clippy --all-targets -- -D warnings`
  - `cargo test --lib -- --test-threads=1`
  - `cargo test --tests -- --test-threads=1`

## Testing Strategy at This Stage

- The current tests are smoke-level only.
- Real behavior tests should be added issue by issue from `docs/tasks.md`.
- Preferred progression:
  - pure row/unit tests first
  - integration tests with temp SQLite / temp git repos / fake ports
  - adapter tests with mocked transport
  - E2E only where external behavior must be verified

## Notes for Future Work

- The legacy implementation is the reference for CI shape, devbox ergonomics, and some testing patterns.
- Do not link local filesystem paths outside this repository in issue bodies or permanent docs.
- When adapter work starts, carry forward the important runtime safety properties from the legacy implementation:
  - stdout/stderr drain
  - environment allowlisting / `env_clear`
  - child-process cleanup behavior
