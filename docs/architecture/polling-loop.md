# Polling Loop

Authoritative for: R-PL.*.

The polling loop runs every `polling_interval_secs` (default 60s).

Operationally, one cycle is:

```text
Resolve -> Discover -> Collect -> Decide -> Persist -> Execute
```

Conceptually, those six steps form four larger groups:

- `Resolve`
- `Discover`
- `Collect + Decide + Persist`
- `Execute`

`Decide` is the only pure step. `Collect` is read-only. Every other step may write the DB.

## Phase 1: Resolve

Reap finished spawns, parse output, mark `ProcessRun` final state. No tracker I/O.

```text
for entry in spawn_pool.collect_exited():
    persist stdout/stderr to disk
    if entry.registered_state != DB.read_issue_state(entry.issue_id):
        mark run failed + is_stale=true + error_message, drop parsed_output
        continue
    if exit carried a known rate-limit signal:
        mark run failed + is_stale=true + error_message
        continue
    if exit failed:
        mark run failed + error_message
        continue
    parse stdout to ParsedOutput
    mark run succeeded + parsed_output
```

Resolve always runs, even if later tracker I/O fails. This keeps child-process recovery independent from tracker availability.
There is no fallback that converts parse failure into synthetic success output: parse failure is an ordinary `Failed` run and consumes retry budget.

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

## Phase 3: Collect

Build `WorldSnapshot` per issue. No DB writes.

Collect also gathers any newly trusted review-comment snapshot candidates discovered this cycle. Those candidates are not written here; they are handed to Persist.

Trust checks for the `agent:ready` label actor also happen here. `ready_label_trusted` is part of the snapshot, so later phases do not need a second trust lookup just to decide whether initialization is allowed.
When fix input is later materialized, `review_threads.json` is built from the persisted trusted review snapshots gathered through this path, not from live tracker comment text.

See [world-snapshot.md](./world-snapshot.md) for snapshot shape and observation budget.

## Phase 4: Decide

Pure function:

```text
fn decide(prev: &Issue, snap: &WorldSnapshot, cfg: &Config) -> Decision
```

`Idle` issues can emit `LocalAction::InitializeWorkspace` when all of these are true:

- tracker still reports the issue open
- `agent:ready` is present
- ready-label actor is trusted
- `Issue.worktree_path IS NULL`
- `Issue.init_failure_count < max_retries`

Initialization is therefore a normal Decide/Execute effect, not a standalone polling phase.

Smart routing from `Idle` happens only after a prior cycle has completed initialization and persisted `worktree_path`.

## Phase 5: Persist

Persist applies two kinds of write:

1. `Decision.next_state` plus `Decision.metadata_updates` for the `Issue`
2. immutable trusted review snapshots gathered during Collect

If either write fails for an issue, Execute is skipped for that issue this cycle.
Immutable snapshot persistence is the security-critical fail-closed boundary. Implementations may also skip Execute on any other Persist failure for simplicity, but only snapshot persistence is security-sensitive by requirement.

## Phase 6: Execute

Run the action lists in this order, per issue:

1. `local_actions`
2. `spawn`
3. `post_processing`
4. `tracker_actions`
5. `git_actions`

In the MVP, Execute processes issues sequentially inside the cycle. Combined with the per-Connection `Mutex` + WAL + `busy_timeout` policy (see `data-model.md` SQLite runtime policy), this keeps Resolve / Persist / Execute writes from racing across the three repository Connections while preserving per-issue failure isolation.

### Local actions

`InitializeWorkspace` performs synchronous local setup:

1. create `.cupola/worktrees/{feature_name}/`
2. create local branches
3. scaffold spec files
4. update `Issue.worktree_path`
5. clear `last_init_error`
6. reset `init_failure_count` to 0

On failure:

- leave `Issue.state` as already persisted for this cycle (normally still `Idle`)
- increment `init_failure_count`
- write `last_init_error`
- stop this issue's Execute path immediately

`InitializeWorkspace` is local-only. It does not create a `ProcessRun` and does not consume runner slots.

### Action-triggered persistence

Execute persists action bookkeeping eagerly inside each per-issue pass:
every successful action writes its DB state before Execute moves on to
the next action. There is no end-of-cycle batch flush.

- `ProcessRun.pr_number` and `ProcessRun.acted_on_output` — flipped
  together via `mark_pr_created` immediately after a `CreatePr`
  succeeds inside `execute_post_processing`. PR-producing runs only;
  fix runs never write `acted_on_output` (their completion gate is
  `delivered_thread_ids` completeness — see `decision.md`'s "Pending
  reply definition").
- `ProcessRun.delivered_thread_ids` — appended via
  `append_delivered_thread_id` immediately after each successful
  `ReplyAndResolveThread`, before the next thread is attempted.
- `Issue.worktree_path = NULL` — via `clear_worktree_path`
  immediately after a successful `CleanupWorktree` inside
  `execute_git_actions`.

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

The pool also owns stall detection. It watches each live `AgentHandle.started_at()` against `stall_timeout_secs`, requests termination / kill for timed-out handles, and relies on Resolve to persist the final failed state after reap.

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

Unknown failures must not be classified as rate limits. Only positively identified backend quota signals take the `is_stale=true` rate-limit path; all other failures remain ordinary retry-consuming failures.

## Stale guard

`is_stale` is the persisted "excluded from retry accounting" flag on `ProcessRun`.

In the MVP it is set for:

- state-mismatch reaps (`registered_state != current_state`)
- known post-spawn rate-limit exits
- orphan recovery on startup

When a run is stale, its output must not affect workflow retry logic or post-processing decisions. Resolve therefore discards `parsed_output` for stale runs, and Decide ignores stale runs explicitly even if any output fields were still present.

## Failure isolation summary

| Failure | Effect |
|---------|--------|
| `list_open_issues` fails | `Resolve` already ran; skip `Discover` onward for this cycle |
| `observe_pr` fails for one PR | Skip that issue for `Collect -> Execute`; others proceed |
| ready-label trust lookup fails for one issue | Skip that issue for this cycle; do not treat as untrusted |
| Decide fails for one issue | Log and skip that issue |
| Execute `InitializeWorkspace` fails | Record `init_failure_count` / `last_init_error`; later issues continue |
| Execute `spawn` fails synchronously | Mark that `ProcessRun` failed; retry next cycle |
| Execute fail-fast post-processing fails | Stop that chain; CreatePr leaves `acted_on_output=false`, fix runs leave `delivered_thread_ids` partial; retry next cycle |
| Execute best-effort action fails | Log and continue |

If Cupola crashes between a successful `CreatePr` (or per-thread reply) and the matching eager persist call, the next cycle may re-emit the same actions. This is safe because PR creation is idempotent on head branch and review replies persist completion per `thread_id` before the next thread is attempted.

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
6. As a final safety net, the `ChildProcessRegistry` (a bootstrap-owned set of currently-registered live agent-child PIDs — entries are added at `register` time and removed at `unregister` time when the handle is reaped or dropped) sends SIGKILL to whatever PIDs remain in the set after the pool's drain. This catches the unlikely case where a child was admitted by a runner adapter but never observed by the pool (e.g. a Drop path that ran before the pool registered the handle). The registry is owned by `start.rs::run_post_pid_claim` and threaded into each runner via `RunnerConfig.child_registry`.
7. exit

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

    // 3. Collect
    let snapshots = deps.collect.build_world_snapshots(&open_set).await?;

    // 4. Decide
    let decisions = deps.decide_all(&snapshots, cfg);

    // 5. Persist
    deps.persist.apply(&decisions).await?;

    // 6. Execute
    deps.execute.run(decisions).await?;

    Ok(())
}
```

`InitializeWorkspace` is part of step 6. If Decide emitted it for an `Idle` issue, that cycle performs local setup and persists the resulting `worktree_path` / init failure fields before the next cycle decides how to smart-route that issue.
