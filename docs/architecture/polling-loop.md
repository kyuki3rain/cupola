# Polling Loop

Authoritative for: R-PL.*.

The polling loop runs every `polling_interval_secs` (default 60s).

Operationally, one cycle is:

```text
Resolve -> Discover -> Initialize -> Collect -> Decide -> Persist -> Execute
```

Conceptually, those seven steps form four larger groups:

- `Resolve`
- `Discover + Initialize`
- `Collect + Decide + Persist`
- `Execute`

`Decide` is the only pure step. `Collect` is read-only. Every other step may write the DB.

## Phase 1: Resolve

Reap finished spawns, parse output, mark `ProcessRun` final state. No tracker I/O.

```text
for entry in spawn_pool.collect_exited():
    persist stdout/stderr to disk
    if entry.registered_state != DB.read_issue_state(entry.issue_id):
        mark run stale + failed/succeeded, drop parsed_output
        continue
    if exit failed:
        mark run failed + error_message
        continue
    parse stdout to ParsedOutput
    mark run succeeded + parsed_output
```

Resolve always runs, even if later tracker I/O fails. This keeps child-process recovery independent from tracker availability.

## Phase 2: Discover

Read tracker for open issues and insert new `agent:ready` issues into DB as `Idle`.

```text
open = tracker.list_open_issues()
for issue in open:
    if issue.has_ready_label and issue.tracker_issue_number not in DB:
        DB.insert(Issue {
            state = Idle,
            feature_name = "issue-{N}",
            weight = issue.weight.unwrap_or(Medium),
            frozen_issue_title = issue.title,
            frozen_issue_body = issue.body,
            frozen_issue_labels_json = issue.labels,
            run_generation = 0,
            ci_fix_count = 0,
            init_failure_count = 0,
            last_init_error = NULL,
            worktree_path = NULL,
        })
```

If `list_open_issues` fails: skip `Discover` onward for this cycle. `Resolve` already ran and is not rolled back.

The `open` issue set is reused later in the same cycle; the expensive bulk issue listing is not repeated.

## Phase 3: Initialize

Synchronously prepare local workspace for `Idle` issues that are eligible to enter the workflow and do not yet have a worktree.

Eligibility:

- issue is `Idle`
- tracker still reports the issue open
- `agent:ready` is present
- ready-label actor is trusted
- `Issue.worktree_path IS NULL`

For each eligible issue:

1. create `.cupola/worktrees/{feature_name}/`
2. create local branches
3. scaffold spec files
4. update `Issue.worktree_path`
5. clear `last_init_error`
6. reset `init_failure_count` to 0

On failure:

- leave `Issue.state = Idle`
- increment `init_failure_count`
- write `last_init_error`

Initialization is intentionally synchronous and local-only. It is not an `AgentRunner` spawn, does not create a `ProcessRun`, and does not consume runner slots.

MVP executes Initialize work through a small fixed-cap blocking pool, for example `spawn_blocking` with cap `K=2`. The cap is implementation-owned and not user-configurable. Initialization results are collected per issue; one issue's failure must not discard or roll back another issue's successful initialization.

## Phase 4: Collect

Build `WorldSnapshot` per issue. No DB writes.

Collect also gathers any newly trusted review-comment snapshot candidates discovered this cycle. Those candidates are not written here; they are handed to Persist.

See [world-snapshot.md](./world-snapshot.md) for snapshot shape and observation budget.

## Phase 5: Decide

Pure function:

```text
fn decide(prev: &Issue, snap: &WorldSnapshot, cfg: &Config) -> Decision
```

Smart routing from `Idle` happens here, after synchronous initialization has already had a chance to populate `worktree_path`.

## Phase 6: Persist

Persist applies two kinds of write:

1. `Decision.metadata_updates` for the `Issue`
2. immutable trusted review snapshots gathered during Collect

If either write fails for an issue, Execute is skipped for that issue this cycle. This is the fail-closed boundary for immutable agent inputs.

## Phase 7: Execute

Run the action lists in this order, per issue:

1. `spawn` — admit to runner pool or defer
2. `post_processing` — fail-fast for `Push`/`CreatePr`; per-thread retry for review replies
3. `tracker_actions` — best-effort
4. `git_actions` — best-effort

In the MVP, Execute processes issues sequentially inside the cycle. This keeps all DB writes compatible with the single-writer SQLite rule while preserving per-issue failure isolation.

After all issues are processed, Execute flushes the deferred-persist batch:

- `ProcessRun.pr_number`
- `ProcessRun.delivered_thread_ids`
- `ProcessRun.acted_on_output`
- `Issue.worktree_path = NULL` for successful cleanup

## Runner pool

The runner pool manages agent spawns only.

```rust
struct RunnerPool {
    runners: Vec<Box<dyn AgentRunner>>,
    entries: HashMap<i64 /* run_id */, SpawnEntry>,
}
```

Admission:

```text
for runner in runners by priority:
    if runner.try_acquire_slot() succeeds:
        try runner.spawn(...)
        on success: INSERT ProcessRun, register handle
        on rate-limit refusal: cache cooldown, try next runner or defer
        on sync failure: INSERT failed ProcessRun
        return
defer
```

When all runners refuse:

- no `ProcessRun` row is inserted
- `Issue.state` stays unchanged
- retry counters do not move
- the same spawn decision is reconsidered next cycle

This is a capacity block, not a workflow failure.

## Rate-limit handling

Three paths feed the same outcome:

1. pre-spawn cooldown hit
2. spawn-time rate-limit refusal
3. post-spawn detection from agent exit pattern

In all three cases:

- the issue state stays where it is
- retry accounting is untouched
- subsequent spawns defer until cooldown expires

Post-spawn rate limits are persisted as `ProcessRun.state = Failed` plus `is_stale = true`, so they do not count toward `consecutive_failures`.

## Stale guard

On reap, if `registered_state != DB.read_issue_state(issue_id)`, the run is marked `is_stale=true`. Stale runs are excluded from retry accounting and their `parsed_output` is discarded.

This prevents obsolete fix replies or PR drafts from acting on a workflow that has already moved on.

## Failure isolation summary

| Failure | Effect |
|---------|--------|
| `list_open_issues` fails | `Resolve` already ran; skip `Discover` onward for this cycle |
| `observe_pr` fails for one PR | Skip that issue for `Collect -> Execute`; others proceed |
| `check_label_actor` fails for one issue | Skip initialization / decisioning for that issue this cycle; do not treat as untrusted |
| Decide fails for one issue | Log and skip that issue |
| Execute `spawn` fails synchronously | Mark that `ProcessRun` failed; retry next cycle |
| Execute fail-fast post-processing fails | Stop that chain; `acted_on_output` stays false; retry next cycle |
| Execute best-effort action fails | Log and continue |

If Cupola crashes after a successful `CreatePr` or partial thread replies but before deferred persist, the next cycle may re-emit the same actions. This is safe because PR creation is idempotent on head branch and review replies persist completion per `thread_id`.

## Startup recovery

On `cupola start`:

1. read every `ProcessRun` row where `state == Running`
2. if `pid` is live, SIGKILL once
3. mark the row `state=Failed`, `is_stale=true`, `error_message="orphaned at startup"`, `pid=NULL`, `finished_at=now()`
4. start the polling loop

This ensures old daemon crashes do not leave phantom running processes.

## Graceful shutdown

On SIGTERM / SIGINT / SIGHUP:

1. stop starting new cycles
2. SIGTERM live in-memory pool entries
3. wait up to 10 seconds
4. SIGKILL remaining in-memory pool stragglers
5. run a final Resolve pass over those same exited / killed entries, clearing `pid` and writing final `ProcessRun` state before exit
6. exit

The pool is the authoritative owner of live child-process handles during a daemon run. DB `state=Running` rows are not re-scanned during graceful shutdown; they are reconciled by the final Resolve pass and, if needed, by startup recovery on the next daemon start.

## Cycle pseudocode

```rust
async fn cycle(cfg: &Config, deps: &Deps) -> Result<()> {
    // 1. Resolve
    let exited = deps.pool.collect_exited();
    for entry in exited {
        deps.resolve.handle(entry).await;
    }
    deps.pool.scan_stalls(cfg.stall_timeout_secs);

    // 2. Discover
    let open_set = match deps.tracker.list_open_issues().await {
        Ok(o) => o,
        Err(e) => {
            warn!(?e, "discover failed; skipping rest of cycle");
            return Err(e);
        }
    };
    deps.discovery.insert_new_ready_issues(&open_set).await?;

    // 3. Initialize
    deps.initialize.run(&open_set, cfg).await?;

    // 4. Collect
    let issues = deps.issue_repo.find_all().await?;
    let mut collected = Vec::new();
    for issue in &issues {
        match deps.collect.build(issue, &open_set).await {
            Ok(bundle) => collected.push((issue.clone(), bundle)),
            Err(e) => warn!(issue = issue.tracker_issue_number, ?e, "skip issue"),
        }
    }

    // 5. Decide
    let decisions: Vec<_> = collected
        .iter()
        .map(|(issue, bundle)| (issue, decide(issue, &bundle.snapshot, cfg), &bundle.new_review_snapshots))
        .collect();

    // 6. Persist
    for (issue, decision, new_review_snapshots) in &decisions {
        deps.persist.apply(issue.id, &decision.metadata_updates, new_review_snapshots).await?;
    }

    // 7. Execute
    for (issue, decision, _) in &decisions {
        deps.execute.run(issue, decision).await;
    }
    deps.execute.flush_deferred_persists().await?;

    Ok(())
}
```

## Ordering rationale

- `Resolve` must run before any tracker step so child-process cleanup is never blocked by tracker outage.
- `Discover + Initialize` is the ingress set. It turns newly ready issues into locally prepared managed issues.
- `Collect + Decide + Persist` is the control set.
- `Execute` is isolated last because it performs side effects against git, tracker, and runners.
