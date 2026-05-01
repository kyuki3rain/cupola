# `cupola status`

Display daemon process state and per-issue workflow status.

Authoritative for: R-CMD.4.

## Usage

```
cupola status [--all]
```

| Option | Description | Default |
|--------|-------------|---------|
| `--all` | Include terminal states (`Completed`, `Closed`, `Paused`) in the listing | `false` |

## Output

### Process line (always)

| Daemon state | Output |
|--------------|--------|
| Running, foreground mode | `Process: running (foreground, pid=12345)` |
| Running, daemon mode | `Process: running (daemon, pid=12345)` |
| Not running, no PID file | `Process: not running` |
| Not running, stale PID cleaned | `Process: not running (stale PID file cleaned)` |
| Not running, stale PID exists, cleanup failed | `Process: not running (stale PID file exists, but cleanup failed)` |

The `(foreground|daemon)` distinction is read from the second line of `.cupola/cupola.pid`.

### Active-issue table

If active issues exist (and `--all` not specified, terminal states excluded):

```text
Runner slots (aggregate): 1/2

  #42  DesignRunning             design_pr:-           retry:0  .cupola/worktrees/issue-42  pid:23456 (alive)
  #43  ImplementationReviewWaiting  design_pr:#85 impl_pr:#86  retry:0  .cupola/worktrees/issue-43  pid:- (n/a)
```

The first lines show runner state, summed across configured runners:

```
Runners:
  claude-code-primary  available                                              0/2 slots
```

When only one runner is configured, the `Runners:` block collapses to a single line.

If no active issues:

```
No active issues.
```

### Per-issue line fields

| Field | Source |
|-------|--------|
| `#42` | `Issue.tracker_issue_number` |
| `DesignRunning` | `Issue.state` |
| `design_pr:#85` or `design_pr:-` | latest recorded Design PR reference |
| `impl_pr:#86` or omitted | latest recorded Impl PR reference, when present |
| `retry:0` | `consecutive_failures` for the kind active in the current state |
| `init_retry:1/3` | `Issue.init_failure_count / max_retries`, only while initialization has not yet succeeded |
| `.cupola/worktrees/...` | `Issue.worktree_path` |
| `pid:23456 (alive)` | latest running ProcessRun's `pid`, plus liveness probe |
| `error_message: …` | latest failed ProcessRun's `error_message`, if relevant |
| `init_error: …` | `Issue.last_init_error`, only while initialization has not yet succeeded |

For `Paused` and `Closed` rows (only with `--all`), an extra hint suffix indicates the recovery path:

```
  #38  Paused  retry:3  .cupola/worktrees/issue-38  err:"timeout in design"  hint: cupola reset 38
  #39  Closed  -                                                            hint: reopen on tracker, then cupola reset 39
```

If initialization is currently failing while an issue remains `Idle`, status may show:

```text
  #42  Idle  retry:-  init_retry:1/3  init_error:"worktree add failed"
```

`error_message` and `init_error` come from different places:

- `error_message` = failed agent run (`ProcessRun.error_message`)
- `init_error` = synchronous initialization failure before any spawn (`Issue.last_init_error`)

## Filtering

Without `--all`, the table includes only active states: `Idle`, `DesignRunning`, `DesignReviewWaiting`, `DesignFixing`, `ImplementationRunning`, `ImplementationReviewWaiting`, `ImplementationFixing`.

With `--all`, it includes everything.

## Errors

| Condition | Behaviour |
|-----------|-----------|
| `.cupola/cupola.toml` missing | Exit 1 with config-not-found error |
| `.cupola/cupola.db` missing | Exit 1 suggesting `cupola init` |

## Implementation notes

- Process liveness uses `kill(pid, 0)` semantics on Unix.
- The "alive" judgement for `pid` columns reflects current live processes, not DB state. A `running`-state ProcessRun whose PID is dead is shown as `pid:23456 (dead)`; the daemon's startup-recovery would clean this up on next start.
- `--all` does not change query semantics dramatically — it just removes the terminal-state filter.

## See also

- [start.md](./start.md), [stop.md](./stop.md)
- [reset.md](./reset.md)
- [../architecture/state-machine.md](../architecture/state-machine.md)
