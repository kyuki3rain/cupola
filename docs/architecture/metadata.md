# Metadata Update Rules

Authoritative for: per-field update timing and ownership.

Every persisted change is owned by exactly one phase or command.

## Owners

- **Resolve** — updates finished `ProcessRun` rows
- **Discover** — inserts new `Issue` rows with frozen issue snapshot
- **Collect** — produces trusted review snapshot candidates; writes nothing
- **Decide** — pure; writes nothing
- **Persist** — applies `Decision.next_state`, `Decision.metadata_updates`, and inserts new trusted review snapshots
- **Execute** — runs local actions, inserts `ProcessRun`s, updates `pid` / `session_id`, and flushes deferred post-processing writes

## Issue fields

### `state`

| Operation | Owner | When |
|-----------|-------|------|
| INSERT as `Idle` | Discover | new ready issue first observed |
| UPDATE | Persist | `Decision.next_state` differs from current |
| UPDATE -> `Idle` | reset use-case | `cupola reset <issue>` |

### `feature_name`

| Operation | Owner | When |
|-----------|-------|------|
| INSERT as `issue-{N}` | Discover | new issue first observed |
| UPDATE | future rename/reset use-cases | reserved; not used in MVP |

### `weight`

| Operation | Owner | When |
|-----------|-------|------|
| INSERT | Discover | initial weight from discovery labels |
| UPDATE | future weight-refresh policy | reserved; not used in MVP |

### `worktree_path`

| Operation | Owner | When |
|-----------|-------|------|
| SET | Execute (`InitializeWorkspace`) | synchronous local initialization succeeded |
| CLEAR | Execute (deferred) | `CleanupWorktree` succeeded |
| CLEAR | reset use-case (`--hard`) | hard reset cleanup |

### `init_failure_count`

| Operation | Owner | When |
|-----------|-------|------|
| INSERT as `0` | Discover | new issue first observed |
| RESET to `0` | Execute (`InitializeWorkspace`) | initialization succeeded |
| `+1` | Execute (`InitializeWorkspace`) | initialization failed |
| RESET to `0` | reset use-case | soft or hard reset |

### `last_init_error`

| Operation | Owner | When |
|-----------|-------|------|
| INSERT as `NULL` | Discover | new issue first observed |
| SET | Execute (`InitializeWorkspace`) | initialization failed |
| CLEAR | Execute (`InitializeWorkspace`) | initialization succeeded |
| CLEAR | reset use-case | soft or hard reset |

### `ci_fix_count`

Reset to `0` on:

- review-comment-driven `*Fixing`
- `*ReviewWaiting + pr.closed -> *Running`
- `*Fixing + pr.closed -> *Running`
- `design_pr.merged -> ImplementationRunning`
- `impl_pr.merged -> Completed`
- `cupola reset`

Increment by `1` on:

- `ImplementationReviewWaiting -> ImplementationFixing` caused by CI failure or conflict

Owner: Persist.

### `run_generation`

| Operation | Owner | When |
|-----------|-------|------|
| INSERT as `0` | Discover | new issue first observed |
| `+1` | reset use-case | soft or hard reset |

### frozen issue payload

| Field | Owner | When |
|-------|-------|------|
| `frozen_issue_title` | Discover | first insert only |
| `frozen_issue_body` | Discover | first insert only |
| `frozen_issue_labels_json` | Discover | first insert only |

These are write-once for the lifetime of the `Issue` row.

## ProcessRun fields

### Whole-row INSERT

| Owner | When |
|-------|------|
| Execute | a `SpawnAction::Process` is admitted to the runner pool |

There is no `Init` `ProcessRun`.

### `state`

| Operation | Owner | When |
|-----------|-------|------|
| INSERT as `Running` | Execute | on admission |
| UPDATE -> `Succeeded` | Resolve | process exited 0 and output parsed |
| UPDATE -> `Failed` | Resolve | non-zero exit or parse failure |
| UPDATE -> `Failed` | Execute | synchronous spawn/setup failure |

### `is_stale`

| Operation | Owner | When |
|-----------|-------|------|
| SET true | Resolve | `registered_state != current_state` at reap |
| SET true | Resolve | known post-spawn rate-limit exit |
| SET true | startup recovery | orphaned `Running` rows on startup |

### `pid`

| Operation | Owner | When |
|-----------|-------|------|
| SET | Execute | after successful spawn |
| CLEAR | Resolve | process exited |
| CLEAR | startup recovery | orphaned `Running` row reconciled on daemon start |

### `session_id`

| Operation | Owner | When |
|-----------|-------|------|
| SET | Execute | if backend surfaces an immediate session ID at spawn time |
| SET / overwrite | Resolve | if backend surfaces authoritative final session ID on exit |

### `pr_number`

| Operation | Owner | When |
|-----------|-------|------|
| SET | Execute (deferred) | `CreatePr` succeeded |
| CLEAR | reset use-case (`--hard`) | hard reset cleanup |

### `parsed_output`

| Operation | Owner | When |
|-----------|-------|------|
| SET | Resolve | successful exit + parse success |
| SET `None` | Resolve | failed exit, parse failure, or stale guard |

### `acted_on_output`

| Operation | Owner | When |
|-----------|-------|------|
| INSERT as `false` | Execute | default at INSERT |
| SET `true` | Execute (deferred) | `CreatePr` succeeded — written atomically with `pr_number` via `mark_pr_created` |

Only PR-producing runs (`Design` / `Impl`) flip this field. Fix runs
(`DesignFix` / `ImplFix`) never write `acted_on_output`: Decide computes
pending work as `pending = thread_ids \ delivered_thread_ids` (see
`build_push_and_reply_chain` and `has_pending_thread_replies` in
`src/domain/decide.rs`), so the "all post-processing complete" gate
for fix runs is supplied by `delivered_thread_ids` completeness rather
than an explicit boolean flip.

### `delivered_thread_ids`

| Operation | Owner | When |
|-----------|-------|------|
| INSERT as `[]` | Execute | default at INSERT |
| APPEND one id | Execute (immediate) | one `ReplyAndResolveThread` succeeded; persisted before the next thread is attempted |

### `finished_at`

| Operation | Owner | When |
|-----------|-------|------|
| SET | Resolve | process exit detected (row flips to terminal `Succeeded` or `Failed`) |
| SET | Execute | synchronous spawn/setup failure |
| SET | startup recovery | orphaned `Running` row reconciled on daemon start |

### `error_message`

| Operation | Owner | When |
|-----------|-------|------|
| SET | Resolve | row flips to terminal `Failed` (non-zero exit, parse failure, or stale guard) |
| SET | Execute | synchronous spawn/setup failure |
| SET | startup recovery | orphaned `Running` row reconciled on daemon start |

## Trusted review snapshots

| Operation | Owner | When |
|-----------|-------|------|
| INSERT new snapshot row | Persist | Collect observed a newly trusted, not-yet-snapshotted comment |
| UPDATE existing row | never | snapshot text is immutable once written |

Persist is the final deduplication boundary. The snapshot table must enforce a unique key on at least `(issue_id, pr_kind, comment_id)`, and Persist inserts with `INSERT OR IGNORE` / equivalent idempotent semantics. Collect may avoid re-emitting obviously known comments, but correctness does not depend on that optimization.

If Persist cannot write required trusted review snapshots for an issue, Execute is skipped for that issue this cycle.

## Out-of-cycle writes

### `cupola init`

- creates DB file
- applies schema migration
- creates no issue/process rows

### `cupola reset <issue>`

For one `Paused` or `Closed` issue:

- `Issue.state = Idle`
- `Issue.run_generation += 1`
- `Issue.ci_fix_count = 0`
- `Issue.init_failure_count = 0`
- `Issue.last_init_error = NULL`

With `--hard`, internal cleanup runs first:

- remove worktree
- delete local branches
- close open PRs
- clear `Issue.worktree_path`
- clear `ProcessRun.pr_number` for Design/Impl runs

## Per-cycle persistence points

1. **Persist phase**
   - `Issue.state`
   - `Issue.ci_fix_count`
   - trusted review snapshots
2. **Execute admission INSERT**
   - `ProcessRun` row with admission defaults: `state='Running'`,
     `is_stale=0`, `acted_on_output=0`, `delivered_thread_ids='[]'`
3. **Eager Execute-owned writes after action success**
   - `Issue.worktree_path` after successful `InitializeWorkspace`
   - `Issue.init_failure_count`
   - `Issue.last_init_error`
   - `ProcessRun.delivered_thread_ids` appended after each successful
     review-thread reply, before the next thread is attempted
   - `ProcessRun.pr_number` and `ProcessRun.acted_on_output` — flipped
     together via `mark_pr_created` immediately after a `CreatePr`
     succeeds. Only PR-producing runs touch this pair; fix runs never
     write `acted_on_output`.
   - `Issue.worktree_path = NULL` immediately after a successful
     `CleanupWorktree`

Every Execute-owned write lands inside the same per-issue Execute pass
that produced the triggering action; there is no end-of-cycle batch
flush.

## Failure semantics

- If Persist fails for one issue, skip Execute for that issue this cycle.
- If an eager Execute-owned write fails after its action succeeded, log it. The next cycle re-emits the same work because DB state still shows it incomplete, and each action is idempotent on retry (tracker-side PR creation by head branch, `delivered_thread_ids` set semantics, `worktree_path` clear keyed by issue id).
