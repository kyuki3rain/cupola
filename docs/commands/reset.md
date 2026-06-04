# `cupola reset`

Return a `Paused` or `Closed` issue to `Idle` so the workflow can run again. With `--hard`, first run the internal cleanup primitive, then reset state.

Authoritative for: R-CMD.7 (absorbed cleanup behaviour), R-CMD.8, R-RT.6, R-RT.7.

## Usage

```
cupola reset <issue>... [--hard]
```

| Argument / option | Description |
|-------------------|-------------|
| `<issue>...` | One or more tracker issue numbers |
| `--hard` | Run internal cleanup first: remove worktree, delete `cupola/{feature}/{main,design}` branches, close any open Design/Impl PRs, clear PR references, then reset state |

Without `--hard`, the command is a single transactional state reset (one DB write set). With `--hard`, Cupola first runs an internal `cleanup(issue, mode=hard_reset)` primitive and then performs the reset transaction.

## Why this command exists

The legacy implementation re-routed `Cancelled → Idle` automatically when the issue was reopened on the tracker (gated on `close_finished == true`). That mechanism was a frequent source of operational pain:

- `close_finished` could deadlock if Cupola lacked permission to close the issue.
- Reopening an issue for purely discussion purposes accidentally restarted the agent.
- The `consecutive_failures_epoch` field existed solely to support the auto-restart.

The new design removes that automation. **`Paused` and `Closed` are leave-only-by-explicit-command.**

This command also absorbs the legacy implementation's `cupola cleanup` (filesystem/tracker scrub) under the `--hard` flag — there is no separate cleanup command in the new design.

## Preconditions

- DB exists; else exit 1.
- Each issue argument exists in DB; else exit 1.
- Each issue's current state is `Paused` or `Closed`; else exit 1 with `cannot reset issue #N in state <state>`.
- If the issue state is `Closed`, the tracker issue must already be open again; else exit 1 with `issue #N is still closed on tracker; reopen it first`.
- Daemon stopped (PID file absent or stale); else exit 3 with `cupola is running (pid=...). Run \`cupola stop\` first.`

## Internal cleanup primitive

Cupola uses one internal cleanup primitive in two places:

- `cleanup(issue, mode=completed)` after `Completed`
- `cleanup(issue, mode=hard_reset)` inside `cupola reset --hard`

Both modes remove the local worktree and local branches and clear `Issue.worktree_path`. `hard_reset` additionally deletes the matching remote branches on `origin`, closes open PRs, and clears PR references so the next run starts from a clean slate.

## What `--hard` does (per issue)

Performed *before* the state reset:

1. **Worktree.** If `Issue.worktree_path` is non-NULL and the path exists: remove the directory. Best-effort; missing path is a warning, not an error.
2. **Branches.** Delete the local `cupola/{feature_name}/main` and `cupola/{feature_name}/design` branches *and* their `origin` remote counterparts (`git push origin --delete`). Errors per branch are logged and skipped. A missing local branch or a missing remote ref is benign — the step is idempotent on a partially cleaned-up state. Remote deletion is required because `cupola init` publishes `cupola/{feature_name}/main` to `origin` from the first cycle (and the Design post-processing chain publishes `cupola/{feature_name}/design`), so a hard reset that touched only local branches would leave stale refs on the GitHub remote.
3. **Open PRs.** For both Design and Impl PRs whose `pr_number` is recorded in DB: if the PR is currently open, close it (idempotent). Already-closed/merged PRs are skipped.
4. **DB clear.** Set `ProcessRun.pr_number = NULL` for all Design and Impl runs of this issue. Clear `Issue.worktree_path`.

`--hard` requires a clean tracker reset. The ordering is strict:

1. all required `close_pr` calls must succeed first
2. only then may Cupola clear DB PR references and perform the final state-reset transaction

If any required `close_pr` fails, the command fails for that issue and does not clear DB PR references or reset state. Missing local paths/branches remain warnings. The command is intended to be safe to re-run after partial cleanup of non-authoritative local artifacts.

## State reset (always done, even without `--hard`)

Atomic DB transaction per issue:

1. Set `Issue.state = Idle`.
2. Increment `Issue.run_generation` by 1.
3. Set `Issue.ci_fix_count = 0`.
4. Set `Issue.init_failure_count = 0`.
5. Set `Issue.last_init_error = NULL`.

`run_generation` is the retry-history fence. New ProcessRuns inherit the new generation, and `consecutive_failures` only counts rows from the current generation. This resets retry accounting without deleting old rows, while still allowing soft reset to reuse existing PR/worktree artifacts.

## Output

State reset only:

```
$ cupola reset 42
reset issue #42: Paused → Idle
```

Hard reset:

```
$ cupola reset 42 --hard
issue #42:
  worktree: removed
  branches: removed
  prs:      closed (1)
  db:       cleared
  state:    Paused → Idle
```

The `worktree:` line reports the actual filesystem outcome — one of
`removed`, `not present`, `skipped (unsafe path)` (the recorded path
escaped `.cupola/worktrees/` and was refused for safety), or
`failed (see logs)` (the recursive delete itself raised a non-`NotFound`
IO error). The DB-clear and state-reset steps still commit in the last
two cases; the operator should consult the warn-level log and clean up
the leftover directory manually.

The `branches:` line summarizes the two
`cupola/{feature_name}/{main,design}` deletes. When both branches land
the same outcome the line collapses to one phrase — `removed`,
`not present` (the branch was already gone, which is benign), or
`failed (see logs)` (the `git branch -D` call surfaced an error other
than the branch-missing one). A mixed outcome renders the per-branch
breakdown as `main: <state>; design: <state>` so a leftover branch is
visible without parsing the warn-level log.

Multiple issues:

```
$ cupola reset 38 41 --hard
issue #38: ...
issue #41: ...
```

## When to use `--hard`

- After environment problems caused retry exhaustion (corrupted worktree, bad model, broken steering). `--hard` gives a clean slate.
- When PRs were created but you want them gone before reopening.

When **not** to use `--hard`:

- If the agent's previous output was useful and you just want to re-trigger the cycle (e.g. you suspect a transient failure). Plain `cupola reset` keeps worktree and PRs; smart routing on the next cycle picks them up.

## Errors

| Condition | Output | Exit |
|-----------|--------|------|
| Issue not in DB | `unknown issue #42` | 1 |
| Wrong state | `cannot reset issue #42 in state DesignRunning` | 1 |
| Closed issue not reopened | `issue #42 is still closed on tracker; reopen it first` | 1 |
| Daemon running | `cupola is running (pid=...). Run \`cupola stop\` first.` | 3 |

## Idempotency

A second `cupola reset` on the same issue immediately fails because the state is now `Idle`, not `Paused`/`Closed`. The `--hard` half is itself idempotent (re-deletes a missing worktree, re-attempts already-closed PRs).

## What about reopened issues?

If a user closes an issue on the tracker and Cupola transitions to `Closed`, then later reopens the issue: Cupola does **not** automatically restart. Reopen is only a precondition. Run `cupola reset <issue>` after reopening to resume.

## See also

- [status.md](./status.md) — view current `Paused` / `Closed` issues with `--all`.
- [../architecture/state-machine.md](../architecture/state-machine.md) — `Paused` / `Closed` semantics.
