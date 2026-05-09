# Build Plan

This document defines the **implementation order** for Cupola v1.

The architecture docs describe the final shape. This file describes how to reach that shape through **vertical slices** that each produce something observable and testable.

Principles:

- Prefer end-to-end slices over layer-by-layer work.
- Land the smallest runnable control-plane path first.
- Keep `decide` pure from the beginning and grow behavior row by row.
- Each slice must end with at least one manual command path or one integration-style test that proves the slice works.

## Slice 1: Bootstrap and Read-Only CLI

Goal: make the repository boot as a Cupola project and expose basic process/config visibility without any tracker or runner behavior yet.

Delivers:

- `cupola init`
- config loading / validation
- SQLite bootstrap and schema creation
- daily logger bootstrap
- `cupola status` with daemon-not-running output

Touches:

- `docs/commands/init.md`
- `docs/commands/status.md`
- `docs/architecture/data-model.md`
- future modules: `application/use_cases/init`, `application/use_cases/status`, `adapter/outbound/sqlite`, `adapter/inbound/cli`

Tables / state:

- schema creation only
- no `Issue` or `ProcessRun` rows required yet

Acceptance:

- `cupola init` creates the expected filesystem skeleton
- `cupola status` runs against a fresh DB and reports `Process: not running`

## Slice 2: Discover and Persisted Idle Issues

Goal: discover ready issues from the tracker and persist them as `Idle`, then show them in status.

Delivers:

- `Tracker::list_open_issues`
- `OpenIssueRecord -> Issue` insertion
- weight/defaulting and frozen issue snapshot persistence
- `status` issue table for `Idle`

Touches:

- `architecture/tracker.md`
- `architecture/data-model.md`
- `architecture/metadata.md`
- future modules: `application/polling/discover`, `adapter/outbound/github_tracker`, `adapter/outbound/sqlite/issues_repo`

Tables / state:

- `Issue` insert path
- no `ProcessRun` yet

Acceptance:

- integration test with mock tracker inserts one ready issue as `Idle`
- `cupola status` shows that issue after one poll cycle

## Slice 3: Pure Decide and Idle-State Control Loop

Goal: make `Collect -> Decide -> Persist` work for `Idle`, `Paused`, and `Closed` without any runner activity.

Delivers:

- `WorldSnapshot` for `IssueSnapshot`
- trusted ready-label judgment for `Idle`
- `decide(prev, snap, cfg) -> Decision`
- row-driven tests for `Idle`, `Paused`, and `Closed`
- `RejectUntrustedReadyIssue` emission

Touches:

- `architecture/state-machine.md`
- `architecture/decision.md`
- `architecture/world-snapshot.md`
- future modules: `domain/decide`, `application/polling/collect`, `application/polling/persist`

Tables / state:

- `Issue.state`
- `Issue.init_failure_count`
- `Issue.last_init_error`

Acceptance:

- per-row unit tests for every `Idle`, `Paused`, and `Closed` transition row
- one integration test proving untrusted `agent:ready` becomes `Idle + RejectUntrustedReadyIssue`

## Slice 4: InitializeWorkspace Local Action

Goal: make `Idle` issues become locally initialized through `Decide -> Execute`, without agent spawn yet.

Delivers:

- `LocalAction::InitializeWorkspace`
- worktree + branch + spec scaffold creation
- init failure accounting
- smart-routing only after a prior cycle has completed initialization

Touches:

- `architecture/polling-loop.md`
- `architecture/metadata.md`
- `commands/init.md`
- future modules: `application/polling/execute`, `adapter/outbound/git_worktree`, `adapter/outbound/filesystem`

Tables / state:

- `Issue.worktree_path`
- `Issue.init_failure_count`
- `Issue.last_init_error`

Acceptance:

- integration test: first cycle discovers issue, second cycle initializes workspace, third cycle can leave pure `Idle`
- manual check: generated spec scaffold appears under `.cupola/specs/{feature_name}/`

## Slice 5.5: Cycle Wiring

Goal: compose the existing per-phase functions (Discover / Collect / Decide / Persist / Execute) into one `cycle()` body that the `polling_loop::run` ticker drives, so the daemon stops running an empty cycle even before the spawn-pool slice lands.

Delivers:

- `CycleDeps` struct (owned `Arc<dyn Trait>` deps so the per-cycle closure stays `'static`)
- `application::cycle::cycle(&CycleDeps)` free function that walks Discover → Collect → Decide → Persist → Execute
- inline state-match Decide dispatcher for the `Idle` / `Paused` / `Closed` rows whose Decide row reads `state` alone (the typed `decide(prev, snap, cfg) -> Decision` dispatcher and the widened `KnownIssueRef` projection are owned by Slice 5.6 below)
- per-issue failure isolation in the cycle body, matching `polling-loop.md`'s "Failure isolation summary" table
- `start::run_post_pid_claim` wires the cycle into `polling_loop::run` and assembles the production `CycleDeps` (GitHub tracker, SQLite repos, GitCli worktree)
- per-issue structured INFO log (`cycle decided`) with `issue_number` / `current_state` / `next_state` so daemon operators can see transitions in the daily log

Touches:

- `architecture/polling-loop.md`
- `architecture/decision.md`
- future modules: `application/cycle`, `application/start`

Tables / state:

- `Issue.state` UPDATE via Persist's existing `update_state` write surface
- `process_runs` is intentionally not touched by the cycle yet; Resolve / spawn admission land in Slice 5.x

Acceptance:

- integration test: one `cycle()` call against fake tracker / real SQLite / panicking process-run + worktree stubs drives Discover → Decide → Persist → Execute end-to-end for one untrusted-ready `Idle` issue (`tests/cycle_wiring.rs`)
- integration test: `cupola start --foreground` with a 1s interval emits at least one `polling cycle failed` or `cycle decided` log line under `.cupola/logs/`, proving the wired path is the one production drives (`tests/start_one_cycle.rs`)

## Slice 5: Spawn Pool, Running ProcessRun, Resolve

Goal: run one agent process end to end: admit, insert `ProcessRun`, reap, parse, and retry.

Delivers:

- `AgentRunner` trait + slot lease
- single-runner pool
- `SpawnAction::Process`
- `ProcessRun` insert / resolve / parse-failure / stale-guard
- startup recovery for orphan `Running` rows
- `logs` and `status` process-run visibility

Touches:

- `architecture/agent-runner.md`
- `architecture/polling-loop.md`
- `architecture/data-model.md`
- future modules: `application/polling/resolve`, `application/polling/spawn_pool`, `adapter/outbound/claude_runner`

Tables / state:

- `ProcessRun` full lifecycle
- `pid`, `session_id`, `parsed_output`, `is_stale`, `error_message`

Acceptance:

- integration test: `DesignRunning` emits one `ProcessRun`, Resolve marks it `Succeeded`
- unit test: parse failure becomes `Failed`
- unit/integration test: startup recovery force-fails orphan `Running` rows

## Slice 6: Post-Processing for Design / Impl PR Flow

Goal: turn successful `PrDraft` output into push + PR creation with idempotent replay.

Delivers:

- `Push`
- `CreatePr`
- branch-aware PR creation
- idempotent `create_or_find_pr`
- `acted_on_output`
- `Decision` rows for `DesignRunning`, `DesignReviewWaiting`, `ImplementationRunning`, `ImplementationReviewWaiting`

Touches:

- `architecture/decision.md`
- `architecture/tracker.md`
- `architecture/state-machine.md`
- future modules: `application/polling/post_processing`, `adapter/outbound/git`, `adapter/outbound/github_tracker`

Tables / state:

- `ProcessRun.pr_number`
- `ProcessRun.acted_on_output`

Acceptance:

- integration test: successful design output yields exactly one PR reference
- retry test: re-running post-processing after a simulated crash does not create duplicate open PRs

## Slice 7: Fix Loops, Trusted Snapshots, Reset, and Operations

Goal: complete the full autonomous loop for review comments / CI / conflict / reset semantics.

Delivers:

- trusted review snapshot persistence
- fix input materialization from frozen snapshots
- `ReplyAndResolveThread` with per-thread eager persistence
- `ci_fix_count` budget handling
- `cupola reset` / `cupola reset --hard`
- `doctor`, `logs`, `stop`, and `start` polished to MVP behavior

Touches:

- `architecture/world-snapshot.md`
- `architecture/metadata.md`
- `architecture/tracker.md`
- `commands/reset.md`
- `commands/doctor.md`
- future modules: `application/polling/fix_inputs`, `application/use_cases/reset`, `adapter/outbound/github_tracker`

Tables / state:

- trusted review snapshot table
- `ProcessRun.delivered_thread_ids`
- `Issue.ci_fix_count`
- `Issue.run_generation`

Acceptance:

- integration test: trusted review comment drives `*ReviewWaiting -> *Fixing -> *ReviewWaiting`
- integration test: CI/conflict budget stops automatic fixing after `max_ci_fix_cycles`
- integration test: `reset --hard` clears PR refs and local artifacts only after `close_pr` succeeds

## Cross-Slice Guardrails

- Keep `decide` row coverage growing with each slice. Do not defer row tests to the end.
- Treat Claude Code rate-limit detection as a spike that can run in parallel with Slice 5, but do not block Slice 5 on a perfect detector. Unknown failures stay ordinary failures.
- Do not introduce manual per-phase commands during v1 implementation. They are outside scope.
- Prefer one authoritative Rust module per concept once implementation starts; markdown remains design input, not a second source of truth.
