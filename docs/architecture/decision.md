# Decision and Actions

Authoritative for: R-DE.*.

This document defines what `decide` returns and how Execute interprets it.

## Shape

```rust
struct Decision {
    next_state: State,
    metadata_updates: MetadataUpdates,
    local_actions:    Vec<LocalAction>,
    spawn:           Option<SpawnAction>,
    post_processing: Vec<PostProcessingAction>,
    tracker_actions: Vec<TrackerAction>,
    git_actions:     Vec<GitAction>,
}
```

Execution order for one issue:

1. `metadata_updates` are already persisted before Execute starts
2. `local_actions`
3. `spawn`
4. `post_processing`
5. `tracker_actions`
6. `git_actions`

Field order is authoritative. There is no separate numeric priority system.

## MetadataUpdates

```rust
struct MetadataUpdates {
    ci_fix_count: Option<u32>,
}
```

`next_state` is persisted separately from `MetadataUpdates`. `MetadataUpdates` holds only non-state Issue fields that Decide/Persist own.

Execute-owned writes outside Persist are eager per-action — each lands
inside the per-issue Execute pass as soon as its triggering action
succeeds:

- `ProcessRun.pr_number` and `ProcessRun.acted_on_output` — flipped
  together via `mark_pr_created` on `CreatePr` success. Fix runs never
  write `acted_on_output`; their equivalent gate is
  `delivered_thread_ids` completeness (see "Execute responsibilities"
  below).
- per-thread `delivered_thread_ids` appends after each successful
  review reply, before the next thread is attempted
- `Issue.worktree_path = NULL` after a successful `CleanupWorktree`

Fields such as `Issue.worktree_path`, `Issue.init_failure_count`, `Issue.last_init_error`, and `Issue.run_generation` are intentionally outside `MetadataUpdates`. They belong to local-action execution, reset, or Execute-owned action-triggered persistence rather than Decide/Persist.

## LocalAction and SpawnAction

```rust
enum LocalAction {
    InitializeWorkspace,
}
```

`InitializeWorkspace` is emitted only from `Idle` when the issue is trusted-ready, still uninitialized, and retry budget remains. It is synchronous local setup executed in `Execute`, not a runner spawn.

```rust
enum SpawnAction {
    Process {
        kind: ProcessRunKind,    // Design | DesignFix | Impl | ImplFix
        causes: Vec<FixingCause>,
        session: SessionMode,
    },
}

enum SessionMode {
    New,
    Continue(SessionId),
}
```

There is no `Init` spawn action.

MVP automatic spawns always use `SessionMode::New`.

`Continue(SessionId)` remains in the contract so future business logic can opt into resume using persisted `ProcessRun.session_id`.

`SpawnAction` intentionally omits branch/worktree fields. Execute derives execution context from the persisted `Issue`:

- worktree = `Issue.worktree_path` (must be non-NULL)
- `Design` / `DesignFix` -> `cupola/{feature_name}/design`
- `Impl` / `ImplFix` -> `cupola/{feature_name}/main`

For implementation phases, Execute checks out and pulls the impl branch before spawn.

## TrackerAction

```rust
enum TrackerAction {
    RejectUntrustedReadyIssue,
    CloseIssue,
}
```

`RejectUntrustedReadyIssue` is an `Idle`-entry security action only. It is never emitted for active states.
In the MVP it removes the untrusted `agent:ready` label only; it does not post a tracker comment.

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
        strip_close_keywords: bool,   // true for design PRs when configured; false for impl PRs
    },
    ReplyAndResolveThread {
        run_id: i64,
        pr_number: u64,
        thread_id: String,
        body: String,
        resolved: bool,
    },
}
```

`Push`, `CreatePr`, and review-thread replies live in `post_processing` because they need fail-fast ordering.

Compared to the legacy implementation, some effective action ordering is intentionally different: `tracker_actions` now run before `git_actions` because field order, not numeric priorities, is authoritative.

## Fail-fast vs best-effort

| Action kind | Behaviour |
|-------------|-----------|
| `local_actions` | fail-fast for that issue |
| `spawn` | fail-fast for that spawn only |
| `post_processing` | fail-fast within the chain |
| `tracker_actions` | best-effort |
| `git_actions` | best-effort |

## Decision generation rules

The transition table in [state-machine.md](./state-machine.md) defines `next_state`. This document defines which actions accompany that state.

### Always emitted

Only for open `Idle` issues:

- if `snap.issue.has_ready_label && !snap.issue.ready_label_trusted`
  - emit `tracker_actions += [RejectUntrustedReadyIssue]`

### Idle decision breakdown

When the current state is `Idle`:

- closed issue -> `next_state=Closed`
- no ready label -> `next_state=Idle`
- untrusted ready label -> `next_state=Idle` plus `RejectUntrustedReadyIssue`
- trusted ready label, uninitialized, retry exhausted -> `next_state=Paused`
- trusted ready label, uninitialized, retry budget remains -> `next_state=Idle` plus `InitializeWorkspace`
- trusted ready label, initialized -> smart-route by observed PR state

### Per next_state

| `next_state` | local_actions | spawn | post_processing | tracker_actions | git_actions |
|--------------|---------------|-------|-----------------|-----------------|-------------|
| `Idle` | `InitializeWorkspace` if trusted-ready, uninitialized, and below init retry limit; otherwise none | none | none | maybe `RejectUntrustedReadyIssue` in the special Idle case above | none |
| `DesignRunning` | none | `Process { Design, [], SessionMode::New }` if `design` is not already running and there is no pending un-acted-on non-stale design output | `Push + CreatePr` if latest non-stale `Design` run succeeded with `PrDraft`, `acted_on_output=false`, and no design PR is already recorded | none | none |
| `DesignReviewWaiting` | none | none | none | none | none |
| `DesignFixing` | none | `Process { DesignFix, causes, SessionMode::New }` if `design_fix` is not already running and there is no pending undelivered non-stale reply output | `Push + ReplyAndResolveThread*` for pending `thread_id`s | none | none |
| `ImplementationRunning` | none | `Process { Impl, [], SessionMode::New }` if `impl` is not already running and there is no pending un-acted-on non-stale impl output | `Push + CreatePr` if latest non-stale `Impl` run succeeded with `PrDraft`, `acted_on_output=false`, and no impl PR is already recorded | none | none |
| `ImplementationReviewWaiting` | none | none | none | none | none |
| `ImplementationFixing` | none | `Process { ImplFix, causes, SessionMode::New }` if `impl_fix` is not already running and there is no pending undelivered non-stale reply output | `Push + ReplyAndResolveThread*` for pending `thread_id`s | none | none |
| `Completed` | none | none | none | `CloseIssue` if configured and tracker still reports the issue open | `CleanupWorktree` if `worktree_path` is set |
| `Paused` | none | none | none | none | none |
| `Closed` | none | none | none | none | none |

When the current state is `ImplementationReviewWaiting` and only CI/conflict remains but `ci_fix_exhausted=true`, `next_state` stays `ImplementationReviewWaiting` and no actions are emitted.

## Pending reply definition

For a successful fix run:

```text
pending_thread_ids =
  parsed_output.ThreadReplies.thread_ids
  minus delivered_thread_ids
```

If that set is non-empty, Decide emits `ReplyAndResolveThread` only for those remaining thread IDs.

Stale runs are ignored when evaluating both "pending un-acted-on output" and `pending_thread_ids`. In practice, Resolve clears `parsed_output` for stale runs, but Decide should treat `is_stale=true` as an explicit exclusion rule rather than relying on that side effect alone.

Crash recovery relies on explicit idempotency at this layer:

- `CreatePr` may re-fire after a crash before `mark_pr_created` lands; this is safe because tracker-side PR creation is idempotent on head branch.
- `ReplyAndResolveThread` is **not** backend-idempotent on its own. Execute must persist each successful `thread_id` immediately after that single reply succeeds, so a crash can only duplicate work that was not yet acknowledged in the DB.

## Execute responsibilities

For one issue:

```text
1. local_actions
   - `InitializeWorkspace` is fail-fast; on failure it updates `init_failure_count` / `last_init_error` and stops this issue's Execute path
2. spawn (if any)
3. post_processing
   - Push/CreatePr chain is fail-fast
   - on CreatePr success: `mark_pr_created` writes `(pr_number, acted_on_output=true)` immediately, before continuing the chain
   - ReplyAndResolveThread is attempted per remaining thread_id
   - each successful reply immediately persists its `thread_id` before moving to the next thread
4. tracker_actions
5. git_actions
   - on CleanupWorktree success: `clear_worktree_path` clears `Issue.worktree_path` immediately
```

Execute-owned DB writes are **eager per-action**: each successful
action persists its bookkeeping before Execute moves on. There is no
end-of-cycle batch flush.

Action-triggered persistence (each fires immediately when its action
succeeds):

- `CreatePr` success — `(run_id, pr_number)` and `acted_on_output=true`
  in one atomic UPDATE via `mark_pr_created`
- `ReplyAndResolveThread` success — append the delivered `thread_id`
  to `ProcessRun.delivered_thread_ids` before attempting the next
  thread
- `CleanupWorktree` success — `Issue.worktree_path = NULL` via
  `clear_worktree_path`

Fix-run reply chains do **not** write `acted_on_output`. The
per-thread `delivered_thread_ids` appends above are the only DB write
they emit on success. Decide then treats the run as fully acted-on by
computing `pending = thread_ids \ delivered_thread_ids` in
`build_push_and_reply_chain` / `has_pending_thread_replies`; when that
set is empty the issue advances to `*ReviewWaiting` without an explicit
boolean flip.

## Why reply/resolve stays in MVP

`ReplyAndResolveThread` is not just notification. It is how Cupola reflects completed review fixes back into mutable tracker state so polling can observe progress. Without it, trusted unresolved review threads would stay unresolved and `*ReviewWaiting -> *Fixing` could loop indefinitely.
