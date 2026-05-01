# Agent Runner

Authoritative for: R-AR.*.

The Agent Runner is the abstraction over the underlying coding agent. Cupola v1 implements a Claude Code adapter only, but keeps the trait and multi-runner pool so future adapters do not require architectural change.

## Trait

The trait is built around **slot acquisition**: a single method asks "can you take a job right now?" and folds together every reason a runner might refuse — concurrency cap, rate-limit cooldown, unhealthy backend. The spawn pool iterates runners and admits to the first one that hands out a slot. If none does, the cycle defers.

```rust
trait AgentRunner: Send + Sync {
    /// A short identifier (e.g. "claude-code-primary"). Used in logs and config.
    fn id(&self) -> &str;

    /// Try to reserve capacity for one spawn. RAII: dropping the slot releases
    /// the reservation. Returns Err if the runner is at concurrency limit, in
    /// rate-limit cooldown, or unhealthy.
    fn try_acquire_slot(&self) -> Result<Slot, RunnerUnavailable>;

    /// Spawn an agent run using a previously-acquired slot. The slot is moved
    /// into the handle and is held until the spawn finishes. If spawn fails
    /// synchronously, the slot is released by drop.
    async fn spawn(&self, slot: Slot, req: AgentRequest) -> Result<AgentHandle, SpawnError>;

    /// Resolve the most recent session ID for an issue/kind. Used by --continue.
    async fn resolve_continue(&self, ctx: &ContinueContext) -> Result<SessionId>;

    /// Health probe for `cupola doctor`.
    async fn probe(&self) -> Result<ProbeReport>;
}

/// RAII reservation: dropping releases the slot. Concurrency-cap counter and
/// rate-limit state are owned by the runner; the slot is just a token.
struct Slot { /* opaque, runner-owned */ }

enum RunnerUnavailable {
    /// All runner-local concurrency slots busy. Try later or another runner.
    AtConcurrencyLimit,
    /// Backend is in rate-limit cooldown.
    RateLimited { until: Option<DateTime<Utc>>, kind: RateLimitKind },
    /// Backend is otherwise unavailable (binary missing, server down, …).
    Unhealthy { reason: String },
}

enum SpawnError {
    /// Spawn was attempted but the backend refused with a rate-limit signal
    /// only observable at spawn time (rare; usually try_acquire_slot catches
    /// this). The runner internally records the cooldown so subsequent
    /// try_acquire_slot returns RateLimited.
    RateLimitedAtSpawn { until: Option<DateTime<Utc>>, kind: RateLimitKind },
    /// Anything else.
    Other(anyhow::Error),
}

enum RateLimitKind {
    FiveHourWindow,    // Claude Code's rolling 5-hour window
    WeeklyQuota,       // Claude Code weekly cap
    TokenQuota,        // generic token / API quota
    Other(String),
}
```

### Why slot acquisition

Folding concurrency and rate-limit into one acquire call has practical benefits:

- The pool's admission logic is one loop: try each runner, take the first slot, defer if all refuse. Multi-runner failover is the same code path as the single-runner case.
- "Concurrency limit" and "rate-limit cooldown" become indistinguishable from the pool's perspective — both are reasons to skip this runner. The pool doesn't need to know the difference; it just moves to the next runner.
- Slot release on drop guarantees the count never leaks even on panic.
- Per-runner concurrency (e.g. Claude Code: 2 parallel; OpenCode server: 5 parallel) is naturally expressed without a global config field.

The global `max_concurrent_sessions` from cupola-old is gone — it is now per-runner (`[[agent.runners]] max_concurrent`) and the total cap is the sum across runners.

## Request shape

```rust
struct AgentRequest {
    skill: SkillName,                     // "design" | "impl" | "design-fix" | "impl-fix" | "steering"
    worktree: PathBuf,                    // working directory; agent's cwd
    inputs: InputBundle,                  // files to materialize at {worktree}/.cupola/inputs/
    model: Option<String>,                // resolved model name; None = backend default
    session: SessionMode,
    language: String,                     // pass-through to skill template
}

enum SessionMode {
    New,
    Continue(SessionId),
}

type SessionId = String;     // opaque per backend
```

## Handle shape

```rust
struct AgentHandle {
    pid: u32,                                                      // OS PID for stall detection
    started_at: DateTime<Utc>,
    session_id_hint: Option<SessionId>,                            // some backends know it at spawn time
    stdout: Box<dyn AsyncRead + Send + Unpin>,
    stderr: Box<dyn AsyncRead + Send + Unpin>,
    /// Wait for the run to complete. Drains streams. Idempotent.
    wait: BoxFuture<'static, Result<AgentExit>>,
}

struct AgentExit {
    exit_status: ExitStatus,
    final_session_id: Option<SessionId>,    // observed from stdout footer or backend API
    rate_limit: Option<RateLimitHit>,       // Some if exit was caused by a rate limit
}

struct RateLimitHit {
    kind: RateLimitKind,
    until: Option<DateTime<Utc>>,           // hint for cooldown end; None = unknown
}
```

A backend that knows its session ID upfront sets `session_id_hint`. A backend that only reveals it on exit returns it via `final_session_id`. Resolve writes whichever is available to `ProcessRun.session_id`.

## InputBundle

```rust
struct InputBundle {
    files: BTreeMap<PathBuf, Bytes>,    // relative to {worktree}/.cupola/inputs/
}
```

The pool's spawn-admission code materializes the bundle to disk before invoking `runner.spawn(...)`. It also clears `{worktree}/.cupola/inputs/` first so that stale files from a previous run do not confuse the skill.

### Per-skill input contracts

| Skill | Required files | Notes |
|-------|----------------|-------|
| `design` | `issue.md` | Issue body, labels, title |
| `impl` | (none required; design output is in committed `.cupola/specs/`) | |
| `design-fix` | `review_threads.json` if any; `ci_errors.txt` if any | At least one must exist |
| `impl-fix` | `review_threads.json` and/or `ci_errors.txt` | At least one must exist |
| `steering` | (none) | Initial-bootstrap skill; runs once at `cupola init` |

The skill template (markdown file installed by `cupola init`) is responsible for reading these files. The agent process never calls the tracker API — it only reads inputs and writes files within the worktree (R-AR.7).

## Skill installation

`cupola init` installs Claude Code skill files at `.claude/commands/cupola/{skill}.md`.

`--upgrade` overwrites these files with the latest bundled templates; user-owned files (`cupola.toml`, `.cupola/steering/`, `.cupola/specs/`) are skipped (R-AR.10).

The skill files are templates. They reference `inputs/{file}` paths and produce structured output. Users may edit them per project; `--upgrade` will overwrite (with backup expected manually).

## Session resume

Cupola v1 implements session resume for Claude Code via `claude --resume <session-id> --print <prompt>`. The trait keeps `SessionMode::Continue(id)` so future adapters must implement the same behavior when added.

### `resolve_continue`

When the daemon wants to continue a prior conversation, it looks up "the most recent ProcessRun for this issue and kind that has a session_id". This lookup is a DB query, but the trait carries it for backends that may augment it (e.g. with a backend-specific cache). The default implementation just queries `ProcessRun`.

Resolution falls back along this chain (when `--continue` is requested):

1. Latest ProcessRun of *the same kind* with a session_id.
2. Latest ProcessRun of the *paired kind* (e.g. for `DesignFix`, fall back to `Design`).
3. Error: "no continuable session for this issue/kind".

For the daemon's autospawn (`session_mode_per_phase.design_fix = "continue"`), the same chain applies, but if no continuable session exists, the daemon silently falls back to `New`.

## Rate-limit handling

Claude Code imposes rate limits with multiple cadences, notably the rolling 5-hour window and weekly quota. The abstraction keeps generic `RateLimitKind` variants so future adapters can map their own quota systems into the same contract.

Cupola does **not** treat a rate-limit exit as a "failure" of the workflow. Failing in the normal sense would consume `consecutive_failures` and eventually push the issue to `Paused`, which is not the user's intent.

### Detection responsibility

Detecting "this backend is currently rate-limited" is **per-adapter**. In v1 the Claude Code adapter documents the exit-code / stderr patterns it can interpret and updates its internal cooldown from them.

Detection accuracy is the limiting factor in this design. When an adapter cannot extract a precise reset hint, it falls back to a **conservative default cooldown** (1 hour) so that the runner does not hammer a known-saturated backend. The adapter must log this fallback so users know detection was imprecise.

> Concrete signals per backend should be enumerated in the adapter's source-level documentation, not here. This file owns the contract; adapters own the detection.

### Three paths, one outcome

1. **Pre-spawn (cached cooldown).** A previous rate-limit hit set the runner's internal cooldown. `try_acquire_slot()` returns `Err(RunnerUnavailable::RateLimited { until })` immediately. Pool moves to the next runner; if none, defers.

2. **Spawn-time refusal.** The runner discovers at spawn time that the backend has just refused with a rate-limit signal (uncached). `runner.spawn(...)` returns `Err(SpawnError::RateLimitedAtSpawn { until, kind })`. The runner internally records the cooldown so subsequent `try_acquire_slot()` calls report `RateLimited`. The pool defers this spawn.

3. **Post-spawn detection.** A spawn was admitted, the agent process started, and exit comes with `AgentExit.rate_limit = Some(_)`. Resolve marks the ProcessRun `state=Failed, is_stale=true` (so `consecutive_failures` is unaffected), records the error, and notifies the runner of the cooldown — typically via a setter on the adapter, or by interpreting the exit and letting the adapter cache it on its own.

In all three cases:

- No retry counter is consumed.
- The state machine continues to evolve. PR merges, transitions, tracker actions, post-processing all run.
- Spawns from this issue (and any other issue routed to the same runner) are deferred until cooldown clears.

### User feedback

`cupola status` summarizes runner availability:

```
Process: running (daemon, pid=12345)
Runners:
  claude-code-primary  cooled down until 2026-04-08 18:00:00 UTC (5h window)  0/2 slots
```

`cupola logs` records cooldown changes at INFO level.

### Multi-runner pool

Because slot acquisition folds concurrency + rate-limit + health into one method, the pool's admission code is identical for one runner and many:

```rust
fn admit(action: &SpawnAction, runners: &[Box<dyn AgentRunner>]) -> Outcome {
    for runner in runners {        // priority-ordered; see config
        match runner.try_acquire_slot() {
            Ok(slot) => return Outcome::Spawn(runner.spawn(slot, ..).await),
            Err(_)   => continue,    // try the next runner
        }
    }
    Outcome::Defer                  // all runners busy/cooled/unhealthy
}
```

Configuration is an array of tables in `cupola.toml`:

```toml
[[agent.runners]]
id              = "claude-code-primary"
kind            = "claude-code"
priority        = 100             # higher = preferred
max_concurrent  = 2               # per-runner concurrency cap
```

Bootstrap sorts by `priority` desc and wires the array into the pool. With one runner the file degenerates to a single `[[agent.runners]]` table.

The first implementation may ship with one runner only; the array form is supported from day one to avoid a breaking config change later.

### What still needs work

The detection-accuracy gap is the open item. We can land the trait and the pool now, but each backend's adapter has to do the work of mapping its specific rate-limit signals to `RateLimitKind` + `until`. Adapters that cannot reliably extract `until` will use the 1-hour conservative default; users on those backends will see longer-than-necessary cooldowns occasionally.

## Stall detection and SIGKILL

`AgentHandle.pid` allows the spawn pool to detect stalls. The pool (not the runner) tracks `started_at` and SIGKILLs runs whose elapsed time exceeds `stall_timeout_secs`. The runner does not need to participate beyond providing `pid`.

## Structured output

Each skill produces output that the runner parses into a typed `ParsedOutput`:

```rust
enum ParsedOutput {
    PrDraft { pr_title: String, pr_body: String },     // design / impl
    ThreadReplies(Vec<ThreadReply>),                    // design-fix / impl-fix
    Empty,                                              // steering or future helper skills
}
```

The skill template instructs the agent to emit a JSON block (e.g. last fenced ```json``` block in stdout). The runner extracts and parses it. Parse failures log a warning and produce a fallback:

| Kind | Fallback |
|------|----------|
| `Design` / `Impl` | `PrDraft { pr_title: "Cupola: {feature_name}", pr_body: "(structured output parse failed; see logs)" }` |
| `DesignFix` / `ImplFix` | `ThreadReplies(vec![])` (no replies) |
| `steering` | `Empty` |

Parse failures do not flip the run to `Failed` if the exit was 0. The downstream Decide will see "succeeded with empty output" and either skip post-processing (no replies to send) or post a fallback PR (design/impl). The user is expected to check logs and re-run manually.

## Model parameter

The runner does not choose models. The application layer passes `claude-sonnet-4-6` for every spawn in the MVP. The port still accepts an optional `model` so later policy changes do not require a trait change.

## Doctor probe

`cupola doctor` calls `runner.probe()`. Checks per backend:

- **Claude Code**: `claude --version` runs successfully.

A failed probe marks the relevant Start-Readiness item as Fail.

## Forbidden operations

The agent process must not:

- Call `gh`, `glab`, or any tracker CLI (R-AR.7).
- Push to git remote (`git push *` is blocked at the agent's permission layer; e.g. Claude Code's `Bash(git push*)` deny rule).
- Open network connections to the tracker host directly.

These restrictions are enforced by the skill template's permission settings (e.g. Claude Code's `--dangerously-skip-permissions` does not bypass `Bash(git push*)` denies that the skill itself sets up). The runner does not enforce these — they are policy of the skill, but they are part of the contract.

## Backend implementation notes

### Claude Code adapter

- Spawns `claude --print [--resume {sid}] --model {m} --output-format stream-json [--dangerously-skip-permissions]` as a child process.
- Working directory: the worktree.
- Reads stdout/stderr asynchronously via `tokio::io::AsyncRead`.
- Parses session ID from the stream-json output footer.

Future adapters live behind the same trait and follow the same conformance suite when added.

## Conformance test suite

A shared `tests/agent_runner_conformance.rs` integration module exercises every backend implementation against:

- Skill spawn, exit, stdout parse.
- Session new vs continue.
- Stall + SIGKILL.
- Probe pass/fail.

These tests use stub backends (env-controlled fakes) by default; real-backend runs are opt-in via env vars.
