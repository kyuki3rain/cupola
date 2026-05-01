# Tasks

This task list is the **issue-level execution plan** for Cupola v1.

It is derived from [build-plan.md](./build-plan.md), but each item here is intentionally small enough to become:

- one GitHub issue
- one focused PR
- one primary test story

Issue bodies should follow [issue-format.md](./issue-format.md).

## Working Rule

For each issue:

1. write the failing test first
2. implement the smallest change that makes it pass
3. keep acceptance scoped to that single behavior

When pure unit/integration testing is not realistic because of an external dependency, the issue must still name its primary verification style explicitly:

- `Unit` — pure function or small value-object behavior
- `Integration` — in-process test with SQLite / mock ports / fake runner
- `Adapter` — test around one concrete adapter with mocked transport such as `wiremock`
- `E2E` — real external dependency, manual or non-default automated run

## Slice 1: Bootstrap and Read-Only CLI

### T1.1 Module skeleton

- Goal: create the Rust module layout for `domain`, `application`, `adapter`, and `bootstrap`.
- Primary test: `Unit` compile-only smoke test (`cargo test` with a trivial module import path).

### T1.2 Config load and validation

- Goal: load `.cupola/cupola.toml` and validate required fields.
- Primary test: `Integration` config fixture tests for valid / invalid configs.

### T1.3 SQLite bootstrap and schema creation

- Goal: initialize `.cupola/cupola.db` and apply idempotent schema creation.
- Primary test: `Integration` against a temp directory; run bootstrap twice and assert identical schema.

### T1.4 Logger bootstrap

- Goal: create daily daemon log wiring without requiring the daemon to run forever.
- Primary test: `Integration` verifying a log file is created and receives one line.

### T1.5 `cupola init`

- Goal: implement `cupola init` for first-run bootstrap.
- Primary test: `Integration` command test on a temp git repo.

### T1.6 `cupola status` without daemon

- Goal: implement the no-daemon `status` path.
- Primary test: `Integration` command test asserting `Process: not running`.

## Slice 2: Discover and Persisted Idle Issues

### T2.1 `OpenIssueRecord` and tracker read contract

- Goal: define the tracker-side read model for open issues.
- Primary test: `Unit` serialization / mapping test for the read model.

### T2.2 GitHub `list_open_issues` adapter

- Goal: implement GitHub issue listing that excludes PRs.
- Primary test: `Adapter` test with mocked GitHub responses.

### T2.3 Discover inserts new `Idle` issues

- Goal: persist one discovered ready issue as `Idle`.
- Primary test: `Integration` with mock tracker + real temp SQLite.

### T2.4 Frozen issue payload persistence

- Goal: persist title/body/labels and discovery-time weight on first insert.
- Primary test: `Integration` asserting write-once issue snapshot fields.

### T2.5 Status shows discovered `Idle` issues

- Goal: extend `status` to render discovered issues.
- Primary test: `Integration` command test over a seeded SQLite DB.

## Slice 3: Pure Decide and Idle-State Control Loop

### T3.1 `IssueSnapshot` collection for `Idle`

- Goal: build the minimal `WorldSnapshot` needed for `Idle`.
- Primary test: `Integration` with seeded DB + mock tracker open/closed issue views.

### T3.2 Ready-label trust check

- Goal: compute `ready_label_trusted` for open `Idle` issues with `agent:ready`.
- Primary test: `Integration` with mock tracker trust outcomes.

### T3.3 `Decision` type and `MetadataUpdates`

- Goal: define the typed `Decision` structure used by `decide`.
- Primary test: `Unit` shape test plus construction helpers.

### T3.4 `Idle` row tests

- Goal: cover every `Idle` transition row in the state table.
- Primary test: `Unit` row-by-row decide tests.

### T3.5 `Paused` and `Closed` row tests

- Goal: cover command-only and terminal-state behaviors.
- Primary test: `Unit` row-by-row decide tests.

### T3.6 `RejectUntrustedReadyIssue`

- Goal: emit and execute the label-removal path for untrusted ready labels.
- Primary test: `Integration` with mock tracker and one `Idle` issue.

## Slice 4: InitializeWorkspace Local Action

### T4.1 `LocalAction::InitializeWorkspace`

- Goal: add the local action and make `Idle` emit it when eligible.
- Primary test: `Unit` decide tests for uninitialized trusted-ready `Idle`.

### T4.2 Worktree and branch creation

- Goal: create `.cupola/worktrees/{feature_name}` plus design/main branches.
- Primary test: `Integration` on a temp git repo.

### T4.3 Spec scaffold creation

- Goal: scaffold `.cupola/specs/{feature_name}/`.
- Primary test: `Integration` asserting files exist after one Execute path.

### T4.4 Init success persistence

- Goal: persist `worktree_path` and clear init error fields on success.
- Primary test: `Integration` with seeded `Idle` issue.

### T4.5 Init failure persistence

- Goal: increment `init_failure_count` and persist `last_init_error` on failure.
- Primary test: `Integration` with forced git/worktree failure.

### T4.6 Init retry exhaustion to `Paused`

- Goal: ensure repeated init failure causes `Idle -> Paused`.
- Primary test: `Integration` multi-cycle test.

## Slice 5: Spawn Pool, Running ProcessRun, Resolve

### T5.1 `ProcessRun` schema and repository

- Goal: implement ProcessRun storage and query primitives.
- Primary test: `Integration` with temp SQLite.

### T5.2 `AgentRunner` trait and fake runner

- Goal: lock the runner port and provide a test double.
- Primary test: `Unit` / `Integration` around fake runner behavior.

### T5.3 Slot lease admission

- Goal: implement lease-based slot reservation and release semantics.
- Primary test: `Integration` with fake runner plus focused lease tests.

### T5.4 Spawn pool admission path

- Goal: convert a `SpawnAction::Process` into a live `ProcessRun`.
- Primary test: `Integration` with fake runner and real DB.

### T5.5 Resolve success path

- Goal: reap one successful process and persist `Succeeded + parsed_output`.
- Primary test: `Integration`.

### T5.6 Resolve parse-failure path

- Goal: persist `Failed` when structured output parsing fails.
- Primary test: `Integration`.

### T5.7 Stale guard

- Goal: discard output when `registered_state != current_state`.
- Primary test: `Integration`.

### T5.8 Startup recovery for orphan `Running` rows

- Goal: force-fail orphan rows on startup.
- Primary test: `Integration` for DB reconciliation; `E2E` / manual for real PID kill behavior if needed.

### T5.9 Claude Code adapter spawn wrapper

- Goal: implement the opaque Claude Code handle with stdout/stderr drain.
- Primary test: `Adapter` test around a fake process or controlled command.

## Slice 6: Post-Processing for Design / Impl PR Flow

### T6.1 `Push`

- Goal: implement push post-processing with fail-fast semantics.
- Primary test: `Integration` against temp git repo / fake remote if available.

### T6.2 `CreatePrRequest` and tracker create path

- Goal: implement `CreatePrRequest` and `create_or_find_pr`.
- Primary test: `Adapter` test with mocked tracker transport.

### T6.3 PR create race handling

- Goal: handle duplicate-open-PR race via re-query.
- Primary test: `Adapter` test simulating duplicate create response.

### T6.4 Persist `pr_number` and `acted_on_output`

- Goal: update ProcessRun bookkeeping after successful PR post-processing.
- Primary test: `Integration`.

### T6.5 Design-side running/waiting rows

- Goal: wire `DesignRunning` and `DesignReviewWaiting` to Decide and post-processing.
- Primary test: `Unit` row tests plus one integration path.

### T6.6 Impl-side running/waiting rows

- Goal: wire `ImplementationRunning` and `ImplementationReviewWaiting`.
- Primary test: `Unit` row tests plus one integration path.

## Slice 7: Fix Loops, Trusted Snapshots, Reset, and Operations

### T7.1 Trusted review snapshot table

- Goal: implement persisted trusted review snapshots.
- Primary test: `Integration` with temp SQLite.

### T7.2 `observe_pr` review-thread pagination

- Goal: fetch review threads to completion.
- Primary test: `Adapter` test with paginated mocked tracker responses.

### T7.3 Fix input materialization from frozen snapshots

- Goal: generate `review_threads.json` from persisted snapshots only.
- Primary test: `Integration`.

### T7.4 `ReplyAndResolveThread` execution

- Goal: reply/resolve one review thread successfully.
- Primary test: `Adapter` test with mocked tracker calls.

### T7.5 Per-thread eager persistence

- Goal: persist each successful `thread_id` immediately.
- Primary test: `Integration` crash-window simulation around reply progression.

### T7.6 `ci_fix_count` in `decide`

- Goal: implement increment/reset semantics for CI/conflict/review-driven fixing.
- Primary test: `Unit` row-by-row decide tests.

### T7.7 `cupola reset`

- Goal: implement soft reset for `Paused` / `Closed`.
- Primary test: `Integration`.

### T7.8 `cupola reset --hard`

- Goal: implement hard reset with `close_pr` precondition and artifact cleanup.
- Primary test: `Integration` with mocked tracker and temp git repo.

### T7.9 Operational command polish

- Goal: finish `doctor`, `logs`, `start`, and `stop` to MVP behavior.
- Primary test: `Integration` command tests; `E2E` only where real daemon process handling is necessary.

## Spikes and External-Dependency Work

These are not blockers for every earlier slice, but they should be tracked explicitly because they depend on real external behavior.

### S1. Claude Code rate-limit signal detection

- Goal: capture real quota / window error output and lock the matcher contract.
- Primary verification: `E2E` / manual prototype against real Claude Code.

### S2. Slot lease property tests

- Goal: validate drop / reap / forced kill release paths.
- Primary verification: `Unit` / property-style tests around a fake runner.

### S3. GitHub duplicate-PR race harness

- Goal: prove the adapter survives duplicate-open-PR create races.
- Primary verification: `Adapter` test with mocked 422-style response; optional `E2E` later.
