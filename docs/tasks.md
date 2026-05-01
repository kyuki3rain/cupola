# Tasks

This task list follows [build-plan.md](./build-plan.md). Each slice should end in a runnable state before the next slice expands scope.

## Slice 1: Bootstrap and Read-Only CLI

- [ ] Scaffold module layout under `src/` for `domain`, `application`, `adapter`, and `bootstrap`
- [ ] Implement config loading and validation
- [ ] Implement SQLite bootstrap and schema initialization
- [ ] Implement logger bootstrap and daily log file creation
- [ ] Implement `cupola init`
- [ ] Implement `cupola status` for the no-daemon case
- [ ] Add one integration test for fresh-init bootstrap

## Slice 2: Discover and Persisted Idle Issues

- [ ] Define `Tracker` read model for `list_open_issues`
- [ ] Implement GitHub `list_open_issues`
- [ ] Implement `Issue` insertion from discovered ready issues
- [ ] Persist frozen issue title/body/labels and discovery-time weight
- [ ] Show `Idle` issues in `status`
- [ ] Add integration test for one discovered issue entering `Idle`

## Slice 3: Pure Decide and Idle-State Control Loop

- [ ] Implement `IssueSnapshot` collection for `Idle`
- [ ] Implement ready-label trust checks
- [ ] Implement `Decision` and `MetadataUpdates`
- [ ] Add row-by-row unit tests for `Idle`, `Paused`, and `Closed`
- [ ] Implement `RejectUntrustedReadyIssue` execution path
- [ ] Add one integration test for untrusted `agent:ready`

## Slice 4: InitializeWorkspace Local Action

- [ ] Implement `LocalAction::InitializeWorkspace`
- [ ] Implement worktree / branch / spec scaffold creation
- [ ] Persist `worktree_path`, `init_failure_count`, and `last_init_error`
- [ ] Ensure smart-routing only happens after prior-cycle initialization
- [ ] Add integration test for repeated init failure leading to `Paused`
- [ ] Add integration test for successful initialization enabling later routing

## Slice 5: Spawn Pool, Running ProcessRun, Resolve

- [ ] Implement `AgentRunner` trait and slot lease semantics
- [ ] Implement single-runner pool with admission and stall monitoring
- [ ] Implement `ProcessRun` insert / update repository methods
- [ ] Implement Claude Code spawn wrapper and opaque handle
- [ ] Implement Resolve: stdout/stderr persistence, parse success, parse failure, stale guard
- [ ] Implement startup recovery for orphan `Running` rows
- [ ] Add integration test for `DesignRunning -> ProcessRun -> Succeeded`
- [ ] Add integration test for parse failure -> `Failed`

## Slice 6: Post-Processing for Design / Impl PR Flow

- [ ] Implement `Push`
- [ ] Implement `CreatePr`
- [ ] Implement idempotent `create_or_find_pr`
- [ ] Persist `pr_number` and `acted_on_output`
- [ ] Implement `DesignRunning`, `DesignReviewWaiting`, `ImplementationRunning`, `ImplementationReviewWaiting` rows in `decide`
- [ ] Add crash-replay test for PR creation idempotency

## Slice 7: Fix Loops, Trusted Snapshots, Reset, and Operations

- [ ] Implement trusted review snapshot table and persistence
- [ ] Implement `observe_pr` review-thread pagination to completion
- [ ] Materialize `review_threads.json` from frozen trusted snapshots
- [ ] Implement `ReplyAndResolveThread` with per-thread eager persistence
- [ ] Implement `ci_fix_count` update logic in `decide`
- [ ] Implement `cupola reset` and `cupola reset --hard`
- [ ] Finish `doctor`, `logs`, `start`, and `stop` behavior
- [ ] Add integration test for review-driven fix loop
- [ ] Add integration test for CI/conflict fix budget exhaustion
- [ ] Add integration test for `reset --hard`

## Spikes and Parallel Work

- [ ] Spike: Claude Code rate-limit signal detection with real output samples
- [ ] Spike: slot lease property tests around drop / reap / kill release paths
- [ ] Spike: GitHub duplicate-PR race handling test harness
