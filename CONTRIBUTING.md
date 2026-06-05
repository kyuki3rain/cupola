# Contributing to Cupola

Thanks for your interest in contributing! This guide covers the local
development loop, how to run the tests, and how to get a change merged.

For a project overview and Getting Started walkthrough, see the
[README](README.md). For the development environment baseline, see
[AGENTS.md](AGENTS.md).

---

## Development environment

Cupola uses [devbox](https://www.jetify.com/devbox) to provide a reproducible
toolchain (`rustup`, `git`, `sqlite`). `rustup default stable` and
`rust-analyzer` are wired up by the devbox shell init hook.

```bash
git clone https://github.com/kyuki3rain/cupola.git
cd cupola
devbox shell        # drops you into a shell with the full toolchain
```

You can either work inside `devbox shell` and run `cargo …` directly, or prefix
individual commands with `devbox run -- …` from your normal shell.

### Standard commands

These run through devbox (see [AGENTS.md](AGENTS.md) for the full list):

```bash
devbox run -- build          # cargo build
devbox run -- check          # cargo check
devbox run -- fmt            # cargo fmt
devbox run -- fmt-check      # cargo fmt -- --check
devbox run -- clippy         # cargo clippy --all-targets -- -D warnings
devbox run -- lint           # fmt-check + clippy
devbox run -- test           # cargo test
devbox run -- ci             # the full local CI sequence (see below)
devbox run -- cupola --help  # run the CLI
```

`devbox run -- ci` runs the same checks as GitHub Actions, in order:

```
cargo fmt -- --check
cargo clippy --all-targets -- -D warnings
cargo test --lib -- --test-threads=1
cargo test --tests -- --test-threads=1
```

Run it before pushing to catch failures early.

---

## Running the tests

| Layer | Command | Notes |
|-------|---------|-------|
| Unit | `devbox run -- test-unit` (`cargo test --lib -- --test-threads=1`) | Pure row/unit tests colocated with the code. |
| Integration | `devbox run -- test-integration` (`cargo test --tests -- --test-threads=1`) | Temp SQLite / temp git repos / fake ports under `tests/`. |
| Everything | `devbox run -- test` (`cargo test`) | Unit + integration. |
| E2E | `devbox run -- e2e` (`scripts/e2e/run.sh`) | Exercises external behavior against ephemeral GitHub repos. Not run in CI by default; needs `gh` auth and may incur real Claude credit. |

Tests run single-threaded (`--test-threads=1`) because integration tests touch
shared on-disk state (SQLite, temp git repos). Keep that in mind when adding new
tests.

### Testing strategy

Add real-behavior tests alongside the change that introduces the behavior.
Preferred progression (see [AGENTS.md](AGENTS.md#testing-strategy-at-this-stage)):

1. Pure row/unit tests first.
2. Integration tests with temp SQLite / temp git repos / fake ports.
3. Adapter tests with mocked transport.
4. E2E only where external behavior must be verified.

---

## Coding standards

- **Formatting is enforced.** `cargo fmt -- --check` must pass. Run
  `devbox run -- fmt` before committing.
- **Clippy is enforced with `-D warnings`.** `cargo clippy --all-targets -- -D warnings`
  must pass — all warnings are errors in CI.
- Keep changes within the scope of the issue; avoid unrelated refactors in the
  same PR.
- Match the style, naming, and comment density of the surrounding code.

Both `fmt` and `clippy` are required and catch different things — `fmt` does not
find bugs, and `clippy` does not fix formatting. Run both.

---

## Submitting a pull request

1. **Branch from `main`** using `<type>/<issue-number>-<short-description>`, e.g.
   `feat/281-readme`, `fix/113-rate-limit`, `docs/283-contributing`,
   `chore/284-cleanup`. Types follow the commit convention below
   (`feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`, `ci`).

2. **Write [Conventional Commits](https://www.conventionalcommits.org/).** The
   changelog is generated from commit messages, so the type prefix matters:

   ```
   <type>: <description>

   [optional body]
   ```

   Non-conventional commits are excluded from the changelog.

3. **Link the issue.** Put `Closes #NNN` (or `Fixes #NNN`) in the PR description
   so the issue closes automatically on merge.

4. **Make CI green.** A PR targeting `main` runs the CI workflow
   (`fmt --check`, `clippy -D warnings`, unit tests, integration tests). Run
   `devbox run -- ci` locally first — PRs are not merged with red CI.

5. **Describe the change.** Use the PR template: what changed, the related issue,
   and how you verified it.

---

## Reporting issues

Use the issue templates when opening an issue:

- **Bug report** — for unexpected behavior, with reproduction steps.
- **Feature request** — for new capabilities or enhancements.
- **TDD task** — for a focused implementation issue sized for one PR.

---

## License

By contributing, you agree that your contributions will be licensed under the
project's [Apache-2.0 license](LICENSE).
