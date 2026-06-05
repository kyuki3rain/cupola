# Agent Runner

Authoritative for: R-AR.*.

The Agent Runner is the abstraction over the underlying coding agent. Cupola v1 ships only a Claude Code adapter, but the trait and multi-runner pool stay architectural requirements so future adapters do not force a redesign.

## Trait

The trait is built around **slot acquisition**: a single method answers "can you take a job right now?" and folds together concurrency cap, rate-limit cooldown, and backend health.

```rust
trait AgentRunner: Send + Sync {
    fn id(&self) -> &str;

    fn try_acquire_slot(&self) -> Result<Slot, RunnerUnavailable>;

    async fn spawn(&self, slot: Slot, req: AgentRequest) -> Result<Box<dyn AgentHandle>, SpawnError>;

    async fn probe(&self) -> Result<ProbeReport>;

    // Pool reap calls this on post-spawn rate-limit detection (path 3
    // below). Default no-op so non-Claude fakes opt out.
    fn record_rate_limit(&self, _kind: RateLimitKind, _until: Option<DateTime<Utc>>) {}
}

struct Slot { /* opaque, runner-owned lease */ }

enum RunnerUnavailable {
    AtConcurrencyLimit,
    RateLimited { until: Option<DateTime<Utc>>, kind: RateLimitKind },
    Unhealthy { reason: String },
}

enum SpawnError {
    RateLimitedAtSpawn { until: Option<DateTime<Utc>>, kind: RateLimitKind },
    Other(anyhow::Error),
}

enum RateLimitKind {
    FiveHourWindow,
    WeeklyQuota,
    TokenQuota,
    Other(String),
}
```

Cooldown state is runner-local state. The pool does not own it.

`Slot` is a capacity lease. A successful `try_acquire_slot()` reserves one runner slot until one of three things happens:

- spawn fails synchronously and the unconsumed `Slot` is dropped
- the spawned process is reaped in Resolve
- the spawned process is force-killed during stall recovery or shutdown and then reaped

`spawn(slot, ...)` consumes the lease. Dropping an unconsumed `Slot` returns capacity immediately; once consumed, capacity returns only after reap / forced termination. This lease-based ownership is what prevents over-admission under concurrent Execute work.

There is no explicit `release_slot()` API. Lease lifetime is fully encoded by the `Slot` value and the spawned handle lifecycle.

## Request shape

```rust
struct AgentRequest {
    skill: SkillName,                     // "design" | "impl" | "design-fix" | "impl-fix" | "steering"
    worktree: PathBuf,
    inputs: InputBundle,
    model: Option<String>,
    session: SessionMode,
    language: String,
}

enum SessionMode {
    New,
    Continue(SessionId),
}

type SessionId = String;
```

MVP automatic spawns always use `SessionMode::New`.

`Continue(SessionId)` remains part of the contract so future business logic can request resume without a trait change.

## Session ownership

Session selection is **application-owned**, not runner-owned.

- `ProcessRun.session_id` is persisted in the DB.
- Future business logic may choose a prior session ID from persisted rows.
- That chosen ID is then passed to the runner as `Continue(session_id)`.

The runner does not search prior sessions by issue/spec on its own.

## Handle shape

```rust
trait AgentHandle: Send {
    fn pid(&self) -> u32;
    fn started_at(&self) -> DateTime<Utc>;
    async fn request_kill(&mut self, signal: KillSignal) -> Result<()>;
    async fn wait(self: Box<Self>) -> Result<AgentExit>;
}

enum KillSignal {
    Terminate,
    Kill,
}

struct AgentExit {
    exit_status: ExitStatus,
    final_session_id: Option<SessionId>,
    rate_limit: Option<RateLimitHit>,
}

struct RateLimitHit {
    kind: RateLimitKind,
    until: Option<DateTime<Utc>>,
}
```

The handle is intentionally opaque. The adapter owns the child process, drains stdout/stderr internally, writes per-run logs, keeps a small tail buffer for rate-limit detection, and accumulates structured output for `wait()`. Raw `AsyncRead` pipes are not exposed through the trait.

For Claude Code in v1, the authoritative session ID is observed only from runtime output / exit handling, so `final_session_id` is the only session channel the application relies on.

## InputBundle

```rust
struct InputBundle {
    files: BTreeMap<PathBuf, Bytes>,    // relative to {worktree}/.cupola/inputs/
}
```

Before spawn, Cupola materializes the bundle to `{worktree}/.cupola/inputs/` and clears stale files from previous runs.

### Per-skill input contracts

| Skill | Required files | Notes |
|-------|----------------|-------|
| `design` | `issue.md` | Frozen issue title/body/labels (see `issue.md` format below) |
| `impl` | none required | Design output already lives in committed `.cupola/specs/`; this is normal worktree input, not copied into `inputs/` |
| `design-fix` | `review_threads.json` and/or `ci_errors.txt` | At least one must exist. `review_threads.json` is materialized from persisted trusted review snapshots, not live tracker text. `ci_errors.txt` is materialized live from the tracker (via `Tracker::fetch_ci_failure_details` — see [`tracker.md`](./tracker.md) for the trait surface and `CiErrorEntry` field shape) only when the matching `SpawnAction` carries `FixingCause::CiFailure`. The byte format is owned by `application::ci_errors_input::materialize_ci_errors_txt` (a pure function over `&[CiErrorEntry]`), and the per-skill input table above is the authoritative spec for which skills receive it. |
| `impl-fix` | `review_threads.json` and/or `ci_errors.txt` | At least one must exist. `review_threads.json` is materialized from persisted trusted review snapshots, not live tracker text. `ci_errors.txt` is materialized live from the tracker (via `Tracker::fetch_ci_failure_details` — see [`tracker.md`](./tracker.md) for the trait surface and `CiErrorEntry` field shape) only when the matching `SpawnAction` carries `FixingCause::CiFailure`. The byte format is owned by `application::ci_errors_input::materialize_ci_errors_txt` (a pure function over `&[CiErrorEntry]`), and the per-skill input table above is the authoritative spec for which skills receive it. |
| `steering` | none | Not part of MVP autospawn |

#### `design` skill — `issue.md` format

```
# {frozen_issue_title}

Labels:
- bug
- design-needed
- weight:medium

{frozen_issue_body}
```

- Title comes from `Issue.frozen_issue_title` (frozen at discovery).
- The `Labels:` section emits one label per line as `- {label}`. GitHub allows commas inside label names (up to 50 chars, arbitrary characters), so a `", "` join would make `foo,bar` (single label) indistinguishable from `foo` + `bar` (two labels). One-per-line removes the ambiguity entirely.
- When `Issue.frozen_issue_labels` is empty, the entire `Labels:` block (header line + bullets + trailing blank line) is omitted; `issue.md` collapses to `# {title}\n\n{body}\n`.
- Body comes verbatim from `Issue.frozen_issue_body`. An empty body is allowed — the skill expects the file to exist but tolerates an empty body section.

## Skill installation

`cupola init` installs Claude Code skill files at:

| Skill | File |
|-------|------|
| `design` | `.claude/commands/cupola/spec-design.md` |
| `impl` | `.claude/commands/cupola/spec-impl.md` |
| `design-fix` | `.claude/commands/cupola/fix.md` |
| `impl-fix` | `.claude/commands/cupola/fix.md` |
| `steering` | `.claude/commands/cupola/steering.md` |

`fix.md` is shared by both fix phases; Cupola provides different input bundles and branch context depending on phase.

## Rate-limit handling

Cupola does **not** treat a rate-limit exit as a workflow failure. Rate-limit state belongs to the runner adapter itself.

### Detection responsibility

Detection is per-adapter. In v1 the Claude Code adapter interprets backend-specific exit/stderr/stdout signals and updates its own internal cooldown state.

The Claude Code matcher (`src/adapter/outbound/claude_code_rate_limit.rs`) classifies four 429-envelope shapes — `FiveHourWindow`, `WeeklyQuota`, `Other("server_burst_limit")`, and `Other("unclassified_429")` — by case-insensitive string matching on the `result` text inside the `type=result` JSON event. The module is the **S1 spike output** that locked the matcher contract for #121; three of the four envelopes are synthesised from documented strings, and only the 401 invalid-key fixture is a real capture. Informal reset phrasings ("resets 12pm", etc.) are intentionally not parsed — they fall through to the R-AR.14 1-hour fallback cooldown below.

When an adapter cannot extract a precise reset hint, it uses a conservative 1-hour fallback cooldown and logs the imprecision.

Adapters should detect these signals without unbounded buffering. The Claude Code adapter keeps a 64 KiB rolling stdout tail (`TAIL_BUFFER_CAP` in `claude_code.rs`) and runs the matcher against the tail snapshot inside `wait()`; full output streaming remains line-oriented / incremental.

### Three paths, one outcome

1. **Pre-spawn cached cooldown**
   - `try_acquire_slot()` returns `RunnerUnavailable::RateLimited`
   - pool tries another runner or defers

2. **Spawn-time refusal**
   - `spawn(...)` returns `SpawnError::RateLimitedAtSpawn`
   - runner has already recorded cooldown internally
   - pool defers

3. **Post-spawn detection**
   - `wait()` returns `AgentExit.rate_limit = Some(...)`
   - runner cooldown is recorded by the pool reap before Resolve writes the DB row (Resolve calls `AgentRunner::record_rate_limit` via the `SpawnEntry`'s runner reference)
   - Resolve marks the run `Failed + is_stale=true`

In all three cases:

- retry counters do not move
- issue state does not become `Paused`
- future `try_acquire_slot()` calls see the runner-local cooldown

## Pool admission order

Runners are sorted by `priority` (descending, higher number = higher priority) by the pool itself. Within the same priority, runners retain their `cupola.toml` declaration order (stable sort). `admit_spawn` walks this sorted slice and picks the first runner whose `try_acquire_slot()` succeeds.

The runner trait stays priority-agnostic — there is no `priority()` method. The application layer pairs each runner with its declared `priority` (from `[[agent.runners]]`) when constructing the pool, so adding a new runner kind never has to teach the trait about ordering.

## Stall detection ownership

Stall detection is pool-owned, not runner-owned.

- the pool records `AgentHandle.started_at()`
- the pool compares elapsed runtime against `stall_timeout_secs`
- on timeout, the pool requests termination / kill through the handle and later reaps the result in Resolve

The runner trait therefore does not expose a separate stall API.

## Structured output

Each skill produces output that the runner parses into a typed `ParsedOutput`:

```rust
enum ParsedOutput {
    PrDraft { pr_title: String, pr_body: String },
    ThreadReplies(Vec<ThreadReply>),
    Empty,
}
```

For the PR-draft skills (`design` / `impl`), the Claude Code adapter passes `--json-schema '{"type":"object","properties":{"pr_title":{"type":"string"},"pr_body":{"type":"string"}},"required":["pr_title","pr_body"]}'` at spawn so the agent's `result` field is a structured `{ "pr_title", "pr_body" }` object rather than free-form markdown. `parse_pr_draft` reads `pr_title` verbatim from that object. If the `result` is not a `{pr_title, pr_body}` object (older agents, schema not honoured), it falls back to a heuristic that takes the first non-empty, non-horizontal-rule line of the markdown — stripping any leading `#` heading markers — as the title. The fix skills (`design-fix` / `impl-fix`) keep their own fenced-`{"threads": []}` contract and request no schema. (Issue #264 — without the schema the fallback heuristic surfaced the agent's first section heading as the PR title.)

If the adapter cannot produce a valid typed `ParsedOutput`, Resolve marks the run `Failed` with a parse-related `error_message`. Parse failure is a normal retry-consuming failure; it is not converted into synthetic success output.

## Model parameter

The runner does not choose models. The application layer passes `claude-sonnet-4-6` for every autospawn in the MVP. The port still accepts `model` so future policy changes do not require a trait change.

## Doctor probe

`cupola doctor` and `cupola start` probe every configured runner.

- if at least one runner probe succeeds, startup may continue
- failed runners are reported individually
- if every configured runner probe fails, startup fails

For Claude Code, the minimal probe is `claude --version`.

## Implementation safety notes

The v1 Claude Code adapter should preserve several operational safeguards from the legacy implementation:

- clear inherited environment by default and re-add only the base allowlist (`HOME`, `PATH`, `USER`, `LANG`, `LC_ALL`, `TERM`) needed for execution. Claude Code authenticates via credentials stored under `~/.claude/` (accessible because `HOME` is in the base allowlist); `ANTHROPIC_API_KEY` style env-var injection is intentionally not supported in v1 to keep the spawn surface narrow.
- keep draining stdout/stderr even if log-file creation fails, so the child cannot block on a full pipe
- maintain a child-process registry so unexpected process teardown can still issue best-effort termination to live children — see `polling-loop.md` Graceful shutdown step 6.

### Tool permissions (R-AR.7)

On every spawn the Claude Code adapter passes `--allowedTools` and `--disallowedTools` to `claude` (issue #293), so the agent never silently inherits the host `~/.claude/settings.json` policy. Each flag's value is the comma-separated merge of:

1. a hardcoded baseline (`DEFAULT_ALLOWED_TOOLS` / `DEFAULT_DISALLOWED_TOOLS` in `adapter/outbound/claude_code_runner.rs`), and
2. the operator's `[agent.permissions].allowed_tools` / `.disallowed_tools` from `cupola.toml`.

The merge keeps the defaults first, in order, and drops duplicates. The defaults are always non-empty, so both flags are unconditionally present. The allow baseline covers file read/write/edit plus the read-mostly local git plumbing the skills drive; the deny baseline forbids remote push, `gh` / tracker CLIs, network egress (`curl` / `wget` / `ssh`), the built-in `WebFetch` / `WebSearch` tools, and recursive force-deletes — both Bash and PowerShell spellings — so the **Forbidden operations** below hold as a mechanical floor rather than relying on skill-prompt discipline alone. A deny entry wins over an allow entry in Claude Code, so operators can only widen the allow-list and tighten the deny-list; they cannot drop a default deny entry.

`--permission-mode` is still not passed. Per-runner (rather than repo-wide) permission templates remain deferred to a later slice once a second runner adapter forces the abstraction.

## Forbidden operations

The agent process must not:

- call `gh`, `glab`, or tracker CLIs
- push to git remote
- talk to the tracker API directly

These are skill-policy constraints, not runner-trait mechanics, but they are part of the contract.
