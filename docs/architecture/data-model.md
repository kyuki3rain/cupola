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
| `feature_name` | `String` | no | Spec name; default `issue-{N}`. If a generated name collides with existing local artifacts, append a numeric suffix |
| `weight` | `TaskWeight` | no | Discovery-time weight label snapshot, reserved for future workflow-control use |
| `worktree_path` | `Option<String>` | yes | Local worktree path. `Some` means initialization succeeded. Cleared by cleanup / hard reset |
| `init_failure_count` | `u32` | no | Consecutive synchronous initialization failures while `worktree_path` is still NULL |
| `last_init_error` | `Option<String>` | yes | Most recent initialization error for status/logging |
| `run_generation` | `u32` | no | Explicit reset generation. New `ProcessRun`s inherit it; retry accounting only considers the current generation |
| `ci_fix_count` | `u32` | no | Number of CI/conflict fix cycles consumed in the current flow |
| `frozen_issue_title` | `String` | no | Discovery-time issue title snapshot used for agent input |
| `frozen_issue_body` | `String` | no | Discovery-time issue body snapshot used for agent input |
| `frozen_issue_labels_json` | `String` | no | Discovery-time label snapshot (JSON-encoded `Vec<String>`); rendered as the `Labels:` section in `issue.md` for the `design` skill |
| `created_at` | `DateTime<Utc>` | no | First time this issue was discovered |
| `updated_at` | `DateTime<Utc>` | no | Last time any field changed |

`frozen_issue_labels_json` and `weight` intentionally serve different purposes:

- `frozen_issue_labels_json` is immutable agent input
- `weight` is control-plane metadata. In the MVP it is initialized at discovery time and not refreshed later.

The MVP `Issue` domain projection (`src/domain/issue.rs`) intentionally omits `weight` because Decide does not consume it. The `weight` column on the `issues` row is a frozen discovery-time snapshot; the `IssueSnapshot::Open.weight` field in `docs/architecture/world-snapshot.md` is a separate **live observation from the tracker** surfaced by adapters during Collect and does not flow back into this row.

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
| `session_id` | `Option<String>` | yes | Agent session ID; persisted now, used for future resume policy |
| `pr_number` | `Option<u64>` | yes | PR number created from this run's output (`Design` / `Impl` only) |
| `causes` | `Vec<FixingCause>` | no | Reasons that triggered this run (`*Fix` only); empty for non-fix kinds |
| `parsed_output` | `Option<ParsedOutput>` | yes | Strongly-typed agent output |
| `acted_on_output` | `bool` | no | For PR-producing runs (`Design` / `Impl`), set true atomically with `pr_number` after `CreatePr` succeeds; never written for fix runs (`DesignFix` / `ImplFix`) — see "acted_on_output and delivered_thread_ids" below |
| `delivered_thread_ids` | `Vec<String>` | no | For `*Fix` runs, the subset of reply `thread_id`s already posted/resolved successfully |
| `error_message` | `Option<String>` | yes | Failure detail |
| `started_at` | `DateTime<Utc>` | no | INSERT time |
| `finished_at` | `Option<DateTime<Utc>>` | yes | Set when Resolve flips state to terminal |

## ParsedOutput

```rust
enum TaskWeight {
    Light,
    Medium,
    Heavy,
}

enum ProcessRunKind {
    Design,
    DesignFix,
    Impl,
    ImplFix,
}

enum FixingCause {
    ReviewComments,
    CiFailure,
    Conflict,
}
```

```rust
enum ParsedOutput {
    PrDraft { pr_title: String, pr_body: String },
    ThreadReplies(Vec<ThreadReply>),
    Empty,
}

struct ThreadReply {
    thread_id: String,
    body: String,
    resolved: bool,
}
```

Stored as JSON.

`Empty` is used for helper-style skills that do not produce PR drafts or review replies. It remains in the shared schema so a later helper-skill rollout does not require an enum-shape migration.

## acted_on_output and delivered_thread_ids

For PR-producing runs:

1. Execute's admission INSERT (`insert_running`) seeds the row with `acted_on_output=0`.
2. Resolve flips `state=Succeeded` and writes `parsed_output=Some(PrDraft)`; `acted_on_output` stays at its admission default.
3. Decide emits `Push + CreatePr`.
4. Execute performs them and, on `CreatePr` success, writes `pr_number` and `acted_on_output=true` in one atomic UPDATE via `mark_pr_created`.

For fix runs:

1. Execute's admission INSERT seeds the row with `delivered_thread_ids='[]'` (and `acted_on_output=0`).
2. Resolve flips `state=Succeeded` and writes `parsed_output=ThreadReplies(...)`.
3. Execute attempts each pending thread; each success appends that `thread_id` to `delivered_thread_ids` immediately (before attempting the next thread).
4. Once every reply has been delivered, `pending = thread_ids \ delivered_thread_ids` is empty and Decide advances the issue to `*ReviewWaiting`. `acted_on_output` is **not** written for fix runs; the empty-pending set is the equivalent gate.

## consecutive_failures derivation

For `(issue_id, kind, run_generation = issue.run_generation)`, scan `ProcessRun` rows by `index DESC`:

- skip rows where `is_stale=true`
- count rows where `state=Failed`
- stop at the first `state=Succeeded` or `state=Running`

The count is `consecutive_failures`.

## run_generation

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

The snapshot table should enforce uniqueness on at least `(issue_id, pr_kind, comment_id)` so idempotent `INSERT OR IGNORE` writes are possible.

## SQLite runtime policy

Cupola v1 assumes a fresh SQLite DB created by `cupola init`; the legacy implementation's DBs are not upgraded in place.

Schema bootstrap (`sqlite::bootstrap`) is applied idempotently by every write-capable command — `cupola init`, `cupola start`, and `cupola reset` (both soft and `--hard`) — not only by `start`. R-DM.14's "every `start`" wording is the inherited legacy baseline; v1 widens it so any write-capable entrypoint can run against a freshly initialized or recovered DB without a separate migration step.

SQLite concurrency policy:

- WAL mode is mandatory; `sqlite::bootstrap` returns an error if the journal mode cannot be set to WAL.
- `busy_timeout = 5000ms` and `foreign_keys = ON` are applied per Connection.
- Each repository owns its own `rusqlite::Connection` wrapped in a `Mutex` (`SqliteIssueRepository`, `SqliteProcessRunRepository`, `SqliteTrustedReviewSnapshotRepository`); the three Connections are opened independently — `SqliteProcessRunRepository` in `start.rs::check_preconditions` (so a missing or unbootstrappable DB surfaces before the PID-file claim) and `SqliteIssueRepository` / `SqliteTrustedReviewSnapshotRepository` later in `start.rs::run_post_pid_claim`. WAL mode keeps cross-Connection reads and writes safe; `busy_timeout` provides retry semantics for the rare collision.
- Application-level write ordering is established by per-issue sequential Execute (one issue at a time inside a cycle, per R-PL.5), so Resolve / Persist / Execute do not race in practice.
- Async code must not hold a `rusqlite::Connection` lock across `.await`; the `Mutex<Connection>` pattern combined with sync repository methods enforces this at the type level.

#### Indexes

Three indexes on `process_runs` (defined in `src/adapter/outbound/sqlite/schema.sql:62-110`):

- `idx_process_runs_running` — partial index on `(id) WHERE state = 'Running'`. Supports Resolve / startup-recovery's `Running`-row scan.
- `idx_process_runs_consecutive_failures` — composite on `(issue_id, kind, run_generation, idx, state) WHERE is_stale = 0`. Supports the `consecutive_failures` retry-loop scan. The `is_stale = 0` partial predicate prunes the index to rows that the loop actually counts.
- `idx_process_runs_latest_per_kind` — composite on `(issue_id, run_generation, kind, idx)`. Supports `ProcessRunRepository::latest_per_kind_in_generation`. No partial predicate — stale rows are included so fix-state Decide rows can branch on the stale-guard flag.

See `schema.sql` comments for the full design rationale per index.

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

[[agent.runners]]
id = "primary"
kind = "claude-code"
priority = 100
max_concurrent = 2

[log]
level = "info"
```

`priority` is a 32-bit unsigned integer; **higher value = higher priority**. The spawn pool walks runners in descending priority order and admits to the first one whose `try_acquire_slot()` succeeds. Runners at the same priority are admitted in `cupola.toml` declaration order (stable sort).

All agent autospawns use `claude-sonnet-4-6` in the MVP. The runner port still accepts a `model` argument so later policy changes do not require a trait change.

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
  steering/              # optional; may be absent in MVP projects
  settings/
    .version
    rules/
    templates/
  logs/
    cupola.YYYY-MM-DD
    process-runs/
      pid-{pid}-stdout.log
      pid-{pid}-stderr.log
  worktrees/
    {feature_name}/
      .cupola/inputs/

.claude/commands/cupola/
  spec-design.md
  spec-impl.md
  fix.md
  steering.md
```

Two clarifications on the layout above:

- **Per-feature spec directory appears only after a design PR is merged.** `cupola init` only ensures the parent `.cupola/specs/` directory exists. Each `{feature_name}/` subtree (`spec.json`, `requirements.md`, `design.md`, `tasks.md`) is created by `scaffold_specs` (`src/application/workspace.rs`) inside the design worktree on the `cupola/{feature_name}/design` branch, and only appears at the repository root checkout of `main` after the design PR is merged.
- **Bundled templates vs per-feature scaffold files.** The files under `.cupola/settings/templates/specs/` (`init.json`, `research.md`, `requirements-init.md`, plus the other bundled defaults) are **templates installed once by `cupola init`** from `src/application/init/assets/`. They are distinct from the per-feature scaffold files listed above (`spec.json`, `requirements.md`, `design.md`, `tasks.md`) that `scaffold_specs` writes under `.cupola/specs/{feature_name}/`. The two sets do not overlap and are not regenerated from each other.
