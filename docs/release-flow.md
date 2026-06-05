# Release Flow

Status: **Draft / proposal**. Describes the target release workflow.
The CI workflow and `cliff.toml` referenced below do not exist yet —
see §8 for the rollout plan.

This document defines how a new version of `cupola` reaches users:
versioning policy, commit conventions, release-notes generation, the
tag-driven CI workflow, and the E2E pre-release gate.

It is the operator-facing complement to
[`docs/testing/e2e-strategy.md`](./testing/e2e-strategy.md), which
defines what the gate actually verifies.

---

## 1. Overview

A release is a single, irreversible event triggered by pushing a
semver tag (`v0.1.1` shape) to `main`. Everything downstream of the
tag is automated, and nothing is written back to `main`:

```
local: devbox run -- e2e   ──pass──▶  git tag v0.1.1   ──▶   git push origin v0.1.1
                                                                     │
                                                                     ▼
                                                       .github/workflows/release.yml
                                                                     │
                                                                     ▼
                                  git-cliff --latest → release notes (stdout)
                                                                     │
                                                                     ▼
                                            gh release create v0.1.1
                                              --notes "$(git cliff --latest)"
                                              + optional release binaries
```

The author's responsibility ends at `git push origin v0.1.1`. CI owns
everything else, which is just one operation: publishing the GitHub
Release with notes rendered from the commit history between the
previous tag and this one.

There is **no `CHANGELOG.md`** in the repository. Each release's
notes live on its GitHub Release page and are rendered fresh by
`git-cliff` from commits; the GitHub Releases UI itself is the
durable, scrollable archive. This trades "browse changelog offline /
in source tree" for a workflow that never has to write back to
`main`, never collides with branch protection, never needs a
release-bot identity, and never fails non-fast-forward.

---

## 2. Versioning policy

Cupola follows **Semantic Versioning 2.0.0**
(<https://semver.org/spec/v2.0.0.html>).

| Bump | When | Examples |
|------|------|----------|
| **MAJOR** (`0.x.y → 1.0.0`, later `1.y.z → 2.0.0`) | Breaking change to the CLI surface, the persisted SQLite schema without a migration, the on-disk `.cupola/` layout users edit, or the daemon protocol | Renaming `cupola start` flag; making a previously optional config key required; changing a column type without backfilling |
| **MINOR** (`0.1.0 → 0.2.0`) | Backwards-compatible feature additions: new subcommand, new optional config key, new state transitions that do not invalidate existing runs | New `cupola compress` subcommand; new optional `polling_interval_secs` override |
| **PATCH** (`0.1.0 → 0.1.1`) | Backwards-compatible bug fixes, refactors with no observable change, documentation-only releases | Fixing a race in `process_runs` reaping; clarifying a doctor error message; doc typo fixes |

While Cupola is **`0.x`** (pre-1.0), the spirit of SemVer still
applies but with reduced guarantees: minor bumps may include
breaking changes if necessary, and they will be called out
explicitly in the release notes under a **Breaking changes**
section. A `1.0.0` release marks the point at which the CLI surface,
schema, and `.cupola/` layout are considered stable and bumping
MAJOR becomes mandatory for any breakage.

Pre-releases use the SemVer suffix form: `v0.2.0-rc.1`, `v0.2.0-rc.2`.
They are tagged from the same branch as the final release and trigger
the same workflow, but `gh release create` runs with `--prerelease`
to keep them out of the "Latest release" pointer.

---

## 3. Conventional Commits

Every commit on `main` follows
[Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/).

```
<type>(<optional scope>): <imperative summary>

<optional body>

<optional footer(s)>
```

| Type | Used for | Release-notes section |
|------|----------|-----------------------|
| `feat` | A user-facing capability that did not exist before | **Features** |
| `fix` | A user-observable bug fix | **Bug fixes** |
| `perf` | Performance improvement with no behavioural change | **Performance** |
| `refactor` | Internal restructuring with no behavioural change | **Refactor** |
| `docs` | Documentation only | **Documentation** |
| `test` | Test-only changes | **Tests** |
| `chore` | Build, CI, dependencies, repo housekeeping | **Chores** |
| `ci` | CI / workflow changes specifically | **CI** |
| `style` | Formatting changes with no code impact | hidden (not surfaced in release notes) |

Rules:

- **Imperative summary**, under ~70 characters, no trailing period.
  `feat: add tracker.api_base override` not
  `Added a tracker.api_base override.`.
- **Scope is optional but encouraged** for narrow changes:
  `fix(cli): normalize --polling-interval-secs default`.
- **Breaking changes** are marked either with a `!` after the type
  (`feat!: rename cupola.toml::tracker.kind to provider`) **or** with
  a `BREAKING CHANGE:` footer. Either form makes git-cliff route the
  entry into the **Breaking changes** section and bumps the SemVer
  reasoning.
- **Body** explains the **why**. The **what** is the diff. Reviewers
  reading three months later need motivation, not narration.
- **No attribution footers** by global preference (already disabled in
  `~/.claude/settings.json`).

Examples drawn from the existing commit log:

```
refactor: introduce TrackerCapability enum for doctor-only methods
docs: bundle gap-analysis-2026-05-16 docs polish
fix: drop unused ProcessRunRepository::list_running fallback
```

Counter-examples to avoid:

```
update code                       # missing type, vague
feat: WIP                          # not user-facing, should not land on main
fix: address PR #199 review feedback  # acceptable but should mention what
```

---

## 4. Release-notes generation with `git-cliff`

[git-cliff](https://git-cliff.org) reads the commit history,
classifies entries by Conventional Commits type, and renders a
release-notes block on stdout. Cupola pipes that block into
`gh release create --notes`; nothing is written to disk.

### 4.1 `cliff.toml`

A `cliff.toml` lives at the repo root and pins the rendering policy
so every release uses the same format. Because notes are published
directly to the GitHub Release page (which already shows the
version + date in its own header), the cliff template omits the
top-level title and just emits the categorised sections.

Skeleton (to be added in §8 P1):

```toml
[changelog]
# The release page already shows the tag and date, so no header /
# title is emitted here. Just the categorised list of commits.
header = ""
body = """
{% for group, commits in commits | group_by(attribute="group") %}
### {{ group | upper_first }}
{% for commit in commits %}
- {% if commit.scope %}*({{ commit.scope }})* {% endif %}{{ commit.message | upper_first }}
{% endfor %}
{% endfor %}
"""
trim = true

[git]
conventional_commits = true
filter_unconventional = true
commit_parsers = [
  { message = "^[a-z]+!:", group = "Breaking changes" },
  { body = ".*BREAKING CHANGE", group = "Breaking changes" },
  { message = "^feat", group = "Features" },
  { message = "^fix", group = "Bug fixes" },
  { message = "^perf", group = "Performance" },
  { message = "^refactor", group = "Refactor" },
  { message = "^docs", group = "Documentation" },
  { message = "^test", group = "Tests" },
  { message = "^ci", group = "CI" },
  { message = "^chore", group = "Chores" },
  { message = "^style", skip = true },
]
filter_commits = false
tag_pattern = "v[0-9]+\\.[0-9]+\\.[0-9]+(-.*)?"
ignore_tags = ""
topo_order = false
sort_commits = "oldest"
```

The exact template will be iterated as the first releases ship; the
above is the starting baseline. `cliff.toml` is checked into the
repo so the same rendering is reproducible from any developer's
machine.

### 4.2 Local preview

Before tagging, the release author runs:

```bash
# Preview what the next release's notes will look like.
# `--unreleased` selects commits since the last tag; pin the
# target tag explicitly so git-cliff knows which version section
# to render.
git cliff --unreleased --tag v0.1.1 --strip header
```

If the section is empty or misclassifies a commit, the author either
fixes the commit message (`git rebase -i` on the release branch,
never on `main` directly) or accepts the misclassification and moves
on.

After tagging, `git cliff --latest --strip header` is what the
release workflow runs to render the published notes. The output of
the two commands for the tag-about-to-be-pushed is identical.

---

## 5. Release CI workflow

The release pipeline lives in `.github/workflows/release.yml` (to be
added in §8 P2). Trigger and shape:

```yaml
name: Release

on:
  push:
    tags:
      - "v*.*.*"

permissions:
  contents: write   # for `gh release create`; no write to `main`

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0          # git-cliff needs the full history

      - uses: dtolnay/rust-toolchain@stable

      - uses: Swatinem/rust-cache@v2

      - name: Verify Cargo.toml version matches tag
        run: |
          tag="${GITHUB_REF_NAME#v}"
          # `select(.name=="cupola")` keeps this correct if cupola
          # ever becomes a workspace member alongside other crates.
          cargo_ver="$(cargo metadata --no-deps --format-version 1 \
                       | jq -r '.packages[] | select(.name=="cupola") | .version')"
          if [[ "$tag" != "$cargo_ver" ]]; then
            echo "tag $tag does not match Cargo.toml version $cargo_ver" >&2
            exit 1
          fi

      - name: Build release binary
        run: cargo build --release --locked

      - name: Install git-cliff
        uses: kenji-miyake/setup-git-cliff@v2

      - name: Create GitHub Release with rendered notes
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          notes="$(git cliff --latest --strip header)"
          if [[ -z "$notes" ]]; then
            # No previous tag exists (bootstrapping first release); fall back to --unreleased.
            notes="$(git cliff --unreleased --tag "${GITHUB_REF_NAME}" --strip header)"
          fi
          if [[ -z "$notes" ]]; then
            echo "git cliff produced empty notes for ${GITHUB_REF_NAME}" >&2
            exit 1
          fi
          prerelease_flag=""
          [[ "${GITHUB_REF_NAME}" == *-* ]] && prerelease_flag="--prerelease"
          gh release create "${GITHUB_REF_NAME}" \
             --title "${GITHUB_REF_NAME}" \
             --notes "$notes" \
             $prerelease_flag
```

Notes:

- The `Verify Cargo.toml version matches tag` step is the guardrail
  against forgetting `cargo set-version` before tagging. It must run
  before any irreversible step.
- Nothing is written back to `main` — no CHANGELOG commit, no PR.
  The `contents: write` permission is needed solely for
  `gh release create` to publish the release object; the workflow
  never calls `git push`.
- Release binaries are not uploaded in v0.x (O.1 decision). The
  build step verifies the binary compiles; no artifact is attached.
  Users install via `cargo install --git` until v1.0.
- The empty-notes guard catches the case where every commit since
  the last tag got filtered out (e.g. all `style:`-typed); the
  release fails fast instead of publishing a blank notes body.

The regular CI (`.github/workflows/ci.yml`) **does not** run on tag
pushes — it filters to `pull_request` and `push: branches: [main]`.
The release workflow re-runs the equivalent checks (fmt, clippy,
tests) as the first thing after `actions/checkout` to fail fast
before any irreversible step. (Add this in P2; the skeleton above
omits it for brevity.)

---

## 6. End-to-end release procedure (operator checklist)

1. **Sync `main`.** `git checkout main && git pull --ff-only`.
2. **Decide the bump.** Read the commits since the last tag
   (`git log $(git describe --tags --abbrev=0)..HEAD --oneline`) and
   decide MAJOR / MINOR / PATCH per §2.
3. **Bump `Cargo.toml`.**
   `cargo set-version 0.1.1` (or `cargo set-version --bump patch`).
   Commit as `chore(release): bump version to 0.1.1`.
4. **Preview the release notes.**
   `git cliff --unreleased --tag v0.1.1 --strip header`. If anything
   looks wrong, fix commit messages on a release branch before
   tagging.
5. **Run the E2E gate** (§7 below). For a PATCH release, run only
   the tags whose scenarios cover what changed
   (`devbox run -- e2e --tag $TAG`). For MINOR or MAJOR, run the
   full suite (`devbox run -- e2e`). Archive `result.json`.
6. **Push the bump commit** to `main`. Wait for `ci.yml` green.
7. **Tag and push.**
   ```bash
   git tag -a v0.1.1 -m "v0.1.1"
   git push origin v0.1.1
   ```
8. **Watch `release.yml`.** Verify the GitHub Release page appears
   with the expected notes.
9. **Attach E2E evidence.** Edit the just-created release to attach
   the archived `result.json` from step 5. (Optional but
   recommended; makes pre-release verification auditable.)

Rollback: if `release.yml` succeeds but the release is broken, the
recovery path is **forward**, not backward. Cut a `v0.1.2` with the
fix; do **not** delete the published tag or release. Deleting a
published tag breaks `cargo install` caches and any downstream
tooling that pinned to it.

---

## 7. E2E pre-release gate

E2E is the only quality gate that runs outside per-PR CI and is
explicitly tied to release cadence — see
[`docs/testing/e2e-strategy.md`](./testing/e2e-strategy.md) for the
full strategy.

| Release type | Required E2E coverage |
|--------------|-----------------------|
| PATCH | Tags covering the area that changed. At minimum the `lifecycle` tag plus whichever of `polling` / `runner` / `tracker` / `init` / `doctor` touches the diff. |
| MINOR | Full suite (`devbox run -- e2e`). |
| MAJOR | Full suite **twice**: once on the candidate commit, once on a fresh ephemeral repo to confirm reproducibility. |
| Pre-release (`-rc.N`) | Same as the target release type, but `result.json` is attached to the prerelease entry for tracking. |

A scenario marked `SKIPPED` by the runner (e.g. S04 needing a
second account; see e2e-strategy.md §7 S04) does not block release;
the release notes mention the skip so reviewers know what was not
verified.

If the gate fails, the release procedure aborts at step 5. Do not
tag. Fix the regression on `main`, repeat the gate from a fresh
`main` checkout.

---

## 8. Implementation roadmap

The release flow described above does not exist yet; it lands in
phases so each piece can ship and be verified independently.

| Phase | Scope | Exit criteria |
|-------|-------|---------------|
| P1 — Conventions & tooling locally | Add `cliff.toml` at repo root; document Conventional Commits in `AGENTS.md`; verify `git cliff --unreleased` renders a non-empty preview from current `main` history | `git cliff --unreleased --tag v0.1.1 --strip header` produces a usable draft locally |
| P2 — Release workflow | Add `.github/workflows/release.yml` per §5; add the tag-matches-Cargo.toml guardrail; cut `v0.1.1` as the dry-run | A `v0.1.1` GitHub Release appears with `git cliff --latest`-rendered notes |
| P3 — E2E gate integration | Land the §7 checklist in `CONTRIBUTING.md` (or `AGENTS.md`) and the release operator playbook | First MINOR release that ran the full E2E suite as its gate |
| P4 — Optional: prebuilt binaries | Add cross-compile matrix to `release.yml` for macOS / Linux x86_64 / aarch64; upload artifacts to the Release | `gh release download v0.1.x` returns a working binary on all three targets |

P4 is genuinely optional — `cargo install --git` is acceptable for
v0.x. Revisit when v1.0 is on the horizon.

### P4 design constraints

**Job ordering** — When the cross-compile matrix lands, the GitHub
Release object must be created *after* all `build-upload` matrix jobs
succeed, not before. The correct dependency graph is:

```
build-upload (matrix: linux-x86_64, linux-aarch64, macos-universal)
       │  all must succeed
       ▼
aggregate-checksums
       │
       ▼
create-release    ← uploads sha256sums.txt and all binaries in one step
```

Creating the release before builds finish risks publishing a release
with missing platform binaries if any matrix leg fails.
`aggregate-checksums` already depends on `needs: [build-upload]` (all
legs), so `create-release` must declare `needs: [aggregate-checksums]`
rather than `needs: [build-upload]` alone.

**TLS backend for musl targets** — `reqwest` defaults to `native-tls`
(OpenSSL), which does not link against the musl libc used by
`cross`-based static builds. Before implementing the cross-compile
matrix, switch `reqwest` to the `rustls-tls` backend:

```toml
# Cargo.toml
[dependencies]
reqwest = { version = "...", default-features = false, features = ["json", "rustls-tls"] }
```

The `openssl` `vendored` feature is an alternative but adds a
substantial C build step and compile-time dependency; `rustls-tls` is
the preferred path. This change must land before Task 3 of P4 to
avoid a cross-compile link error blocking the matrix.

---

## 9. Open questions

- **O.1** Should release binaries be attached from v0.x.x onward, or
  wait for v1.0? Default position: wait for v1.0; install via
  `cargo install --git` until then.
- **O.2** Are we tagging `v0.1.0` retroactively against `main` HEAD,
  or starting clean at `v0.1.1` once the release workflow lands?
  Decide before P2. (The current `Cargo.toml` already declares
  `version = "0.1.0"`, so the easy answer is "tag `v0.1.0` as the
  first synthetic release and start CI-driven releases at `v0.1.1`."
  Note that for the very first release there is no prior tag for
  `git cliff --latest` to anchor against; the workflow's
  `git cliff` invocation may need a one-time `--unreleased` flag for
  that bootstrap. Verify in P2.)
- **O.3** Should `devbox run -- ci` be invoked from inside
  `release.yml` (as a single command) or should the workflow re-state
  the steps? The former couples release CI to devbox; the latter
  duplicates step definitions. Pick one in P2.
