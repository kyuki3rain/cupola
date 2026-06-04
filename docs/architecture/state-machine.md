# State Machine

Authoritative for: R-SM.* (and R-RT.* terminal-state transitions).

This document defines every workflow state and every transition. The transition table is normative; the diagram is illustrative.

## States

| State | Active? | Terminal? | Meaning |
|-------|---------|-----------|---------|
| `Idle` | yes | no | Discovered issue. Awaiting trusted `agent:ready`; if trusted and uninitialized, Decide emits `InitializeWorkspace`; if trusted and initialized, Decide smart-routes from here. |
| `DesignRunning` | yes | no | Agent is producing the design PR. |
| `DesignReviewWaiting` | yes | no | Design PR open, awaiting merge or trusted feedback. |
| `DesignFixing` | yes | no | Agent is producing fixes for the design PR. |
| `ImplementationRunning` | yes | no | Agent is producing the implementation PR. |
| `ImplementationReviewWaiting` | yes | no | Impl PR open, awaiting merge or trusted feedback. |
| `ImplementationFixing` | yes | no | Agent is producing fixes for the impl PR. |
| `Completed` | no | yes | Impl PR merged. Only persistent cleanup / optional tracker close may remain. |
| `Paused` | no | command-only | Retry exhausted. Polling no longer advances it; restart only via `cupola reset <issue>` or `cupola reset <issue> --hard`. |
| `Closed` | no | yes | The tracker issue was closed by a human. Reopen alone has no Cupola effect. |

The legacy implementation had a single `Cancelled` state. The new design splits it into:

- `Paused` — retry exhausted while the tracker issue is still open.
- `Closed` — tracker issue closed by a human.

Both are exits from the active workflow. `Paused` returns only via `reset`. `Closed` returns only via `tracker reopen + reset`.

## Diagram

```mermaid
stateDiagram-v2
    [*] --> Idle

    Idle --> DesignRunning: ready_label && trusted && initialized && no PRs
    Idle --> DesignReviewWaiting: ready_label && trusted && initialized && design_pr open
    Idle --> ImplementationRunning: ready_label && trusted && initialized && design_pr merged
    Idle --> ImplementationReviewWaiting: ready_label && trusted && initialized && impl_pr open
    Idle --> Completed: ready_label && trusted && initialized && impl_pr merged

    DesignRunning --> DesignReviewWaiting: process ok + design_pr open
    DesignRunning --> ImplementationRunning: process ok + design_pr merged

    DesignReviewWaiting --> DesignFixing: trusted review
    DesignReviewWaiting --> ImplementationRunning: design_pr merged
    DesignReviewWaiting --> DesignRunning: design_pr closed

    DesignFixing --> DesignReviewWaiting: fix process ok
    DesignFixing --> ImplementationRunning: design_pr merged mid-fix
    DesignFixing --> DesignRunning: design_pr closed mid-fix

    ImplementationRunning --> ImplementationReviewWaiting: process ok + impl_pr open
    ImplementationRunning --> Completed: process ok + impl_pr merged

    ImplementationReviewWaiting --> ImplementationFixing: trusted review / ci / conflict
    ImplementationReviewWaiting --> Completed: impl_pr merged
    ImplementationReviewWaiting --> ImplementationRunning: impl_pr closed

    ImplementationFixing --> ImplementationReviewWaiting: fix process ok
    ImplementationFixing --> Completed: impl_pr merged mid-fix
    ImplementationFixing --> ImplementationRunning: impl_pr closed mid-fix

    Idle --> Closed: issue closed
    DesignRunning --> Closed: issue closed
    DesignReviewWaiting --> Closed: issue closed
    DesignFixing --> Closed: issue closed
    ImplementationRunning --> Closed: issue closed
    ImplementationReviewWaiting --> Closed: issue closed
    ImplementationFixing --> Closed: issue closed

    Idle --> Paused: init retry exhausted
    DesignRunning --> Paused: retry exhausted
    DesignFixing --> Paused: retry exhausted
    ImplementationRunning --> Paused: retry exhausted
    ImplementationFixing --> Paused: retry exhausted

    Completed --> [*]
    Closed --> [*]
    Paused --> Idle: cupola reset
    Closed --> Idle: tracker reopen + cupola reset
```

`cupola reset` is not an automatic transition. It only happens when the user runs the command.

## Transition table (normative)

Within a single From-state, rows are evaluated in order; the first match wins. Conditions reference `WorldSnapshot` and the persisted `Issue`.

### `Idle`

`initialized ≡ prev.worktree_path.is_some()`

| Condition | To |
|-----------|-----|
| `snap.issue is Closed` | `Closed` |
| `!snap.issue.has_ready_label` | `Idle` |
| `snap.issue.has_ready_label && !snap.issue.ready_label_trusted` | `Idle` |
| `snap.issue.has_ready_label && snap.issue.ready_label_trusted && !initialized && prev.init_failure_count >= max_retries` | `Paused` |
| `snap.issue.has_ready_label && snap.issue.ready_label_trusted && !initialized && prev.init_failure_count < max_retries` | `Idle` |
| `snap.issue.has_ready_label && snap.issue.ready_label_trusted && initialized && snap.impl_pr.state == merged` | `Completed` |
| `snap.issue.has_ready_label && snap.issue.ready_label_trusted && initialized && snap.impl_pr.state == open` | `ImplementationReviewWaiting` |
| `snap.issue.has_ready_label && snap.issue.ready_label_trusted && initialized && snap.design_pr.state == merged` | `ImplementationRunning` |
| `snap.issue.has_ready_label && snap.issue.ready_label_trusted && initialized && snap.design_pr.state == open` | `DesignReviewWaiting` |
| `snap.issue.has_ready_label && snap.issue.ready_label_trusted && initialized` | `DesignRunning` |

The untrusted-ready row is a security short-circuit. If it matches, neither initialization nor smart-routing rows below it are considered in that cycle.

If the issue is open but not ready, or ready/trusted but initialization has not yet succeeded and retry budget is not exhausted, it stays `Idle`. In that latter case, Decide emits `InitializeWorkspace`.

### `DesignRunning`

| Condition | To |
|-----------|-----|
| `snap.issue is Closed` | `Closed` |
| `snap.processes.design.consecutive_failures >= max_retries` | `Paused` |
| `snap.processes.design.state == failed` | — (emit `Design` spawn) |
| `snap.processes.design.state == succeeded && latest output not yet acted on && snap.design_pr == None` | — (emit `Push` + `CreatePr`) |
| `snap.processes.design.state == succeeded && snap.design_pr.state == merged` | `ImplementationRunning` |
| `snap.processes.design.state == succeeded && snap.design_pr.state == closed` | — (emit `Design` spawn) |
| `snap.processes.design.state == succeeded && snap.design_pr.state == open` | `DesignReviewWaiting` |
| `snap.processes.design == None` | — (emit `Design` spawn) |

### `DesignReviewWaiting`

Priority: merge > closed > trusted review.

| Condition | To | `ci_fix_count` |
|-----------|-----|----------------|
| `snap.issue is Closed` | `Closed` | unchanged |
| `snap.design_pr.state == merged` | `ImplementationRunning` | reset to 0 |
| `snap.design_pr.state == closed` | `DesignRunning` | reset to 0 |
| `snap.design_pr.has_review_comments` | `DesignFixing` | reset to 0; `causes ⊇ {ReviewComments}` |
| `snap.design_pr == None` | `DesignRunning` | unchanged |

Design PR CI/conflict are intentionally ignored.

### `DesignFixing`

Priority: merge > closed > retry-exhausted > fix-result.

| Condition | To | `ci_fix_count` |
|-----------|-----|----------------|
| `snap.issue is Closed` | `Closed` | unchanged |
| `snap.design_pr.state == merged` | `ImplementationRunning` | reset to 0 |
| `snap.design_pr.state == closed` | `DesignRunning` | reset to 0 |
| `snap.design_pr == None` | `DesignRunning` | unchanged |
| `snap.processes.design_fix.consecutive_failures >= max_retries` | `Paused` | unchanged |
| `snap.processes.design_fix.state == failed` | — (emit `DesignFix` spawn) | unchanged |
| `snap.processes.design_fix.state == succeeded && pending replies remain` | — (emit `Push` + `ReplyAndResolveThread*` for remaining `thread_id`s) | unchanged |
| `snap.processes.design_fix.state == succeeded && all replies done` | `DesignReviewWaiting` | unchanged |
| `snap.processes.design_fix == None` | — (emit `DesignFix` spawn) | unchanged |

### `ImplementationRunning`

Merge outranks issue close here and in every implementation-phase state.

| Condition | To |
|-----------|-----|
| `snap.impl_pr.state == merged` | `Completed` |
| `snap.issue is Closed` | `Closed` |
| `snap.processes.impl.consecutive_failures >= max_retries` | `Paused` |
| `snap.processes.impl.state == failed` | — (emit `Impl` spawn) |
| `snap.processes.impl.state == succeeded && latest output not yet acted on && snap.impl_pr == None` | — (emit `Push` + `CreatePr`) |
| `snap.processes.impl.state == succeeded && snap.impl_pr.state == closed` | — (emit `Impl` spawn) |
| `snap.processes.impl.state == succeeded && snap.impl_pr.state == open` | `ImplementationReviewWaiting` |
| `snap.processes.impl == None` | — (emit `Impl` spawn) |

### `ImplementationReviewWaiting`

Priority: merge > closed > trusted review > CI > conflict.

| Condition | To | `ci_fix_count` |
|-----------|-----|----------------|
| `snap.impl_pr.state == merged` | `Completed` | reset to 0 |
| `snap.issue is Closed` | `Closed` | unchanged |
| `snap.impl_pr.state == closed` | `ImplementationRunning` | reset to 0 |
| `snap.impl_pr.has_review_comments` | `ImplementationFixing` | reset to 0; `causes ⊇ {ReviewComments}` |
| `snap.impl_pr.ci_status == failure && !ci_fix_exhausted` | `ImplementationFixing` | `+1`; `causes ⊇ {CiFailure}` |
| `snap.impl_pr.has_conflict && !ci_fix_exhausted` | `ImplementationFixing` | `+1`; `causes ⊇ {Conflict}` |
| `snap.impl_pr.ci_status == failure && ci_fix_exhausted` | `ImplementationReviewWaiting` | unchanged |
| `snap.impl_pr.has_conflict && ci_fix_exhausted` | `ImplementationReviewWaiting` | unchanged |
| `snap.impl_pr == None` | `ImplementationRunning` | unchanged |

### `ImplementationFixing`

Priority: merge > closed > retry-exhausted > fix-result.

| Condition | To | `ci_fix_count` |
|-----------|-----|----------------|
| `snap.impl_pr.state == merged` | `Completed` | reset to 0 |
| `snap.issue is Closed` | `Closed` | unchanged |
| `snap.impl_pr.state == closed` | `ImplementationRunning` | reset to 0 |
| `snap.impl_pr == None` | `ImplementationRunning` | unchanged |
| `snap.processes.impl_fix.consecutive_failures >= max_retries` | `Paused` | unchanged |
| `snap.processes.impl_fix.state == failed` | — (emit `ImplFix` spawn) | unchanged |
| `snap.processes.impl_fix.state == succeeded && pending replies remain` | — (emit `Push` + `ReplyAndResolveThread*` for remaining `thread_id`s) | unchanged |
| `snap.processes.impl_fix.state == succeeded && all replies done` | `ImplementationReviewWaiting` | unchanged |
| `snap.processes.impl_fix == None` | — (emit `ImplFix` spawn) | unchanged |

### `Completed`

Terminal. No further state changes. Persistent actions still fire each cycle until DB confirms:

- `CleanupWorktree` if `worktree_path` is non-NULL.
- `CloseIssue` if `tracker.close_issue_on_completed == true` and the tracker still reports the issue as open.

### `Paused`

No snapshot-driven transitions. `Paused` is terminal for the polling loop. Only an explicit `cupola reset` command moves it back to `Idle`.

### `Closed`

No snapshot-driven transitions. Reopening the tracker issue alone has no Cupola effect. `Closed -> Idle` requires:

1. the tracker issue is open again, and
2. `cupola reset <issue>` is run.

## Effects associated with transitions

Effects are emitted by Decide; see [decision.md](./decision.md) for the exact mapping. Highlights:

- `Idle` does not spawn `Init`. Initialization is a synchronous local action emitted by Decide and executed inside Execute.
- `* -> Closed`: no tracker notification; state change only.
- `* -> Paused`: no tracker notification and no issue close.
- `* -> Completed`: the persistent actions `CleanupWorktree` and, if configured, `CloseIssue` re-fire until done.

## Worked scenarios

### Normal path

```text
Idle
  -> DesignRunning
  -> DesignReviewWaiting
  -> ImplementationRunning
  -> ImplementationReviewWaiting
  -> Completed
```

### Reopen after human close

```text
ImplementationReviewWaiting
  -> Closed            (tracker issue closed)
  -> tracker reopen    (no Cupola state change)
  -> cupola reset 42   (Closed -> Idle)
  -> next cycle smart-routes from Idle
```

### Retry exhausted

```text
DesignRunning
  -> design ProcessRun fails 3 consecutive times
  -> Paused
  -> user inspects logs / fixes environment
  -> cupola reset 42
  -> Idle
```

### Initialization failure

```text
Idle (ready, trusted, no worktree)
  -> InitializeWorkspace fails repeatedly
  -> Idle while init_failure_count < max_retries
  -> Paused once init_failure_count >= max_retries
```

## Trust boundary

`agent:ready` is an `Idle`-entry label only.

- Trust checks for the label actor run only for open `Idle` issues with `agent:ready`.
- `RejectUntrustedReadyIssue` is emitted only from that situation.
- Once an issue has left `Idle`, the presence or absence of `agent:ready` is inert.
