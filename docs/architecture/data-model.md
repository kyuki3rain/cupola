# Data Model

Authoritative for: R-DM.*.

This document defines the persisted entities and their schemas for the autonomous polling daemon.

## Issue

One row per tracker issue Cupola has discovered.

| Field | Type | Nullable | Description |
|-------|------|----------|-------------|
| `id` | `i64` | no | DB primary key |
| `tracker_issue_number` | `u64` | no | Issue number on the tracker |
| `state` | `State` | no | Current workflow state |
| `feature_name` | `String` | no | Spec name; default `issue-{N}` |
| `weight` | `TaskWeight` | no | Task weight derived from labels |
| `worktree_path` | `Option<String>` | yes | Local worktree path. `Some` means initialization succeeded. Cleared by cleanup / hard reset |
| `init_failure_count` | `u32` | no | Consecutive synchronous initialization failures while `worktree_path` is still NULL |
| `last_init_error` | `Option<String>` | yes | Most recent initialization error for status/logging |
| `run_generation` | `u32` | no | Explicit reset generation. New `ProcessRun`s inherit it; retry accounting only considers the current generation |
| `ci_fix_count` | `u32` | no | Number of CI/conflict fix cycles consumed in the current flow |
| `frozen_issue_title` | `String` | no | Discovery-time issue title snapshot used for agent input |
| `frozen_issue_body` | `String` | no | Discovery-time issue body snapshot used for agent input |
| `frozen_issue_labels_json` | `String` | no | Discovery-time label snapshot used for agent input |
| `created_at` | `DateTime<Utc>` | no | First time this issue was discovered |
| `updated_at` | `DateTime<Utc>` | no | Last time any field changed |

### Removed vs cupola-old

- `close_finished` — gone. `Closed`/`Paused` split removes the need for it.
- `consecutive_failures_epoch` — gone. Reset history is represented directly via `run_generation`.
- async Init state — gone. Initialization is represented by `worktree_path`, `init_failure_count`, and `last_init_error`.

### State and TaskWeight

`State` is one of:

- `Idle`
- `DesignRunning`
- `DesignReviewWaiting`
- `DesignFixing`
- `ImplementationRunning`
- `ImplementationReviewWaiting`
- `ImplementationFixing`
- `Completed`
- `Paused`
- `Closed`

`TaskWeight` is `Light | Medium | Heavy`.

### Branch convention

Two branches per active feature:

- `cupola/{feature_name}/main` — base for the implementation PR
- `cupola/{feature_name}/design` — design working branch, branched from the impl branch

## ProcessRun

One row per agent spawn attempt. Created by Execute, updated by Resolve.

| Field | Type | Nullable | Description |
|-------|------|----------|-------------|
| `id` | `i64` | no | DB primary key |
| `issue_id` | `i64` | no | FK to `issues.id` |
| `kind` | `ProcessRunKind` | no | `Design | DesignFix | Impl | ImplFix` |
| `index` | `u32` | no | Sequence number within `(issue_id, kind)` |
| `run_generation` | `u32` | no | Copy of `Issue.run_generation` at INSERT time |
| `state` | `ProcessRunState` | no | `Running | Succeeded | Failed` |
| `is_stale` | `bool` | no | Excluded from retry accounting when true |
| `pid` | `Option<u32>` | yes | OS PID while running |
| `session_id` | `Option<String>` | yes | Agent session ID |
| `pr_number` | `Option<u64>` | yes | PR number created from this run's output (`Design` / `Impl` only) |
| `causes` | `Vec<FixingCause>` | no | Reasons that triggered this run (`*Fix` only); empty for non-fix kinds |
| `parsed_output` | `Option<ParsedOutput>` | yes | Strongly-typed agent output |
| `acted_on_output` | `bool` | no | True once all post-processing for this run is complete |
| `delivered_thread_ids` | `Vec<String>` | no | For `*Fix` runs, the subset of reply `thread_id`s already posted/resolved successfully |
| `error_message` | `Option<String>` | yes | Failure detail |
| `started_at` | `DateTime<Utc>` | no | INSERT time |
| `finished_at` | `Option<DateTime<Utc>>` | yes | Set when Resolve flips state to terminal |

### Removed vs cupola-old

- `pending` state — gone. If all runners refuse, no row is inserted.
- `stale` state — extracted to `is_stale`.
- `Init` run kind — gone. Initialization is synchronous and local.

### `ParsedOutput`

```rust
enum ParsedOutput {
    PrDraft { pr_title: String, pr_body: String },
    ThreadReplies(Vec<ThreadReply>),
}

struct ThreadReply {
    thread_id: String,
    body: String,
    resolved: bool,
}
```

Stored as JSON.

### `acted_on_output`

For PR-producing runs:

1. Resolve stores `state=Succeeded`, `parsed_output=Some(PrDraft)`, `acted_on_output=false`.
2. Decide emits `Push + CreatePr`.
3. Execute performs them and, on success, writes `pr_number` and `acted_on_output=true`.

For fix runs:

- `acted_on_output=true` only after every reply in `ThreadReplies` has been delivered successfully.

### `delivered_thread_ids`

This provides per-thread idempotency for fix reply delivery:

1. Resolve stores `ThreadReplies(...)` and `delivered_thread_ids=[]`.
2. Execute attempts each pending thread.
3. Each success appends that `thread_id`.
4. Once every reply has been delivered, `acted_on_output=true`.

### `consecutive_failures` derivation

For `(issue_id, kind, run_generation = issue.run_generation)`, scan `ProcessRun` rows by `index DESC`:

- skip rows where `is_stale=true`
- count rows where `state=Failed`
- stop at the first `state=Succeeded` or `state=Running`

The count is `consecutive_failures`.

### `run_generation`

`cupola reset <issue>` increments `Issue.run_generation`.

Effects:

- new `ProcessRun`s inherit the incremented generation
- `consecutive_failures` ignores rows from older generations
- old PR references can still be observed for soft-reset smart routing
- `reset --hard` clears those PR references

## Trusted review snapshots

Trusted review text is persisted separately from live PR observation so the agent never consumes mutable tracker text after trust has been established.

| Field | Type | Description |
|-------|------|-------------|
| `issue_id` | `i64` | FK to `issues.id` |
| `pr_kind` | `Design \| Impl` | Which PR this comment belongs to |
| `thread_id` | `String` | Tracker review-thread identifier |
| `comment_id` | `String` | Tracker comment identifier |
| `author_login` | `String` | Trusted actor login |
| `author_association` | `String` | Trusted actor association at observation time |
| `body` | `String` | Frozen comment body used in later fix inputs |
| `comment_created_at` | `DateTime<Utc>` | Original tracker timestamp |
| `trusted_at` | `DateTime<Utc>` | When Cupola first accepted and persisted the snapshot |

Re-observation may append newly trusted comments, but it must not overwrite the text of an already snapshotted `comment_id`.

## Configuration (`cupola.toml`)

```toml
language = "ja"

polling_interval_secs = 60
max_retries = 3
max_ci_fix_cycles = 3
stall_timeout_secs = 1800

[tracker]
kind = "github"
owner = "your-org"
repo = "your-repo"
default_branch = "main"
trusted_associations = ["Owner", "Member", "Collaborator"]
trusted_reviewers = ["copilot-pull-request-reviewer"]
close_issue_on_completed = true
strip_close_keywords_from_design_pr = true

[agent.session_mode_per_phase]
design = "new"
design_fix = "continue"
impl = "new"
impl_fix = "continue"

[[agent.runners]]
id = "claude-code-primary"
kind = "claude-code"
priority = 100
max_concurrent = 2

[log]
level = "info"
```

### Defaults

| Field | Default |
|-------|---------|
| `polling_interval_secs` | `60` |
| `max_retries` | `3` |
| `max_ci_fix_cycles` | `3` |
| `stall_timeout_secs` | `1800` |
| `tracker.trusted_associations` | `["Owner", "Member", "Collaborator"]` |
| `tracker.trusted_reviewers` | `["copilot-pull-request-reviewer"]` |
| `tracker.close_issue_on_completed` | `true` |
| `tracker.strip_close_keywords_from_design_pr` | `true` |
| `[[agent.runners]]` | one entry: `kind="claude-code"`, `priority=100`, `max_concurrent=2` |
| `agent.session_mode_per_phase.design` | `"new"` |
| `agent.session_mode_per_phase.design_fix` | `"continue"` |
| `agent.session_mode_per_phase.impl` | `"new"` |
| `agent.session_mode_per_phase.impl_fix` | `"continue"` |
| `log.level` | `"info"` |

All agent spawns use `claude-sonnet-4-6` in the MVP. The runner port still accepts a `model` argument so later policy changes do not require a trait change.

## Filesystem layout

```text
.cupola/
  cupola.toml
  cupola.db
  cupola.db-wal
  cupola.db-shm
  cupola.pid
  .gitignore
  specs/
    {feature_name}/
      spec.json
      requirements.md
      design.md
      tasks.md
  steering/
  settings/
    .version
    rules/
    templates/
  logs/
    cupola.YYYY-MM-DD
    process-runs/
      run-{id}-stdout.log
      run-{id}-stderr.log
  worktrees/
    {feature_name}/
      .cupola/inputs/

.claude/commands/cupola/
  spec-design.md
  spec-impl.md
  fix.md
  steering.md
```
