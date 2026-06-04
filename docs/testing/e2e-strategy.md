# Cupola E2E Test Strategy

Status: **Draft / proposal**. Authoritative for `R-TC.*` (test-coverage
requirements) once accepted.

This document defines what "end-to-end" means for Cupola, the
infrastructure required to run E2E tests safely, the tags that let an
operator subset the suite, and the catalogue of user-visible scenarios
the suite must cover. It is the bridge between the behavioural
requirements in `docs/requirements.md` and the harness that lives
under `tests/e2e/` plus the `scripts/e2e/run.sh` tag-filter
wrapper.

E2E is **not** part of the regular `cargo test` loop and **not** run on
every PR. It is a manual / pre-release gate — see [`docs/release-flow.md`](../release-flow.md)
for how the gate integrates with tagging a release.

---

## 1. Goals and non-goals

### 1.1 Goals

- **G.1** Verify the **observable contract** of the `cupola` binary
  against the real outside world: real GitHub API, real `git`, real
  `claude` CLI, real SQLite on disk.
- **G.2** Exercise the **wiring** that integration tests bypass:
  `bootstrap/` DI, clap parsing, config loading, daemon fork, PID file
  protocol, file-rotated tracing subscriber.
- **G.3** Cover the **happy-path workflows** end-users follow
  (Scenarios catalogued in §7), each runnable from a hermetic ephemeral
  GitHub repository created and destroyed by the runner.
- **G.4** Cover the **failure modes** that the docs explicitly call out
  and that can be triggered deterministically without abusing the real
  API (rate-limit signal, init retries, orphan recovery, hard reset
  fail-fast on PR close, runner pool cap).
- **G.5** Make the suite **subsettable** so a developer can run only the
  scenarios that touch the area they changed, while pre-release runs
  exercise the whole catalogue.

### 1.2 Non-goals

- **NG.1** Replacing the existing application/adapter integration
  suite. Cupola already has ~116 `tests/*.rs` files driving slices in
  process with trait fakes; those stay and remain the first line of
  defence. E2E asserts only the **observable** consequences.
- **NG.2** Property-based or fuzz coverage. Domain invariants are
  already covered by unit tests under `src/domain/`.
- **NG.3** Long-running soak / endurance tests. 24h memory growth and
  fd leaks are out of scope.
- **NG.4** Behaviour the docs explicitly exclude (R-NG.1 webhooks,
  R-NG.2 multi-tenant, R-NG.3 UI, R-NG.4 cross-issue DAG, R-NG.6 manual
  per-phase commands, R-NG.7 compress).
- **NG.5** Quality assessment of agent output. E2E checks that *some*
  PR was produced with the expected metadata; it never asserts on the
  free-text body or code content the agent generates.
- **NG.6** Running E2E on every PR. The combination of real Claude
  Code spend, GitHub secondary rate limits, and 60+ minute runtime
  rules out per-PR usage. Per-PR coverage is `devbox run -- ci`.

---

## 2. Test levels

Cupola keeps four distinct test levels. E2E is only the topmost; the
boundary between E2E and adapter-integration matters because a test
that drifts into the wrong level either becomes painfully slow (false
positives) or stops catching what it was meant to catch (false
confidence).

| Level | Lives in | Drives | External world | Process model | Examples today |
|-------|----------|--------|----------------|---------------|----------------|
| **Unit** | `src/**/*.rs` `#[cfg(test)]` | Function / impl | None | In-process | `domain/decide`, `domain/snapshot` |
| **Application integration** | `tests/cycle_*.rs`, `tests/execute_*.rs`, `tests/decide_*.rs`, etc. | One use-case or polling-loop phase | Fake trait implementations (`FakeTracker`, `FakeRunner`, `EmptyProcessRunRepo`, …) | In-process | `tests/cycle_initialize_workspace.rs` |
| **Adapter integration** | `tests/github_*.rs`, `tests/claude_code_*.rs`, `tests/sqlite_bootstrap.rs` | One outbound adapter at its transport boundary | `wiremock` for HTTP; canned JSON fixtures; real SQLite; real subprocess for the stubbed runner | In-process | `tests/github_tracker_create_pr.rs` |
| **E2E** *(this doc)* | `tests/e2e/` (harness modules) + `tests/e2e_*.rs` (test crates, `#[ignore]`'d) + `scripts/e2e/run.sh` (tag → cargo test wrapper) | Real `cupola` binary | **Real GitHub API on an ephemeral private repo, real `claude` CLI, real `git`** | Out-of-process; daemon spawned per scenario | `tests/e2e_init.rs` (S01 init + idempotency + init-then-doctor) |

E2E is defined by **three** mandatory properties:

1. The binary under test is the release build invoked as a child
   process. There is no in-process call into `cupola::*`.
2. Every external integration is the real one. No `wiremock`, no
   `agent_stub`, no recorded cassette. The only exception is the
   targeted fault-injection in §7 (a deliberately broken `claude`
   shim on `PATH` for the retry-exhaustion scenario).
3. Assertions are made on **observable artefacts only**: exit code,
   stdout/stderr, files on disk, git refs in the ephemeral repo (local
   and remote), rows in `.cupola/cupola.db`, content of log files,
   GitHub-side state queried via `gh`.

If any of those three is violated, the test belongs at one of the lower
levels.

### Why real APIs instead of an HTTP fake

An earlier draft of this strategy used a `wiremock` GitHub fake plus a
scripted agent stub. We replaced that with real APIs after observing
what the legacy implementation learned:

- A fake will inevitably drift from `api.github.com`'s real
  pagination, error envelopes, secondary rate limits, and field
  additions. Tests against the fake stay green while production breaks.
- An agent stub never reproduces the real `claude` CLI's stdout
  framing, signal handling, or rate-limit envelope. Real `claude`
  exercises the integration we actually ship.
- The cost of running E2E manually on every release is bounded and
  acceptable; the cost of debugging a production regression that an
  HTTP fake missed is not.

`wiremock` stays in `[dev-dependencies]` and remains the right tool
for **adapter-integration** tests under `tests/` — those drive the
octocrab client in isolation and need a controllable HTTP peer. E2E
does not use it.

---

## 3. Why add E2E now

The existing 386-test surface is excellent at proving any given slice
of behaviour is correct in isolation. It does not, today, prove:

- That `bootstrap/` wires the right concrete adapters into the right
  application use-cases (a wrong wire here type-checks and unit-tests
  pass, but the release binary breaks).
- That clap argument parsing matches the documentation in
  `docs/commands/*.md`.
- That the daemon-fork path in `cupola start` actually backgrounds, the
  PID file is created/cleaned in the right order, and `cupola stop`
  finds it.
- That a real Claude Code transcript parses with the production parser.
- That a real GitHub PR-create response round-trips into
  `process_runs.pr_number`.
- That the polling loop survives across multiple cycles with real
  database state (Discover → Decide → Execute → next cycle's Collect →
  Decide → Execute) against live tracker mutations.

These are the gaps E2E fills. Anything that is *not* in that list
should stay at the application-integration tier.

---

## 4. Tagging and selective execution

Each scenario in §7 carries one or more tags from the closed
vocabulary below. The runner accepts `--tag NAME` (repeatable) to
filter the catalogue. The default invocation runs everything.

| Tag | Covers | Typical reason to run |
|-----|--------|------------------------|
| `init` | First-run bootstrap, `cupola init`, `cupola init --upgrade`, asset version markers, doctor green/red | Changes under `application/init*`, `adapter/inbound/cli.rs::init`, bundled assets |
| `polling` | Discover → Decide → Execute across cycles, trust check, smart-routing, PR open / merge transitions | Changes under `application/cycle*`, `application/decide*`, `application/spawn*`, `application/resolve*` |
| `runner` | Claude Code adapter, runner pool admission, rate-limit cooldown, stall timeout | Changes under `application/spawn*`, `adapter/outbound/claude_code_runner.rs`, `application/port/agent_runner.rs` |
| `tracker` | Real GitHub API: PR create / close / comment / review-thread reply, label add/remove, observe_pr | Changes under `adapter/outbound/github.rs`, `application/port/tracker.rs` |
| `doctor` | `cupola doctor` Start Readiness and Operational Readiness, token resolution, `TrackerCapability` probes | Changes under `application/doctor*`, `bootstrap/`, config schema |
| `lifecycle` | Daemon start/stop, PID file, signal handling, graceful shutdown, orphan recovery | Changes under `application/start*`, `application/stop*`, `bootstrap/`, signal/process ports |

Tagging rules:

- A scenario may have multiple tags. `--tag a --tag b` selects the
  **union** (scenarios tagged with `a` OR `b`), not the intersection.
  Intersection filtering is intentionally not offered — the catalogue
  is small enough that union semantics give the right answer.
- The default run (no `--tag`) is the **release gate**. Every scenario
  in the catalogue runs in tag-grouped order.
- A scenario without a tag is a programming error in the catalogue,
  not a "runs always" sentinel. The runner aborts if it sees one.

Usage shape:

```bash
# Full pre-release run (target: every scenario, ~60–75 min, ~$1–$3)
devbox run -- e2e

# Subset run during development
devbox run -- e2e --tag runner
devbox run -- e2e --tag tracker --tag polling

# Run a single scenario by name (standard cargo-test filter)
devbox run -- e2e --tag init -- s01_init_creates_workspace
```

`devbox run -- e2e` is wired up in `devbox.json` and shells into
`scripts/e2e/run.sh`. `--reuse-repo` / `--keep-repo` flags are on
the roadmap (§10 P5) but not implemented yet; for now a debugging
operator either re-runs the whole scenario or attaches under
`--keep-repo` once that lands.

---

## 5. Test infrastructure design

### 5.1 Directory layout

```
tests/
  e2e/                       # harness, NOT a test target — cargo only treats
                             # .rs files directly under tests/ as targets, so
                             # this subdirectory is included via `mod e2e;`
                             # from each scenario file.
    mod.rs                   # E2eError {Fail, Skip} + run_scenario() adapter
    env.rs                   # TestEnv::local() and ::with_ephemeral_repo()
    repo.rs                  # EphemeralRepo (create / preserve / delete-on-Drop)
    prereqs.rs               # gh / scope / git preflight; returns Skip when unset
    child.rs                 # ManagedChild (SIGTERM + force-kill on Drop)
    sqlite.rs                # read-only DB query helpers (planned, S03+)
    fixtures/                # JSON / TOML inputs reused by scenarios
                             # (kept in-tree for diffability)
  e2e_init.rs                # `init` tag: S01 init + idempotency + doctor-green
  e2e_polling.rs             # `polling` tag (planned)
  e2e_runner.rs              # `runner` tag (planned)
  …                          # one file per tag in §4
scripts/e2e/
  run.sh                     # ~80-line bash wrapper: maps --tag NAME to
                             # `cargo test --release --test e2e_NAME -- --ignored`
  fixtures/
    fake_claude_fail.sh      # PATH-shadowed claude stub for S08 (planned)
```

Two design choices worth calling out:

- **Rust `#[ignore]`'d tests, not bash scripts.** Earlier drafts of
  this strategy proposed a bash runner with `.sh` scenarios.
  Choosing Rust instead lets scenarios share the existing
  `tests/common/` infra (`CARGO_BIN_EXE_cupola`, `tempfile::TempDir`,
  the test-result `Result<(), Box<dyn Error>>` shape), integrates
  with IDE test runners, and makes the `Fail` vs `Skip` distinction
  a first-class outcome via the `run_scenario` adapter rather than
  a bash exit-code convention. The added compile cost is paid only
  by people who actually run `cargo test --release --test e2e_*`;
  it does not touch regular `devbox run -- ci`.

- **`scripts/e2e/run.sh` stays bash.** The only non-Rust glue is the
  tag-filter wrapper, which trivially maps `--tag init` to
  `cargo test --release --test e2e_init -- --ignored --test-threads=1`
  (plus a known-tag-list validation so a typo'd `--tag inti` exits
  non-zero). Anything more substantial moves into the Rust harness.

### 5.2 Ephemeral GitHub repositories (legacy pattern)

Borrowed verbatim from the legacy `docs/tests/e2e-plan.md §2.2`. Each
E2E session creates a new private repository under the test user's
account, runs scenarios against it, then deletes it.

| Property | Value |
|----------|-------|
| Visibility | `--private` (Claude writes commits / PR bodies) |
| Naming | `cupola-e2e-<YYYYMMDD-HHMMSS>-<rand3>` where `rand3 = tr -dc 'a-z0-9' </dev/urandom | head -c3` |
| Created via | `gh repo create "$OWNER/$NAME" --private --add-readme` |
| Default branch | `main`, with the seed commit (§5.4) immediately on top |
| Labels seeded | `agent:ready`, `weight:light`, `weight:heavy` (created via `gh label create`) |
| Branch protection | none |
| Actions | disabled by default; enabled only when a scenario needs to trigger CI failure |
| Success teardown | `gh repo delete "$OWNER/$NAME" --yes` from `EphemeralRepo::drop` |
| Failure teardown | repository preserved (`EphemeralRepo::preserve()` flips the drop flag) and the GitHub URL printed to stderr for forensics |

Why ephemeral over a long-lived sandbox:

- **Determinism.** No stale issues, PRs, branches, or DB rows from a
  previous run.
- **Forensics.** A failed run leaves a complete, untouched repository
  that can be inspected via the GitHub UI.
- **Parallel-safe.** Two operators running E2E concurrently get
  separate repos with separate names.
- **Simple teardown.** Repo delete drops all child objects atomically;
  there is no per-issue / per-PR cleanup matrix to maintain.

Scope of "one repo per session": the target model is that one
`devbox run -- e2e` invocation creates **one** ephemeral repo and
runs all selected scenarios sequentially against it. Scenarios that
mutate global repo state (e.g. issue-closed terminal in §7 S11)
operate on their own issue numbers within the shared repo. This
matches the legacy implementation's "narrative" pattern (one repo, many
checkpoints) and keeps creation overhead amortised.

**Today's impl is one repo per scenario** — each call to
`TestEnv::with_ephemeral_repo()` does its own `gh repo create` /
`gh repo delete`. That is acceptable for P1 because only the
ephemeral-repo S01 leg actually creates one (S01 workspace + S01b
idempotency use `TestEnv::local()` and never touch GitHub). When
polling scenarios land in P2 and the per-session repo count would
otherwise climb into double digits, the harness gains a session-
scoped `EphemeralRepo` shared via the existing module state. The
strategy's once-per-session model is what the §5.9 cost budget
assumes.

Scenarios that need to keep the repo on success — for failure
forensics or to attach a later scenario invocation against the same
remote state — call `TestEnv::preserve_repo()`. The `--keep-repo`
/ `--reuse-repo` CLI flags that would let an operator opt into the
same behaviour without code changes are on the roadmap (§10 P5).

### 5.3 Authentication

| Source | Required scopes | Notes |
|--------|-----------------|-------|
| `gh auth token` (preferred) | `repo`, `workflow`, `delete_repo` | Default; what every `gh` subprocess call resolves through |
| `GH_TOKEN` | same | Honoured by both `gh` and `octocrab` (via the `gh-token` crate already in `Cargo.toml`) |
| `GITHUB_TOKEN` | same | Honoured as a final fallback to match `cupola start`'s own resolution order |

The preflight lives in `tests/e2e/prereqs.rs` and is called from
every scenario that needs GitHub. Missing `gh`, unauthenticated, or
missing `delete_repo` scope all return `E2eError::Skip` — the
scenario becomes a passing test with a `SKIP:` breadcrumb on
stderr, rather than a failure that blocks a developer who is not
configured for E2E. The skip message names the remediation:

```
gh auth refresh -h github.com -s delete_repo
```

Once a `--keep-repo` flag lands (§10 P5), the preflight will allow
the `delete_repo` scope check to be skipped explicitly so an
operator can opt into manual cleanup for debugging.

The test user becomes the Owner of the repo on creation, so the
default `trusted_associations = ["Owner", "Member", "Collaborator"]`
in the rendered `cupola.toml` accepts label-applies and review
comments from the same user without extra setup.

### 5.4 The real Claude Code CLI

- Required: `claude --version` succeeds, `~/.claude/` credentials are
  pre-populated, the CLI supports `--dangerously-skip-permissions`.
- The runner does **not** ship a Claude credential; the operator logs
  in once and the credential lives in `~/.claude/` like in normal use.
- Scenarios that need a known-failing agent run (e.g. S08
  retry-exhaustion) prepend `scripts/e2e/fixtures/fake_claude_fail.sh`
  to `PATH` for the duration of the scenario. This is the **one**
  documented exception to "real `claude` only" and exists purely to
  drive paths that real Claude would only hit non-deterministically
  (e.g. after multiple genuine failures).
- Scenarios MUST NOT assert on the textual content of the spec or PR
  body that Claude produces. They assert on **structural** facts:
  "a PR with head `cupola/issue-N/design` was opened", "a commit was
  pushed to `cupola/issue-N/main`", `process_runs.parsed_output` is
  non-empty.

### 5.5 Work directory layout

Each scenario gets its own `tempfile::TempDir`, allocated by
`TestEnv::local()` / `TestEnv::with_ephemeral_repo()`. The structure
inside it:

```
${tempdir}/
  home/                      # isolated HOME — keeps the cupola binary
                             # from reading the developer's gh / Claude
                             # state. Set as the `HOME` env on every
                             # spawned cupola process.
  work/                      # the local git repo (TestEnv::local) or
                             # the cloned ephemeral repo (with_ephemeral_repo)
    .cupola/{cupola.toml,cupola.db,settings/,specs/,worktrees/,logs/}
    .claude/commands/cupola/{spec-design,spec-impl,fix,steering}.md
```

The tempdir is removed when the `TestEnv` is dropped (cargo
test-process exit). A persistent per-session run directory with a
roll-up `result.json` (analogous to the legacy `RUN_DIR`) is on the
roadmap (§10 P5) — when daemon scenarios start producing log volumes
worth preserving across cargo runs, the harness gains an opt-in
`CUPOLA_E2E_RUN_DIR` env var and a result aggregator. Today the
unit of output is just `cargo test`'s own pass/fail summary.

### 5.6 Cupola binary

The harness invokes the binary that cargo built for the calling test
crate. `cupola_bin_path()` in `tests/e2e/env.rs` reads
`env!("CARGO_BIN_EXE_cupola")` — a compile-time env var cargo
populates with the path to the matching profile's binary. `devbox
run -- e2e` always invokes `cargo test --release`, so the binary
under test matches what operators install. Running the same
scenarios under plain `cargo test --test e2e_init -- --ignored`
exercises the debug binary, which is useful during harness
development.

There is intentionally no `$CUPOLA_BIN` env var or external "build
the binary first" step — cargo's compile-then-test pipeline already
guarantees the binary is up to date before the test runs.

### 5.7 SQLite assertions

Scenarios that need to inspect `${tempdir}/work/.cupola/cupola.db`
will go through a read-only helper module under `tests/e2e/sqlite.rs`
(planned; current scenarios are init-only and do not touch the DB
directly beyond verifying file existence). The contract:

- Opens via `rusqlite::Connection::open_with_flags(..., OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)`
  so the SUT's writer is never blocked.
- Exposes typed helpers: `issue_state(issue_number) -> State`,
  `process_run_kinds(issue_number) -> Vec<ProcessRunKind>`,
  `ci_fix_count(issue_number) -> u32`,
  `init_failure_count(issue_number) -> u32`,
  `run_generation(issue_number) -> u32`.
- Exposes **no write helpers**. Scenarios reach a given state by
  driving the binary through real cycles. A scenario that wants to
  start from `Paused` runs the path to `Paused` first.

### 5.8 Process lifecycle management

Lessons reused from the legacy implementation's `SessionManager` work and from
`tests/graceful_shutdown.rs`:

- The daemon is started via `cupola start --daemon` and stopped via
  `cupola stop`. The harness never SIGKILLs the daemon as part of
  normal flow; the stop path itself is exercised.
- Each scenario sets a hard wall-clock deadline. On expiry the
  harness's `ManagedChild` (`tests/e2e/child.rs`) emits SIGTERM on
  the daemon's recorded PID, waits a short grace period, then
  escalates to SIGKILL. A scenario that needed force-kill counts
  as **fail**.
- Scenarios that intentionally exercise SIGKILL (S13 orphan
  recovery) do it explicitly and assert on the next-startup
  recovery rows in `process_runs`.
- Cleanup runs from Rust `Drop` impls — `ManagedChild::drop` reaps
  any surviving daemon, `EphemeralRepo::drop` runs
  `gh repo delete` best-effort — so a scenario panic mid-run still
  cleans up.

### 5.9 Rate limit and cost discipline

Real GitHub API + real Claude Code means E2E runs cost real money and
consume real rate-limit budget. Mitigations:

- **Sleeps, not retries.** Wait helpers under `tests/e2e/wait.rs`
  (planned alongside the SQLite helpers) poll at ≥5s intervals,
  backing off to ≥15s after the first cycle. They do not hammer
  endpoints to "go faster".
- **One repo per session.** Repo creation/deletion costs are the
  dominant API spend; sharing the repo across scenarios within a
  session keeps the count to two regardless of scenario count.
- **No nightly default.** `release-flow.md` ties E2E to release
  cadence. Nightly opt-in is on the roadmap once the suite is stable.
- **Cost budget.** A full pre-release run is expected to consume
  $1–$3 of Claude credit (mirrors the legacy implementation's measured baseline).
  If a future scenario inflates the budget, it gets called out in its
  catalogue entry.
- **Secondary rate limit.** Operators are instructed not to run
  back-to-back full E2E sessions. The preflight does not enforce a
  cooldown; the guidance lives in this doc.

### 5.10 Environment isolation

`TestEnv` isolates the cupola binary from developer state to keep
scenarios deterministic across machines:

- The working tree and `.cupola/` are fresh per scenario (own
  `TempDir`).
- The cupola subprocess runs with `HOME=${tempdir}/home` so
  `gh-token`'s `~/.config/gh/hosts.yml` lookup and any other
  HOME-dependent reads cannot pick up developer credentials.
  Scenarios that need GitHub auth re-inject it via `GH_TOKEN` /
  `GITHUB_TOKEN` env explicitly.
- `git config user.{name,email}` is set locally inside each cloned
  repo so commits do not depend on developer globals.
- `.cupola/logs/cupola.YYYY-MM-DD` accumulates inside the tempdir
  for the scenario's lifetime.

**Claude credential carve-out** *(applies to S05+, not yet
implemented)*: the real `claude` CLI reads its credential from
`~/.claude/`, which the HOME isolation above would hide. When
Claude-using scenarios land, the harness will either bind-mount
the developer's `~/.claude/` into the tempdir HOME or set a
documented opt-in env (`CUPOLA_E2E_CLAUDE_HOME`) — the choice is
deferred to the PR that introduces S05. Init / doctor / discover
scenarios do not call `claude`, so the current impl is unaffected.

---

## 6. Assertion patterns

Scenarios are Rust tests, so assertions are normal `assert!` /
`Result<(), _>` plumbing. The table lists the canonical way to read
each kind of state from inside a scenario.

| What | Check via |
|------|-----------|
| Exit code | `out.status.success()` / `out.status.code()` on the captured `std::process::Output` |
| stdout / stderr presence | `String::from_utf8_lossy(&out.stdout).contains(...)`; substring only, never regex unless justified |
| Files created | `path.is_file()` / `path.is_dir()` |
| File content (structured) | `serde_json::from_slice` for JSON; raw `assert_eq!` after `std::fs::read_to_string` for golden text; `sqlite3 .schema | diff` for the schema-snapshot scenario (S18) |
| SQLite state | `tests/e2e/sqlite.rs` read-only helpers (planned alongside polling scenarios) |
| Git state (local) | `std::process::Command::new("git").current_dir(...)` for plumbing commands |
| Git state (remote) | `gh api /repos/$OWNER/$NAME/branches` etc., spawned as a subprocess |
| GitHub issue / PR state | `gh issue view --json` / `gh pr view --json`, parsed with `serde_json` |
| Log file lines | `std::fs::read_to_string` + `.contains(...)`; no JSON-log assertions for now |
| Process exit / signal | `ManagedChild::wait_with_deadline` for daemon scenarios; `Output::status` for one-shots |

Assertions live in scenario files (`tests/e2e_*.rs`), not in the
`tests/e2e/` harness modules, so failures point at the specific
scenario.

---

## 7. Scenario catalogue

Every scenario carries a stable id (`S01`, `S02`, …), one or more
tags, a wall-time budget, and a reference to the requirement IDs in
`docs/requirements.md` it anchors. Preconditions, operations, and
expected results are written so an operator can read the entry and
reproduce the scenario by hand.

Scenarios run in the order listed within a tag group; cross-tag
order is left to the runner (currently: ascending by id).

### S01 — First-time setup & doctor green

Tags: `init`, `doctor`. Budget: 2 min. Anchors: `R-CMD.1`, `R-CMD.6`,
`R-DM.7`–`R-DM.12`.

- **Preconditions**
  - Ephemeral repo created and cloned by the runner.
  - Test user authenticated via `gh`, `delete_repo` scope present.
- **Operations**
  1. `cupola init` inside the cloned ephemeral repo
     (`TestEnv::with_ephemeral_repo().work_dir()`).
  2. Harness renders the `cupola.toml` template into `.cupola/cupola.toml`
     with `tracker.owner=$OWNER`, `tracker.repo=$NAME`,
     `language="ja"`, `polling_interval_secs=30`, and one
     `[[agent.runners]]` entry with `id="primary"`,
     `kind="claude-code"`, `priority=100`, `max_concurrent=1`
     (all four fields are required by `RunnerConfig`; defaults from
     the bundled template are kept verbatim — see `R-DM.9`).
  3. `cupola doctor`.
- **Expected results**
  - Step 1 exits 0; `.cupola/{cupola.db, .gitignore, specs/, settings/}` exist;
    `.claude/commands/cupola/{spec-design,spec-impl,fix,steering}.md` exist;
    `.cupola/settings/.version` exists.
  - Step 3 exits 0; stdout contains "Start Readiness" with all `✅`;
    stdout contains "Operational Readiness" with no `❌`.

### S01b — `cupola init` is idempotent and preserves user config

Tags: `init`. Budget: 30 s. Anchors: `R-CMD.1`.

- **Preconditions**: S01 end state (init has already created
  `.cupola/cupola.toml`).
- **Operations**
  1. Operator edits `.cupola/cupola.toml` (e.g. fills in
     `tracker.owner` / `tracker.repo`).
  2. Re-run `cupola init`.
- **Expected**
  - Second `cupola init` exits 0.
  - `.cupola/cupola.toml` is byte-identical to what the operator
    wrote — `init` is a no-op on user-owned files.
  - `.cupola/cupola.db`, `.cupola/settings/`, and
    `.claude/commands/cupola/` remain consistent with the first run.

Integration-level coverage of the same invariant lives in
`tests/init_command.rs::init_is_idempotent_and_preserves_user_owned_files`;
the E2E variant proves it still holds when the release binary is
invoked twice against a hermetic temp tree the way an operator would
re-run `init` after filling in config. Implemented as
`tests/e2e_init.rs::init_is_idempotent_and_preserves_user_config`.

### S02 — Doctor red on missing token

Tags: `doctor`. Budget: 30 s. Anchors: `R-CMD.6`, `R-IT.1`.

- **Preconditions**: S01 prerequisites met; runner unsets
  `GH_TOKEN` / `GITHUB_TOKEN` and points `HOME` at a directory with
  no `gh` config for the duration of this scenario.
- **Operations**: `cupola doctor`.
- **Expected**: exit code 1; **stdout** contains the rendered report
  with a `❌` for the tracker-token Start Readiness item naming the
  missing token (`cupola doctor` writes its report to stdout and
  signals failure via the exit code; stderr stays clear on the happy
  path); `.cupola/cupola.db` is unchanged on disk (checksum identical
  to S01 end state).

### S03 — Discover an `agent:ready` issue (trusted)

Tags: `polling`, `tracker`. Budget: 3 min. Anchors: `R-PL.1`,
`R-IT.11`–`R-IT.14`, `R-IT.22`.

- **Preconditions**: S01 end state; daemon running via
  `cupola start --daemon`.
- **Operations**
  1. `gh issue create --title "S03 metrics" --body "..." --label agent:ready,weight:light`
     in the ephemeral repo. Capture issue number into `ISSUE_S03`.
  2. Wait up to 120 s for `issue_state $ISSUE_S03 == Idle`.
- **Expected**
  - DB row in `issues`: `state=Idle`, `feature_name="issue-$ISSUE_S03"`,
    `weight=Light`, `worktree_path=NULL`. (Trust is not persisted as
    a column — it is recomputed each cycle by `application::collect`
    into the in-memory `IssueSnapshot::Open { ready_label_trusted }`.
    Verifying trust at the DB level is therefore impossible; this
    scenario asserts it indirectly via the **eligibility** signal:
    the issue remains `Idle` and the **next** cycle advances it to
    `InitializeRunning` (see S05). For an untrusted run, see S04's
    label-removal assertion below.)
  - Frozen body matches what `gh issue create` posted.

### S04 — Discover an untrusted `agent:ready` → label removed

Tags: `polling`, `tracker`. Budget: 3 min. Anchors: `R-IT.13`,
`R-DE.20`.

- **Preconditions**: shared ephemeral repo; requires a **second**
  GitHub account configured locally as a `gh` profile (`--user`) with
  Collaborator-not-Member permission on the ephemeral repo. The
  runner skips this scenario with `SKIPPED: needs second account`
  if the second profile is not configured, and the release gate
  treats SKIPPED as a non-fatal warning to keep solo developers
  unblocked.
- **Operations**: second account creates an issue, applies
  `agent:ready`.
- **Expected**: Cupola removes the label within one cycle —
  `gh issue view --json labels` returns a list without `agent:ready`.
  The issue row stays in `state=Idle` and **does not** advance to
  `InitializeRunning` on subsequent cycles. (As in S03, trust itself
  is not persisted; the assertion is the observable consequence of
  an untrusted verdict — label gone + no advancement.)

### S05 — Initialise workspace & spawn Design

Tags: `polling`, `runner`, `tracker`. Budget: 30 min (Claude-bound).
Anchors: `R-DE.1`, `R-DE.7`, `R-DE.14`, `R-AR.1`–`R-AR.7`.

- **Preconditions**: S03 end state.
- **Operations**: let the daemon run; wait for `DesignReviewWaiting`.
- **Expected**
  - Worktree at `.cupola/worktrees/issue-$ISSUE_S03` exists.
  - Branches `cupola/issue-$ISSUE_S03/{design,main}` exist on both
    local and the GitHub remote.
  - `process_runs` row: `kind=Design`, `state=Succeeded`,
    `parsed_output` non-null, `pr_number` populated.
  - `gh pr view $PR_NUMBER --json headRefName,baseRefName,state,title`
    returns `headRefName=cupola/issue-$ISSUE_S03/design`,
    `baseRefName=main`, `state=OPEN`, and a non-empty `title` that is
    not a markdown horizontal-rule line (`---`, `***`, `___` on its
    own, 3+ chars). Issue #250 regression — agents routinely emit a
    leading `---` separator between their internal monologue and the
    rendered output; the parser must filter that so the PR title is
    the real heading the agent intended (PR #249, #251 both shipped
    with literal `"---"` titles before the fix). The assertion uses
    the same predicate semantics as the parser
    (`is_markdown_horizontal_rule`) so a legitimate title like
    `--- foo` (text after a separator) does not produce a false
    failure.
  - The daemon log file `.cupola/logs/cupola.YYYY-MM-DD` exists and
    is non-empty. Scenario-level assertions on its **content** are
    deferred to structured artefacts: any check against specific
    tracing message text (e.g. `discover: ...`, `polling loop
    entering`) is brittle because the log strings are not part of
    Cupola's public contract. The `process_runs` row + GitHub-side
    PR observation above already prove the loop ran; the log file
    assertion only proves the tracing subscriber was wired in.

### S06 — Design PR merged → smart-route to Implementation

Tags: `polling`, `tracker`. Budget: 25 min. Anchors: `R-SM.6`,
`R-SM.7`, `R-SM.13`.

- **Preconditions**: S05 end state.
- **Operations**
  1. `gh pr merge $DESIGN_PR --squash --auto=false`.
  2. Wait for `state=ImplementationReviewWaiting`.
- **Expected**: issue walks `DesignReviewWaiting → ImplementationRunning
  → ImplementationReviewWaiting`; `ci_fix_count` resets to 0 on merge
  detection; new PR exists with `head=cupola/issue-$ISSUE_S03/main`.

### S07 — Impl PR merged → Completed

Tags: `polling`, `tracker`. Budget: 5 min. Anchors: `R-SM.* (→Completed)`,
`R-DE.* (close_issue_on_completed)`.

- **Preconditions**: S06 end state; `cupola.toml::tracker.close_issue_on_completed = true`.
- **Operations**: `gh pr merge $IMPL_PR --squash`; wait one cycle.
- **Expected**: issue state `Completed`; `gh issue view` returns
  `state=CLOSED`; subsequent cycles add no further `process_runs`
  rows for the issue.

### S08 — Retry exhaustion → Paused (fake claude shim)

Tags: `polling`, `runner`. Budget: 8 min. Anchors: `R-DE.7`,
`R-SM.* (→Paused)`.

- **Preconditions**: shared ephemeral repo. Scenario sets up by
  - prepending `scripts/e2e/fixtures/fake_claude_fail.sh` to `PATH`,
  - restarting the daemon so it inherits the new `PATH`,
  - creating a fresh issue with `agent:ready`.
- **Operations**: wait for `state=Paused` (≤6 min with
  `max_retries=2`, `polling_interval_secs=30`).
- **Expected**
  - `process_runs` rows for the issue all have `state=Failed`,
    not `Stale`.
  - The terminal-state assertion: the issue row in `issues`
    transitions to `state=Paused`. The retry budget is **not** a
    persisted scalar — `consecutive_failures` is recomputed each
    cycle by `ProcessRunRepository::consecutive_failures(issue_id,
    kind, run_generation)` scanning `process_runs`. The proxy check
    is therefore `SELECT COUNT(*) FROM process_runs WHERE
    issue_id=? AND kind='Design' AND state='Failed' AND
    is_stale=0`, which should equal `max_retries` (default 3,
    overridden to 2 in this scenario).
    `init_failure_count` **is** a real column on `issues`; if the
    shim breaks during `InitializeWorkspace` instead of `Design`,
    assert on `issues.init_failure_count == max_retries` directly.
  - `cupola status --all` lists the issue with `hint: cupola reset`.
- **Teardown step (within scenario)**: remove the shim from `PATH`,
  restart the daemon so subsequent scenarios use real Claude.

### S09 — Soft reset re-routes through existing PR

Tags: `lifecycle`. Budget: 3 min. Anchors: `R-CMD.5`.

- **Preconditions**: S08 end state.
- **Operations**: `cupola stop`; `cupola reset $ISSUE_S08`;
  `cupola status --all`.
- **Expected**: state=`Idle`, `ci_fix_count=0`, `init_failure_count=0`,
  `run_generation` incremented; worktree and branches preserved;
  `gh pr view` shows no PR-close events.

### S10 — Hard reset happy path

Tags: `lifecycle`, `tracker`. Budget: 3 min. Anchors: `R-CMD.5`.

- **Preconditions**: an issue in `Paused` (reuse S08 if available;
  otherwise drive a fresh one).
- **Operations**: `cupola reset $ISSUE --hard`.
- **Expected**: ephemeral repo PRs closed; worktree removed;
  `cupola/issue-$ISSUE/{design,main}` branches absent locally and on
  the remote; DB cleared per `R-CMD.5` semantics.

### S11 — Issue closed by human → terminal `Closed`

Tags: `polling`, `tracker`. Budget: 2 min. Anchors: `R-SM.10`.

- **Preconditions**: a fresh trusted issue driven to
  `ImplementationReviewWaiting`.
- **Operations**: `gh issue close $ISSUE`; wait one cycle; `gh issue
  reopen $ISSUE`; wait one more cycle.
- **Expected**
  - On close: state transitions to `Closed`; worktree and branches
    preserved.
  - On reopen: state stays `Closed`. The only way back into the loop
    is `cupola reset`, which this scenario does not run.

### S12 — Graceful shutdown reaps in-flight runs

Tags: `lifecycle`. Budget: 5 min. Anchors: `R-NF.4`.

- **Preconditions**: a polling cycle where Claude is actively running
  (the runner times the SIGTERM to land while a `process_runs` row is
  `Running`).
- **Operations**: `cupola stop`.
- **Expected**
  - `cupola stop` exits 0 within ≤30 s.
  - The reaped `process_runs` row's terminal state is recorded
    (`Failed` or `Stale` per the reaping rules).
  - `.cupola/cupola.pid` removed.

### S13 — Daemon crash → next start orphan-recovers

Tags: `lifecycle`. Budget: 4 min. Anchors: `R-PL.13`.

- **Preconditions**: as S12 but instead of `cupola stop` the runner
  reads `.cupola/cupola.pid` and `kill -9` the daemon directly.
- **Operations**: `rm -f .cupola/cupola.pid`; `cupola start --daemon`;
  wait one cycle.
- **Expected**: orphaned `process_runs` row flipped to `Failed`
  + `is_stale=true` + `error_message` contains `orphan`. No
  duplicate row admitted for the same `(issue_id, kind,
  run_generation)`.

### S14 — Runner pool concurrency cap

Tags: `runner`. Budget: 15 min. Anchors: `R-AR.13`, `R-AR.17`, `R-NF.1`.

- **Preconditions**: `cupola.toml` overrides the single
  `[[agent.runners]]` entry with `max_concurrent=2` for this
  scenario; three trusted `agent:ready` issues created back-to-back.
- **Operations**: observe `process_runs.state='Running'` counts via
  polled SQLite queries while the daemon runs.
- **Expected**: at no observation does the count exceed 2; the
  third issue stays `Idle` until one of the first two completes.

### S15 — `cupola status` snapshots

Tags: `lifecycle`. Budget: 2 min. Anchors: `R-CMD.4`.

- **Preconditions**: at least one issue in each of `Idle`,
  `DesignReviewWaiting`, `Completed`, `Paused` (carry over from
  earlier scenarios within the session).
- **Operations**: `cupola status` with daemon up; `cupola stop`;
  `cupola status`; `cupola status --all`.
- **Expected**: each line's format matches the contract in
  `docs/commands/status.md` (process line + per-issue table); terminal
  states appear only under `--all`.

### S16 — `cupola logs` tails and follows rotation

Tags: `lifecycle`. Budget: 3 min. Anchors: `R-CMD.7`, `R-OB.*`.

- **Preconditions**: at least two days of `.cupola/logs/cupola.*`
  files (runner forces a date by setting `TZ=UTC` and `faketime` if
  available, otherwise skips with a SKIPPED status — the scenario
  does not silently degrade).
- **Operations**: `cupola logs -n 5`; `cupola logs -f` for a 10-s
  window during which the daemon writes lines.
- **Expected**: `-n 5` returns exactly the last 5 lines; `-f` streams
  new lines; `process-runs/` is never listed.

### S17 — `cupola init --upgrade` overwrites managed assets only

Tags: `init`. Budget: 2 min. Anchors: `R-CMD.1`.

- **Preconditions**: S01 end state; runner edits a Cupola-managed
  file under `.cupola/settings/`, edits `.cupola/cupola.toml`
  (user-owned), edits a file under `.cupola/specs/dummy/`.
- **Operations**: `cupola init --upgrade`.
- **Expected**: managed files reverted to bundled content (checksum
  match); `cupola.toml` and `.cupola/specs/dummy/` unchanged;
  `.cupola/settings/.version` updated.

### S18 — Schema snapshot regression

Tags: `init`. Budget: 30 s. Anchors: none (regression net).

- **Preconditions**: S01 end state.
- **Operations**: `sqlite3 .cupola/cupola.db .schema` redirected to a
  temp file, then `diff` against `tests/e2e/fixtures/schema.golden.sql`.
- **Expected**: diff is empty. A real schema change requires updating
  the golden file as part of the same PR — this scenario is the
  forcing function that prevents accidental migrations.

### S19 — Fetch `origin/main` before worktree creation

Tags: `polling`, `tracker`. Budget: ~8 min (fake-claude paced;
polling-interval dominates). Anchors: `R-DM.18`, the
fetch-before-create requirement from issue #253 (PR #256).

End-to-end smoke for issue #253's "fetch `origin/main` before
resolving `start_point="origin/main"`" guarantee: even when
`origin/main` advances outside the daemon's local view during the
Design phase, the Design squash-merge still lands on the externally
pushed commit and the subsequent Impl PR opens against that fresh tip.

- **Preconditions**: ephemeral repo + `cupola init`; daemon started
  with `polling_interval_secs=30` and
  `path_prefix=install_fake_claude_shim(env, "fake_claude_success.sh")`
  (mirrors S06 / S07 setup); a trusted `agent:ready,weight:light`
  issue created; wait for `state=DesignReviewWaiting`.
- **Operations**
  1. Push a fresh commit onto `origin/main` from outside the
     daemon's worktree (the scenario uses `gh api PUT /repos/{owner}/{repo}/contents/...`
     to commit without a second clone). Capture its SHA as
     `LATEST_MAIN_OID`.
  2. `gh pr merge $DESIGN_PR --squash --auto=false`.
  3. Wait up to ~5 min for `state=ImplementationReviewWaiting`.
- **Expected**
  - `gh pr view $IMPL_PR --json baseRefOid` does **not** equal
    `LATEST_MAIN_OID` — the design squash produced a fresh commit on
    top of it, and the impl PR was opened against that fresh tip.
  - `gh api .../compare/$LATEST_MAIN_OID...$BASE_REF_OID` returns
    `merge_base_commit.sha == LATEST_MAIN_OID`. Restated: the
    competing commit is an ancestor of the impl PR's base ref,
    which is what "the worktree was created off the fetched
    `origin/main`, not the stale local ref" means in terms of
    observable git topology.

**Real `claude` is intentionally NOT a prereq** — the assertion is on
git ref topology, not Claude output content, so
`fake_claude_success.sh` is sufficient and no new fixture is needed.

### S20 — Pre-spawn `fetch + merge` resolves a real merge conflict

Tags: `polling`, `runner`, `tracker`. Budget: ~12 min (fake-claude
paced; polling-interval dominates). Anchors: `R-SM.11`, `R-SM.12`,
`R-SM.13`.

End-to-end smoke for issue #254's "ImplFix spawns refresh
`origin/{default}` and try to merge it into the worktree before the
agent runs" guarantee. The new
`scripts/e2e/fixtures/fake_claude_conflict_resolver.sh` shim drives
the Impl phase to write a known file (`feature.txt`) so a competing
commit on the same path produces a real merge conflict; the same
shim resolves the conflict markers on the subsequent ImplFix run.

- **Preconditions**: ephemeral repo + `cupola init`; daemon started
  with `polling_interval_secs=30` and
  `path_prefix=install_fake_claude_shim(env, "fake_claude_conflict_resolver.sh")`;
  a trusted `agent:ready,weight:light` issue created; the daemon
  walked all the way to `state=ImplementationReviewWaiting` so the
  impl PR is open against `feature.txt` with the shim's
  `IMPL_VERSION_FROM_FAKE_CLAUDE` payload.
- **Operations**
  1. Push a competing commit on `origin/main` that overwrites
     `feature.txt` with a different payload (the scenario uses
     `gh api PUT /repos/{owner}/{repo}/contents/feature.txt`
     with the existing file's blob SHA so the contents API treats
     it as an update). The blob diverges from the impl branch's
     `feature.txt`, so GitHub's mergeability check flips to
     `CONFLICTING` on the next observe cycle.
  2. Wait up to ~8 min for the daemon to observe the conflict,
     admit an `ImplFix` spawn with `FixingCause::Conflict`, run
     the pre-spawn `fetch + merge` (which leaves conflict markers
     in `feature.txt`), invoke the conflict-resolver shim
     (overwrites with a `RESOLVED_BY_FAKE_CLAUDE_CONFLICT_RESOLVER`
     blob + `git commit` to finalise the merge), and push the
     resolved branch back to `origin`. `gh pr view --json mergeable`
     then flips to `MERGEABLE` once GitHub recomputes.
- **Expected**
  - At least one `process_runs` row with `kind=ImplFix,
    state=Succeeded` for the issue.
  - `gh pr view $IMPL_PR --json mergeable` returns `MERGEABLE` after
    the shim's resolution is pushed.
  - `issues.ci_fix_count` incremented by exactly 1 over the
    pre-conflict snapshot — the Conflict-cause ImplFix is the only
    counter-touching event in the scenario (R-SM.11).
  - Daemon log file exists and is non-empty (smoke-level only — no
    exact-string assertion, per §7 S05 "log strings are not part of
    Cupola's public contract").

**Real `claude` is intentionally NOT a prereq** — the new
`fake_claude_conflict_resolver.sh` shim covers both the Impl phase
(writes `feature.txt`) and the ImplFix conflict resolution
(detects `<<<<<<<` markers, writes a resolved blob, commits). The
shim falls back to the empty-commit path for Design / DesignFix
phases so the post-processing chain still has something to push.

### Coverage by tag

| Tag | Scenarios |
|-----|-----------|
| `init` | S01, S01b, S17, S18 |
| `doctor` | S01, S02 |
| `polling` | S03, S04, S05, S06, S07, S08, S11, S19, S20 |
| `runner` | S05, S08, S14, S20 |
| `tracker` | S03, S04, S05, S06, S07, S10, S11, S19, S20 |
| `lifecycle` | S09, S10, S12, S13, S15, S16 |

---

## 8. Lessons reused from the legacy implementation

The legacy implementation already proved most of the operational details we need.
Patterns adopted verbatim:

1. **Ephemeral private repo per session** — naming, scopes, and
   teardown flow are copied from the legacy `docs/tests/e2e-plan.md §2.2`.
2. **`gh auth token` → `GH_TOKEN` → `GITHUB_TOKEN` resolution order**
   — matches what the production `Tracker` adapter does, so the test
   path validates the same credential flow.
3. **`delete_repo` scope is mandatory** — surfaced in the preflight
   (`tests/e2e/prereqs.rs`) with the exact `gh auth refresh -s
   delete_repo` remediation. (A `--keep-repo` opt-out is on the
   roadmap.)
4. **Sleeps over retries on real API** — the only sustainable strategy
   under GitHub secondary rate limits.
5. **Sequential execution by default** — multi-runner parallelism is
   tempting but bumps into the Claude credential limit and the
   GitHub API budget; the cost-of-debugging asymmetry favours
   serial runs. Enforced by `--test-threads=1` in the runner
   wrapper.
6. **Schema snapshot regression** — S18 is a direct port of
   the legacy `tests/migrations/snapshots/current-schema.sql` test,
   relocated into E2E because cupola has no migration system yet and
   the schema is initialised by `cupola init` rather than by code-path
   migrations.

Patterns from the legacy implementation we deliberately **do not** carry forward:

- The pre-cupola-v1 `Cancelled → Idle` auto-transition on issue
  reopen (`R-X.1`). Reopening a closed issue has no Cupola effect
  in v1; recovery is `cupola reset`-only (`R-SM.10`).
- Auto-closing the GitHub issue on retry-exhaustion (`R-X.7`).
  Retry-exhausted issues go to `Paused`, not `Closed`.
- Informational tracker comments on completion / retry exhaustion
  / CI-budget exhaustion (`R-X.9`). No scenario asserts that any
  comment is posted.
- `cupola compress` and per-phase manual commands (`R-NG.6`, `R-NG.7`).

What changed from the legacy implementation's design:

- **Tagged scenarios instead of a single linear narrative.**
  The legacy implementation has one ~40-checkpoint story per repo. We split that into
  18 tagged scenarios so an operator can filter to the area they
  changed. Scenarios still share the ephemeral repo within a session,
  so the cost difference is negligible.
- **No `--from PHASE` flag.** Replaced by tag selection
  (`--tag NAME`, repeatable) plus standard cargo-test name filters
  (`--tag init -- s01_init_creates_workspace` runs exactly one
  scenario). A `--reuse-repo` flag for cross-invocation debugging is
  on the roadmap (§10 P5) but not required for daily use.
- **Rust harness, not bash.** The legacy implementation's runner is bash because
  it pre-dated the Rust test pyramid that Cupola already has. We
  inherit the existing `tests/` plumbing
  (`env!("CARGO_BIN_EXE_cupola")`, `tempfile::TempDir`, the
  `Result<(), Box<dyn Error>>` test signature) and add a thin bash
  tag-filter on top.

---

## 9. CI integration

E2E is **excluded** from the per-PR CI defined in
`.github/workflows/ci.yml`. Per-PR coverage stays
`devbox run -- ci` (fmt + clippy + `cargo test`).

E2E ties into release cadence as described in
[`docs/release-flow.md`](../release-flow.md): the release author runs
the full `devbox run -- e2e` locally (or against a self-hosted
runner) before pushing a release tag, and attaches the
`result.json` to the GitHub Release as evidence.

A future opt-in `workflow_dispatch` job in
`.github/workflows/e2e.yml` is on the roadmap (§10 P5) but **not**
required for the first release. The cost / credential concerns
articulated in §5.9 are the gating constraint, not engineering effort.

---

## 10. Implementation roadmap

| Phase | Status | Scope | Exit criteria |
|-------|--------|-------|---------------|
| P1 — Harness skeleton + init scenarios | ✅ landed | `tests/e2e/{mod,env,repo,prereqs,child}.rs`; `tests/e2e_init.rs` covering S01 (workspace creation), S01b (idempotency), and the S01 doctor-green leg against a real ephemeral repo; `scripts/e2e/run.sh` tag wrapper; `devbox run -- e2e` script | `devbox run -- ci` stays green (E2E tests `#[ignore]`'d); manual `devbox run -- e2e --tag init` creates a repo, runs `init` + `doctor`, deletes the repo cleanly |
| P2 — Happy path | planned | S03, S05, S06, S07 — also lands `tests/e2e/sqlite.rs`, `tests/e2e/wait.rs`, and the Claude credential carve-out called out in §5.10 | A trusted issue walks `Idle → … → Completed` in a single session |
| P3 — Runner & lifecycle | planned | S08 (fake claude shim under `scripts/e2e/fixtures/fake_claude_fail.sh`), S12, S13, S14; extends `ManagedChild` with stdout draining and stall detection | Retry exhaustion, graceful shutdown, orphan recovery, concurrency cap all green |
| P4 — Reset & ops | planned | S09, S10, S11, S15, S16, S17, S18 | Reset paths, status / logs / init-upgrade, schema snapshot |
| P5 — Operational hardening | planned | `--keep-repo` / `--reuse-repo` flags; per-session run directory with `result.json` aggregator; optional `workflow_dispatch` E2E workflow with self-hosted runner | Two consecutive nightly runs pass on a self-hosted runner |
| P6 — Second-account scenarios | planned | S04 (untrusted) | A documented "two-account" setup unblocks S04; release gate stops emitting SKIPPED for it |

Each phase lands behind its own PR, references the requirement IDs
it exercises in the PR body, and updates this document's scenario
catalogue to mark the scenarios as **implemented**.

---

## 11. Open questions

P1 is in; the questions below are the ones P2–P6 still need to
answer.

- **O.1** Daemon-mode E2E on macOS in self-hosted CI runners —
  confirm `cupola start --daemon` backgrounds cleanly. If not,
  restrict daemon-mode scenarios to Linux and switch macOS-local
  developer runs to `--foreground` except for S12 / S13. Settles
  in P3 when the first daemon scenario ships.
- **O.2** Cost-and-time budget for the suite once S05 / S06 / S07
  run on real Claude. The $1–$3 figure is inherited from the legacy implementation
  and needs a fresh measurement after P2.
- **O.3** Whether `cupola.toml::tracker.api_base` (or equivalent) is
  ever needed — for now the answer is "no, E2E talks to
  api.github.com directly", but if anything inside `bootstrap/`
  hard-codes the URL the schema may need a knob anyway.
- **O.4** How the Claude credential reaches the cupola binary
  under the HOME-isolated `TestEnv` (see §5.10 carve-out). Bind-mount
  `~/.claude/`? Opt-in env? Settles in P2 with the first scenario
  that actually invokes `claude`.
- **O.5** Whether to expose a `--scenarios-from FILE` flag for
  scripted nightly subsets. Deferred until P5.
