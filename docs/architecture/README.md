# Architecture Overview

Cupola is an issue-driven local agent control plane: it watches an issue tracker, drives a state machine per issue, and orchestrates an AI agent through Design → Implementation. This document is the index for the architecture docs.

The full requirement list is in [`../requirements.md`](../requirements.md). Every architectural decision below is traceable to one or more requirement IDs (`R-*`).

## Document index

| File | Concern | Authoritative for |
|------|---------|-------------------|
| [state-machine.md](./state-machine.md) | States and transitions | R-SM.* |
| [decision.md](./decision.md) | What `decide` returns; how Execute interprets it | R-DE.* |
| [world-snapshot.md](./world-snapshot.md) | What Collect builds; how observation is shaped | R-IT.*, R-RT.1 |
| [polling-loop.md](./polling-loop.md) | The polling loop and process management | R-PL.* |
| [data-model.md](./data-model.md) | Issue, ProcessRun, Config schemas | R-DM.* |
| [metadata.md](./metadata.md) | Per-field update rules and ownership | R-DM.*, R-SM.11–14 |
| [agent-runner.md](./agent-runner.md) | Agent abstraction, sessions, skills | R-AR.* |
| [tracker.md](./tracker.md) | Issue tracker abstraction (GitHub / GitLab) | R-IT.* |

## Layered structure

```
┌─────────────────────────────────────────────┐
│  bootstrap (DI, wiring, daemon entrypoint)  │
├─────────────────────────────────────────────┤
│  adapter/                                    │
│    inbound/   (CLI commands)                 │
│    outbound/  (Tracker, AgentRunner, DB,     │
│                Worktree)                     │
├─────────────────────────────────────────────┤
│  application/                                │
│    polling/   (Resolve/Discover/Collect/     │
│                Decide/Persist/Execute)       │
│    use_cases/ (init, doctor, status, …)      │
│    ports/     (trait definitions)            │
├─────────────────────────────────────────────┤
│  domain/      (State, Issue, ProcessRun,     │
│                WorldSnapshot, Decision,      │
│                decide() function)            │
└─────────────────────────────────────────────┘
```

Dependencies point inward only. `domain` is pure (no I/O, no async). `application` defines ports and orchestrates use cases. `adapter` implements ports against concrete external systems. `bootstrap` is the only place that knows all concrete types.

For MVP ergonomics, object-safe async ports use the `async-trait` pattern. This keeps `Box<dyn Tracker>` / `Box<dyn AgentRunner>` straightforward while the architecture remains adapter-neutral.

SQLite remains synchronous at the driver layer in v1. Async application code must therefore cross into storage through `spawn_blocking`, a dedicated writer task, or an equivalent bridge; it must not hold a `rusqlite::Connection` lock across `.await`.

## Rules of thumb

1. **`decide` is pure.** No I/O, no `async`, no DB. Tested by feeding it `(Issue, WorldSnapshot, Config)` triples and asserting on a `Decision` struct.
2. **WorldSnapshot is a state, not an event.** Cupola does not consume webhook events; every cycle observes the current world afresh. Same observation for several cycles in a row is normal and idempotent.
3. **Effects are typed.** No generic `Effect` enum; the `Decision` struct names exactly which spawn, post-processing, tracker action, and git action are needed.
4. **One spawn per issue per cycle.** A `Decision` carries `Option<SpawnAction>`, never a list. This is enforced at the type level.
5. **All agent invocations go through one runner trait.** Cupola v1 ships only a Claude Code adapter, but the `AgentRunner` interface and multi-runner failover remain architectural requirements.
6. **All tracker access goes through one tracker trait.** GitHub is the reference; GitLab follows the same shape, though some v1 config vocabulary is intentionally GitHub-shaped.
7. **Resolve does not do I/O against the tracker.** Reaping a finished spawn produces parsed output stored on the `ProcessRun`. Push / PR creation / thread replies happen as `PostProcessingAction`s emitted by Decide on the next cycle.
8. **The daemon owns the live runner pool.** Cupola v1 has no per-phase manual workflow commands, so runner admission stays inside the polling daemon only.
9. **`Cancelled` does not exist.** It is split into `Closed` (terminal, human closed the issue) and `Paused` (recoverable only by explicit command). Reopen alone does nothing; restart is always explicit (`cupola reset`).
10. **Persistent actions re-fire until DB confirms success.** `CleanupWorktree`, `CloseIssue`, PR creation, and per-thread reply delivery are all idempotent and retried until the underlying DB state says they are done.
11. **Initialization is a local action.** It is emitted by `decide`, executed inside `Execute`, is not a `ProcessRun`, and is not a workflow state.

## Polling cycle at a glance

```
every polling_interval_secs:
  Resolve    → reap finished spawns: parse output, mark succeeded/failed/stale
  Discover   → list open issues with agent:ready, INSERT new ones as Idle
  Collect    → for each issue: build WorldSnapshot + trusted review snapshot candidates
  Decide     → for each issue: (issue, snapshot, config) → Decision  [pure]
  Persist    → for each issue: apply next_state + metadata updates + trusted review snapshots
  Execute    → for each issue: run local_actions → spawn → post_processing → tracker actions → git actions
```

Phase ordering is non-negotiable: each later phase reads what the earlier ones produced in the same cycle.

## Reading order

If you are new to the codebase, read in this order:

1. [data-model.md](./data-model.md) — what entities exist
2. [state-machine.md](./state-machine.md) — how state evolves
3. [world-snapshot.md](./world-snapshot.md) — what Decide sees
4. [decision.md](./decision.md) — what Decide produces
5. [polling-loop.md](./polling-loop.md) — how it all runs
6. [metadata.md](./metadata.md) — per-field update rules
7. [tracker.md](./tracker.md) and [agent-runner.md](./agent-runner.md) — port contracts
