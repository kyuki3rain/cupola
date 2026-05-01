# Decision and Actions

Authoritative for: R-DE.*.

This document defines what `decide` returns and how Execute interprets it.

## Shape

```rust
struct Decision {
    next_state: State,
    metadata_updates: MetadataUpdates,
    spawn:           Option<SpawnAction>,
    post_processing: Vec<PostProcessingAction>,
    tracker_actions: Vec<TrackerAction>,
    git_actions:     Vec<GitAction>,
}
```

Execution order for one issue:

1. `metadata_updates` are already persisted before Execute starts
2. `spawn`
3. `post_processing`
4. `tracker_actions`
5. `git_actions`

`Collect + Decide + Persist` is the control-set core of the loop. `Execute` is the side-effect phase.

## MetadataUpdates

```rust
struct MetadataUpdates {
    state:        Option<State>,
    weight:       Option<TaskWeight>,
    ci_fix_count: Option<u32>,
    feature_name: Option<String>,
}
```

Late write-back produced by Execute is separate:

- `ProcessRun.pr_number`
- `ProcessRun.delivered_thread_ids`
- `ProcessRun.acted_on_output`
- `Issue.worktree_path = NULL` after cleanup

## SpawnAction

```rust
enum SpawnAction {
    Process {
        kind: ProcessKind,       // Design | DesignFix | Impl | ImplFix
        causes: Vec<FixingCause>,
        session: SessionMode,
    },
}

enum SessionMode {
    New,
    Continue(SessionId),
}
```

There is no `Init` spawn action. Initialization is a synchronous ingress phase that runs before Collect.

Defaults for automatic spawns:

| Kind | Default session |
|------|-----------------|
| `Design` | `New` |
| `Impl` | `New` |
| `DesignFix` | `Continue(latest design or design_fix session_id)`; fall back to `New` |
| `ImplFix` | `Continue(latest impl or impl_fix session_id)`; fall back to `New` |

Spawn execution:

1. runner-pool admission
2. `ProcessRun` INSERT
3. branch checkout / pull if needed
4. input bundle materialization
5. `AgentRunner::spawn(...)`
6. update `pid` / `session_id`

If steps 3-5 fail synchronously, Execute marks the row failed immediately.

## TrackerAction

```rust
enum TrackerAction {
    RejectUntrustedReadyIssue,
    CloseIssue,
}
```

`RejectUntrustedReadyIssue` is an `Idle`-entry security action only. It is never emitted for active states.

## GitAction and PostProcessingAction

```rust
enum GitAction {
    CleanupWorktree { worktree_path: String },
}

enum PostProcessingAction {
    Push { run_id: i64, branch: String },
    CreatePr {
        run_id: i64,
        head: String,
        base: String,
        title: String,
        body: String,
        strip_close_keywords: bool,
    },
    ReplyAndResolveThread {
        run_id: i64,
        thread_id: String,
        body: String,
        resolved: bool,
    },
}
```

`Push`, `CreatePr`, and review-thread replies live in `post_processing` because they need fail-fast ordering.

## Fail-fast vs best-effort

| Action kind | Behaviour |
|-------------|-----------|
| `spawn` | fail-fast for that spawn only |
| `post_processing` | fail-fast within the chain |
| `tracker_actions` | best-effort |
| `git_actions` | best-effort |

`RejectUntrustedReadyIssue` is internally fail-fast: if label removal fails, the comment is skipped so Cupola does not spam comments while leaving the label in place.

## Decision generation rules

The transition table in [state-machine.md](./state-machine.md) defines `next_state`. This document defines which actions accompany that state.

### Always emitted

Only for open `Idle` issues:

- if `snap.issue.has_ready_label && !snap.issue.ready_label_trusted`
  - emit `tracker_actions += [RejectUntrustedReadyIssue]`

No other state emits this action.

### Per next_state

| `next_state` | spawn | post_processing | tracker_actions | git_actions |
|--------------|-------|-----------------|-----------------|-------------|
| `Idle` | none | none | maybe `RejectUntrustedReadyIssue` in the special Idle case above | none |
| `DesignRunning` | `Process { Design, [], session_default }` if `design` is not already running and there is no pending un-acted-on design output | `Push + CreatePr` if latest `Design` run succeeded with `PrDraft` and `acted_on_output=false` | none | none |
| `DesignReviewWaiting` | none | none | none | none |
| `DesignFixing` | `Process { DesignFix, causes, session_default }` if `design_fix` is not already running and there is no pending undelivered reply output | `Push + ReplyAndResolveThread*` for pending `thread_id`s | none | none |
| `ImplementationRunning` | `Process { Impl, [], session_default }` if `impl` is not already running and there is no pending un-acted-on impl output | `Push + CreatePr` if latest `Impl` run succeeded with `PrDraft` and `acted_on_output=false` | none | none |
| `ImplementationReviewWaiting` | none | none | none | none |
| `ImplementationFixing` | `Process { ImplFix, causes, session_default }` if `impl_fix` is not already running and there is no pending undelivered reply output | `Push + ReplyAndResolveThread*` for pending `thread_id`s | none | none |
| `Completed` | none | none | `CloseIssue` if configured and tracker still reports the issue open | `CleanupWorktree` if `worktree_path` is set |
| `Paused` | none | none | none | none |
| `Closed` | none | none | none | none |

## Execute responsibilities

For one issue:

```text
1. spawn (if any)
2. post_processing
   - Push/CreatePr chain is fail-fast
   - ReplyAndResolveThread is attempted per remaining thread_id
3. tracker_actions
4. git_actions
5. deferred persist flush
```

Deferred persist updates:

- on `CreatePr` success: `(run_id, pr_number)` and `acted_on_output=true`
- on each successful review reply: append `(run_id, thread_id)`
- when all replies for the run are delivered: `acted_on_output=true`
- on `CleanupWorktree` success: `Issue.worktree_path=NULL`

## Why reply/resolve stays in MVP

`ReplyAndResolveThread` is not just notification. It is how Cupola reflects completed review fixes back into mutable tracker state so polling can observe progress. Without it, trusted unresolved review threads would stay unresolved and `*ReviewWaiting -> *Fixing` could loop indefinitely.

## Settled choices

- `CloseIssue` is emitted only from `Completed`.
- `Paused` and `Closed` are human-facing stop states; Cupola does not auto-restart them.
- Merge outranks issue close in implementation-phase decisions.
