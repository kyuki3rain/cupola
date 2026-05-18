# Cupola E2E Test Strategy

Status: **Draft / proposal**. Authoritative for `R-TC.*` (test-coverage
requirements) once accepted.

This document defines what "end-to-end" means for Cupola, the
infrastructure required to run E2E tests safely, the tags that let an
operator subset the suite, and the catalogue of user-visible scenarios
the suite must cover. It is the bridge between the behavioural
requirements in `docs/requirements.md` and the future
`scripts/e2e/` runner.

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
| **E2E** *(this doc)* | `scripts/e2e/` runner + supporting fixtures under `tests/e2e/` | Real `cupola` binary | **Real GitHub API on an ephemeral private repo, real `claude` CLI, real `git`** | Out-of-process; daemon spawned per scenario | (none yet — `tests/start_foreground.rs` is the closest neighbour) |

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
what cupola-old learned:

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

# Re-run one scenario against a preserved ephemeral repo for debugging
devbox run -- e2e --reuse-repo cupola-e2e-20260519-104530-a3f --only S05
```

A `devbox run -- e2e` script entry will be added to `devbox.json` when
the runner lands (P1 in §10).

---

## 5. Test infrastructure design

### 5.1 Directory layout

```
scripts/e2e/
  run.sh                  # entry point; parses --tag / --only / --reuse-repo / --keep-repo
  lib/
    prereqs.sh            # gh / claude / cargo / disk-space checks
    ephemeral_repo.sh     # create / clone / seed / delete
    wait.sh               # wait_for_state, wait_for_pr, sqlite_query
    teardown.sh           # stop daemon, archive logs, repo delete (or preserve)
  scenarios/
    s01_init_doctor_green.sh
    s02_discover_trusted.sh
    …                       # one file per scenario in §7
  fixtures/
    cupola.toml.tmpl       # rendered into the ephemeral repo
    seed/                   # initial commit payload for the ephemeral repo
    fake_claude_fail.sh     # PATH-shadowed claude stub for the retry-exhaustion scenario
tests/e2e/
  fixtures/                # JSON / TOML inputs reused by the runner (kept in-tree for diffability)
```

`scripts/e2e/` is bash so it can shell out to `gh`, `cupola`, `git`,
and `sqlite3` without ceremony. Rust scaffolding is rejected because
the runner has no static-typing benefit to offer over a 200-line bash
script and a Cargo target for the runner would inflate `cargo build`
times for every contributor.

### 5.2 Ephemeral GitHub repositories (cupola-old pattern)

Borrowed verbatim from `cupola-old/docs/tests/e2e-plan.md §2.2`. Each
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
| Success teardown | `gh repo delete "$OWNER/$NAME" --yes` |
| Failure teardown | repository preserved; `$RUN_DIR/repo-name.txt` and `gh repo view` URL printed for forensics |

Why ephemeral over a long-lived sandbox:

- **Determinism.** No stale issues, PRs, branches, or DB rows from a
  previous run.
- **Forensics.** A failed run leaves a complete, untouched repository
  that can be inspected via the GitHub UI.
- **Parallel-safe.** Two operators running E2E concurrently get
  separate repos with separate names.
- **Simple teardown.** Repo delete drops all child objects atomically;
  there is no per-issue / per-PR cleanup matrix to maintain.

Scope of "one repo per session": the default `devbox run -- e2e`
invocation creates **one** ephemeral repo and runs all selected
scenarios sequentially against it. Scenarios that mutate global repo
state (e.g. issue-closed terminal in §7 S11) operate on their own
issue numbers within the shared repo. This matches cupola-old's
"narrative" pattern (one repo, many checkpoints) and keeps creation
overhead amortised.

`--keep-repo` preserves the repo on success; `--reuse-repo NAME` joins
an existing one for debugging.

### 5.3 Authentication

| Source | Required scopes | Notes |
|--------|-----------------|-------|
| `gh auth token` (preferred) | `repo`, `workflow`, `delete_repo` | Default; what `run.sh` calls if no env override is set |
| `GH_TOKEN` | same | Honoured by both `gh` and `octocrab` (via the `gh-token` crate already in `Cargo.toml`) |
| `GITHUB_TOKEN` | same | Honoured as a final fallback to match `cupola start`'s own resolution order |

The runner's preflight (`scripts/e2e/lib/prereqs.sh`) calls
`gh auth status` and aborts with a precise remediation command if
`delete_repo` is missing:

```
gh auth refresh -h github.com -s delete_repo
```

`--keep-repo` is the only flag that allows the preflight to continue
without `delete_repo` scope (the runner cannot delete the repo it is
about to create, so the operator opts in to manual cleanup).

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

Each session writes to a timestamped directory whose suffix matches
the repo suffix, so directory ↔ repo correspondence is unambiguous on
failure:

```
${RUN_ROOT:-$HOME/work/cupola-e2e-run}/
  20260519-104530-a3f/
    repo-name.txt              # "$OWNER/$NAME"
    target/                    # gh repo clone of the ephemeral repo
      .cupola/{cupola.toml,cupola.db,worktrees/,logs/}
      .claude/
    runner.log                 # scripts/e2e/run.sh trace
    result.json                # { scenarios: [{ id, tags, status, seconds, repro }], … }
```

`result.json` is the single source of truth for pass/fail. Each entry
records the scenario id, its tags, status, wall time, and a
`repro` field with the exact `devbox run -- e2e` invocation that
re-runs just that scenario.

### 5.6 Cupola binary

```bash
devbox run -- cargo build --release
export CUPOLA_BIN="$PWD/target/release/cupola"
```

Every scenario invokes `$CUPOLA_BIN`, never `cargo run`. This keeps
each scenario's wall time independent of incremental compilation and
matches what an operator runs in production.

### 5.7 SQLite assertions

Scenarios read `${RUN_DIR}/target/.cupola/cupola.db` through `sqlite3`
in read-only mode (`-readonly` flag). Helper queries in
`scripts/e2e/lib/wait.sh`:

- `issue_state <issue_number>`
- `process_run_kinds <issue_number>` (returns ordered list of kinds)
- `ci_fix_count <issue_number>`
- `init_failure_count <issue_number>`
- `run_generation <issue_number>`

The runner deliberately exposes **no write helpers**. Scenarios reach
a given state by driving the binary through real cycles. A scenario
that wants to start from `Paused` runs the path to `Paused` first.

### 5.8 Process lifecycle management

Lessons reused from cupola-old's `SessionManager` work and from
`tests/graceful_shutdown.rs`:

- The daemon is started via `cupola start --daemon` and stopped via
  `cupola stop`. The runner never SIGKILLs the daemon as part of
  normal flow; the stop path itself is exercised.
- Each scenario sets a hard wall-clock deadline. On expiry the runner
  emits `cupola stop`, waits ≤30s, escalates to SIGTERM on the PID
  read from `.cupola/cupola.pid`, then SIGKILL after another 10s.
  A scenario that needed force-kill counts as **fail**.
- Scenarios that intentionally exercise SIGKILL (S10 orphan recovery)
  do it explicitly and assert on the next-startup recovery rows in
  `process_runs`.
- The runner's teardown function (`lib/teardown.sh`) always runs from
  bash `trap` regardless of scenario outcome so a crashed runner does
  not leak the daemon.

### 5.9 Rate limit and cost discipline

Real GitHub API + real Claude Code means E2E runs cost real money and
consume real rate-limit budget. Mitigations:

- **Sleeps, not retries.** Helper waits (`wait_for_state`,
  `wait_for_pr`) poll on intervals of ≥5s and back off to ≥15s after
  the first cycle. They do not hammer endpoints to "go faster".
- **One repo per session.** Repo creation/deletion costs are the
  dominant API spend; sharing the repo across scenarios within a
  session keeps the count to two regardless of scenario count.
- **No nightly default.** `release-flow.md` ties E2E to release
  cadence. Nightly opt-in is on the roadmap once the suite is stable.
- **Cost budget.** A full pre-release run is expected to consume
  $1–$3 of Claude credit (mirrors cupola-old's measured baseline).
  If a future scenario inflates the budget, it gets called out in its
  catalogue entry.
- **Secondary rate limit.** Operators are instructed not to run
  back-to-back full E2E sessions. The preflight does not enforce a
  cooldown; the guidance lives in this doc.

### 5.10 Environment isolation

The runner clears HOME-dependent caches that would otherwise leak
between sessions:

- `$RUN_DIR/target/.cupola/` is fresh per session.
- `git config user.{name,email}` is set inside the cloned repo so
  commits do not depend on developer globals.
- `~/.claude/` is **shared** (it must be — there is no per-session
  Claude credential). This is the one explicit leakage; the trade-off
  is acceptable because no scenario writes to `~/.claude/`.
- `.cupola/logs/cupola.YYYY-MM-DD` accumulates inside the session
  directory and is archived on teardown.

---

## 6. Assertion patterns

| What | Check via |
|------|-----------|
| Exit code | `[[ $? -eq 0 ]]` |
| stdout / stderr presence | `grep -q` against captured output; substring only, never regex unless justified |
| Files created | `[[ -f path ]]` / `[[ -d path ]]` |
| File content (structured) | `jq` for JSON, `sqlite3 .schema` for the schema-snapshot test, raw diff against fixture for golden text |
| SQLite state | `scripts/e2e/lib/wait.sh::sqlite_query` (read-only) |
| Git state (local) | `git -C $RUN_DIR/target` plumbing commands |
| Git state (remote) | `gh api /repos/$OWNER/$NAME/branches` and friends |
| GitHub issue / PR state | `gh issue view`, `gh pr view --json` |
| Log file lines | `tail` + `grep`; no JSON-log assertions for now |
| Process exit / signal | bash `$?` after `wait`; no probing of `/proc` |

Assertions live in scenario scripts, not in the runner library, so
failures point at the specific scenario file.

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
  1. `cupola init` inside `$RUN_DIR/target`.
  2. Runner renders `cupola.toml.tmpl` into `.cupola/cupola.toml`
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
  - `gh pr view $PR_NUMBER --json head,base,state` returns
    `head=cupola/issue-$ISSUE_S03/design`, `base=main`, `state=OPEN`.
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

### Coverage by tag

| Tag | Scenarios |
|-----|-----------|
| `init` | S01, S17, S18 |
| `doctor` | S01, S02 |
| `polling` | S03, S04, S05, S06, S07, S08, S11 |
| `runner` | S05, S08, S14 |
| `tracker` | S03, S04, S05, S06, S07, S10, S11 |
| `lifecycle` | S09, S10, S12, S13, S15, S16 |

---

## 8. Lessons reused from `cupola-old`

cupola-old already proved most of the operational details we need.
Patterns adopted verbatim:

1. **Ephemeral private repo per session** — naming, scopes, and
   teardown flow are copied from `cupola-old/docs/tests/e2e-plan.md §2.2`.
2. **`gh auth token` → `GH_TOKEN` → `GITHUB_TOKEN` resolution order**
   — matches what the production `Tracker` adapter does, so the test
   path validates the same credential flow.
3. **`delete_repo` scope is mandatory unless `--keep-repo`** — surfaced
   in the preflight with the exact `gh auth refresh -s delete_repo`
   remediation.
4. **Sleeps over retries on real API** — the only sustainable strategy
   under GitHub secondary rate limits.
5. **Bash, not Rust, for the runner** — keeps the runner outside the
   `cargo build` graph and lets it shell out to `gh`/`cupola` directly.
6. **Sequential execution by default** — multi-runner parallelism is
   tempting but bumps into the Claude credential limit and the
   GitHub API budget; the cost-of-debugging asymmetry favours
   serial runs.
7. **Schema snapshot regression** — S18 is a direct port of
   cupola-old's `tests/migrations/snapshots/current-schema.sql` test,
   relocated into E2E because cupola has no migration system yet and
   the schema is initialised by `cupola init` rather than by code-path
   migrations.

Patterns from cupola-old we deliberately **do not** carry forward:

- The pre-cupola-v1 `Cancelled → Idle` auto-transition on issue
  reopen (`R-X.1`). Reopening a closed issue has no Cupola effect
  in v1; recovery is `cupola reset`-only (`R-SM.10`).
- Auto-closing the GitHub issue on retry-exhaustion (`R-X.7`).
  Retry-exhausted issues go to `Paused`, not `Closed`.
- Informational tracker comments on completion / retry exhaustion
  / CI-budget exhaustion (`R-X.9`). No scenario asserts that any
  comment is posted.
- `cupola compress` and per-phase manual commands (`R-NG.6`, `R-NG.7`).

What changed from cupola-old's design:

- **Tagged scenarios instead of a single linear narrative.**
  cupola-old has one ~40-checkpoint story per repo. We split that into
  18 tagged scenarios so an operator can filter to the area they
  changed. Scenarios still share the ephemeral repo within a session,
  so the cost difference is negligible.
- **No `--from PHASE` flag.** Replaced by `--only Sxx` plus
  `--reuse-repo`, which together cover the same "skip to scenario X"
  use-case more flexibly.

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

| Phase | Scope | Exit criteria |
|-------|-------|---------------|
| P1 — Runner skeleton | `scripts/e2e/run.sh`, `lib/prereqs.sh`, `lib/ephemeral_repo.sh`, `lib/teardown.sh`, `devbox run -- e2e` entry, `cupola.toml.tmpl`, S01 only | `devbox run -- e2e --only S01` creates a repo, runs `init` + `doctor`, deletes the repo cleanly |
| P2 — Happy path | S03, S05, S06, S07 | A trusted issue walks `Idle → … → Completed` in a single session |
| P3 — Runner & lifecycle | S08 (fake claude shim), S12, S13, S14 | Retry exhaustion, graceful shutdown, orphan recovery, concurrency cap all green |
| P4 — Reset & ops | S09, S10, S11, S15, S16, S17, S18 | Reset paths, status/logs/init-upgrade, schema snapshot |
| P5 — Operational hardening | Optional `workflow_dispatch` E2E workflow with self-hosted runner; `result.json` artifact upload | Two consecutive nightly runs pass on a self-hosted runner |
| P6 — Second-account scenarios | S04 (untrusted) | A documented "two-account" setup unblocks S04; release gate stops emitting SKIPPED for it |

Each phase lands behind its own PR, references the requirement IDs
it exercises in the PR body, and updates this document's scenario
catalogue to mark the scenarios as **implemented**.

---

## 11. Open questions

These are intentional unknowns the strategy depends on; resolving them
is part of P1.

- **O.1** Daemon-mode E2E on macOS in self-hosted CI runners —
  confirm `cupola start --daemon` backgrounds cleanly. If not,
  restrict daemon-mode scenarios to Linux and switch macOS-local
  developer runs to `--foreground` except for S12 / S13.
- **O.2** Cost-and-time budget for the suite once S05 / S06 / S07
  run on real Claude. The $1–$3 figure is inherited from cupola-old
  and needs a fresh measurement after P2.
- **O.3** Whether `cupola.toml::tracker.api_base` (or equivalent) is
  ever needed — for now the answer is "no, E2E talks to
  api.github.com directly", but if anything inside `bootstrap/`
  hard-codes the URL the schema may need a knob anyway.
- **O.4** Whether to expose a `--scenarios-from FILE` flag for
  scripted nightly subsets. Deferred until P5.
