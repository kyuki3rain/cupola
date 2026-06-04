# Cupola Requirements

This document enumerates **what** the new Cupola must do, independent of how it is implemented. It is the review anchor: every requirement listed here is taken from the legacy implementation docs (referenced by relative path), or is an explicit additional requirement for the rewrite. If a behaviour from the legacy implementation is not listed here, it is intentionally dropped.

The new Cupola is not a port. The state machine, persistence model, and effect system are being redesigned. But the *user-visible* and *operational* behaviour must not regress unless this document explicitly says so under "Removed from the legacy implementation".

Conventions
- `R-XX.n` — requirement IDs, stable identifiers for tests.
- "Source:" — pointer into the legacy `docs/` tree for traceability.
- "New:" — a requirement that has no precedent in the legacy implementation.
- "Changed:" — derived from the legacy implementation but with deliberately different behaviour.

---

## 1. Scope and goals

### 1.1 Goals

- **R-G.1** Cupola is an issue-driven local agent control plane. Given an Issue on an issue tracker, it drives the Design → Implementation cycle to a merged PR by orchestrating an AI agent. Source: the legacy `docs/architecture/README.md`.
- **R-G.2** Cupola v1 runs autonomously via the polling loop plus lifecycle/maintenance CLI commands. Per-phase manual workflow commands are explicitly deferred to v2.
- **R-G.3** The agent runtime is pluggable. Multi-runner failover and the `AgentRunner` abstraction are architectural requirements. **Changed:** Cupola v1 ships only a Claude Code adapter; Codex / OpenCode are future adapters against the same contract.
- **R-G.4** The issue tracker is pluggable. GitHub is the reference backend; GitLab is the second target informing the abstraction. **New** vs the legacy implementation, which was GitHub-specific.
- **R-G.5** The state machine and effect system must be testable as pure functions, with all I/O behind ports. Source: the legacy `docs/architecture/polling-loop.md`.

### 1.2 Non-goals

- **R-NG.1** Webhook-driven event ingestion. Polling only. Source: the legacy `docs/architecture/README.md` ("Polling over webhooks").
- **R-NG.2** Multi-tenant orchestration. One repository per Cupola instance.
- **R-NG.3** UI / dashboard. CLI only.
- **R-NG.4** Cross-issue dependency or DAG scheduling. Each Issue is independent.
- **R-NG.5** Quality enforcement of agent output. Cupola only verifies that *some* PR was produced; it does not grade content.
- **R-NG.6** Manual per-phase workflow commands. `cupola design` / `cupola impl` / `cupola fix` are deferred to v2.
- **R-NG.7** Project-history compression (`cupola compress`). Deferred to v2.

### 1.3 Removed from the legacy implementation (explicit)

- **R-X.1** The `Cancelled → Idle` automatic transition gated on `close_finished && issue is Open`. Replaced by an explicit `cupola reset` and a state split (see R-S.*). Source removed: the legacy `docs/architecture/state-machine.md` ("Cancelled → Idle").
- **R-X.2** The `close_finished` field on Issue. No longer needed once the cancel/reset semantics are split.
- **R-X.3** The `consecutive_failures_epoch` field on Issue. Replaced by reset-clears-history.
- **R-X.4** The `pending` ProcessRunState. Spawn requests that cannot be admitted to a session slot are not persisted.
- **R-X.5** The `ci_fix_count = max+1` self-suppression trick. Removed. When the CI/conflict budget is exhausted, Cupola simply stops entering `*Fixing` for those causes until a reset condition occurs.
- **R-X.6** The `prev` / `next` / `snap` reference model in effect conditions. Replaced by a typed `Decision` struct emitted by `decide` (R-AR.4).
- **R-X.7** Auto-closing the GitHub Issue on retry-exhaustion. Cupola now pauses (does not close, does not comment unless explicitly enabled). Source modified: the legacy `docs/architecture/effects.md` (CloseIssue on Cancelled).
- **R-X.9** Informational tracker comments on completion / close / retry exhaustion / CI-fix-budget exhaustion. Removed from the MVP. Users get the same signal from `cupola status` / `cupola logs`. Trust enforcement (`RejectUntrustedReadyIssue`) and state-hygiene (`CloseIssue`) remain.
- **R-X.8** Async Init as a `ProcessRun`/spawned task. Replaced by a synchronous local initialization action emitted by `decide` and executed inside `Execute`.

---

## 2. Issue tracker contract (event source)

The "tracker" is the abstract issue/PR/CI source. GitHub is the reference implementation.

### 2.1 Required tracker capabilities

- **R-IT.1** **List open issues with labels.** Bulk operation, returns all open issues with their labels, in one or a few calls. PRs must be filtered out. Source: the legacy `docs/architecture/observations.md` (Collect, `list_open_issues`).
- **R-IT.2** **Observe a PR.** Given a PR identifier, return: state ∈ {Open, Merged, Closed}, mergeable status, review threads (with comments and resolution status), CI status. Single call should suffice. Source: the legacy `docs/architecture/observations.md` (`observe_pr` GraphQL).
- **R-IT.3** **Trust check for an actor on a label.** Given an issue and a label name, decide whether the actor that applied the label is "trusted" per the configured policy. Source: the legacy `docs/architecture/state-machine.md` (Trusted Judgment).
- **R-IT.4** **Trust check for a comment author.** Same policy applied to review-thread comments. Source: same as R-IT.3.
- **R-IT.5** **Removed in MVP:** generic issue-comment posting is out of scope. The only tracker replies in scope are review-thread replies (`R-IT.6`).
- **R-IT.6** **Reply to a review thread and resolve it.** Best-effort. Source: the legacy `docs/architecture/polling-loop.md` (Resolve, Fixing post-processing).
- **R-IT.7** **Remove a label** from an issue. Idempotent — must succeed if label is already absent. Source: the legacy `docs/architecture/effects.md` (RejectUntrustedReadyIssue).
- **R-IT.8** **Close an issue.** Idempotent. Used only for `Completed` state (and only if configured). Source: the legacy `docs/architecture/effects.md` (CloseIssue), but **changed** per R-X.7: not used on retry-exhaustion.
- **R-IT.8a** **Close a PR.** Idempotent. Required by `cupola reset --hard` so open Design/Impl PRs can be removed from the control plane before restart.
- **R-IT.9** **Create a PR** with a title and body, on a head branch targeting a base branch. Must detect existing open PRs on the same head branch and return their number instead of creating a duplicate. Closed PRs on the same head branch are not reused. If create races and the backend reports an already-exists/duplicate error, the adapter must re-query the open PR on the same head branch and return that number. Source: the legacy `docs/architecture/polling-loop.md` (PR idempotency).
- **R-IT.10** **Strip auto-close keywords** from PR bodies on creation when configured to. MVP exposes a single flag, `tracker.strip_close_keywords_from_design_pr`, and applies it only to design PR creation. Decide sets `strip_close_keywords=true` for design PR `CreatePr` actions and `false` for implementation PR creation.

### 2.2 Trust policy

- **R-IT.11** Trust is the OR of two axes: (a) the actor's role-association is in `trusted_associations`, (b) the actor's username is in `trusted_reviewers`. In v1, `trusted_associations` uses GitHub-shaped vocabulary (`Owner`, `Member`, `Collaborator`) because GitHub is the reference backend; non-GitHub adapters map their backend-specific roles into the same abstract trust judgment. Source: the legacy `docs/architecture/state-machine.md` (Trusted Judgment), the legacy `docs/architecture/data-model.md` (Trust Judgment).
- **R-IT.12** `trusted_associations = "all"` short-circuits role-axis checks for open issues. Source: same.
- **R-IT.13** Closed issues short-circuit to "untrusted" for the ready-label trust check, regardless of policy. Source: the legacy `docs/architecture/state-machine.md` (closed issue trusted judgment skip).
- **R-IT.14** A review thread containing zero trusted comments is invisible: it must not trigger a transition and must not be exposed to the agent. Source: the legacy `docs/architecture/state-machine.md` (Application of trusted judgment).

### 2.3 Failure semantics

- **R-IT.15** If `list_open_issues` fails, the polling cycle skips Collect/Decide/Persist/Execute for all issues this cycle and returns an error. Resolve still runs. Source: the legacy `docs/architecture/polling-loop.md` (GitHub API failure fallback).
- **R-IT.16** If `observe_pr` fails for a single PR, only that issue's cycle is skipped, not the whole polling cycle. Source: `T-CO.4` in the legacy `docs/tests/test-spec.md`.
- **R-IT.17** All best-effort tracker actions must log on failure but never abort the polling cycle.

### 2.5 Tracker writes kept in MVP

- **R-IT.19** Informational tracker comments are out of scope for the MVP. Cupola does not post completion / close / retry-exhaustion / CI-budget messages.
- **R-IT.20** `RejectUntrustedReadyIssue` remains always-on for security, but only for open `Idle` issues with `agent:ready`. In the MVP it removes the label only; it does not post a tracker comment.
- **R-IT.21** `CloseIssue` is gated separately by `tracker.close_issue_on_completed`; it is state hygiene, not a notification.
- **R-IT.22** Issue text is frozen at discovery time. The issue title, body, and label set captured when the issue is first discovered become the canonical agent input for the lifetime of that Issue row. Later tracker edits to those fields are ignored by the agent.
- **R-IT.23** Trusted review text is frozen at first trusted observation. When an unresolved review comment first passes trust checks, Cupola persists its text keyed by tracker comment ID and uses that persisted snapshot for all later fix inputs. Later edits to the tracker comment are ignored.
- **R-IT.24** Tracker data is split into two classes: immutable agent inputs and mutable control-plane state. Mutable state remains live and is re-observed every cycle only for workflow control (`issue open/closed`, `PR open/merged/closed`, `thread resolved/unresolved`, `CI`, `conflict`).

### 2.4 Observation budget caveats

- **R-IT.18** Review thread observation may be paginated; the implementation must paginate review threads to completion. Comments per thread, check suites, and check runs may be capped at backend-defined limits and should be documented. Source: the legacy `docs/architecture/observations.md` (GraphQL fetch caps).

---

## 3. Agent runner contract

### 3.1 Required agent capabilities

- **R-AR.1** **Spawn a skill** with a working directory (the worktree), a model selection, an input bundle (files in `inputs/`), and a session mode. Returns an opaque handle from which the application can observe the PID, request termination, wait for exit, and obtain the final session ID. Source: the legacy `docs/commands/start.md` (Claude Code prompts).
- **R-AR.2** **Session mode is one of `New` or `Continue(SessionId)`.** The `AgentRunner` contract accepts both modes so future business logic can request resume. MVP autospawn always uses `New`. **New** vs the legacy implementation; the legacy implementation assumed stateless `--print`.
- **R-AR.3** **Session ID is observable** for completed runs and must be persisted on the corresponding `ProcessRun` when available. Session selection is application-owned; the runner only executes the supplied mode. **New.**
- **R-AR.4** **Structured output** — the runner must surface a strongly-typed result per skill kind (e.g. `pr_title` + `pr_body` for design/impl; thread responses for fix). If typed parsing fails, the run is marked `Failed` with a parse-related error and consumes normal retry budget. Source: the legacy `docs/commands/start.md` (structured output).
- **R-AR.5** **Stdout and stderr are streamed** to disk per run and never blocked by pipe-buffer fullness. Source: the legacy `docs/architecture/polling-loop.md` (Resolve, stdout/stderr persistence) and `T-CC.1`.
- **R-AR.6** **Stall detection.** A spawn that exceeds `stall_timeout_secs` is killed; the run is reported as failed with a recognizable error. Source: the legacy `docs/architecture/polling-loop.md` (Stall detection).
- **R-AR.7** **No GitHub permissions in the agent.** The agent is forbidden from invoking `gh` or pushing. Cupola owns push and tracker API access. Source: the legacy `docs/architecture/README.md` (responsibility split).

### 3.2 Skills

- **R-AR.8** Skills are named: at minimum `design`, `impl`, `design-fix`, `impl-fix`, `steering`. Skill files are installed under a backend-specific directory (e.g. `.claude/commands/cupola/`) by `cupola init`. Claude Code file mapping: `design -> spec-design.md`, `impl -> spec-impl.md`, `design-fix/impl-fix -> fix.md`, `steering -> steering.md`.
- **R-AR.8a** `steering` is installed in the MVP so projects can customize guidance, but it is not used by autonomous autospawn flows.
- **R-AR.9** Skills read tracker-derived inputs from a fixed input directory (`{worktree}/.cupola/inputs/`) with documented file names per skill. Those files are materialized from Cupola's persisted snapshots, not from live tracker text fetched at spawn time. Skills may also read normal repository files already present in the worktree (for example `.cupola/specs/**`). The agent never calls the tracker API directly. Source: the legacy `docs/commands/start.md` (input files).
- **R-AR.10** Skill templates are user-editable and are checked in per project, but the installed skill files themselves remain Cupola-managed assets. `cupola init --upgrade` overwrites those managed skill files; user-owned files are skipped. Source: the legacy `docs/commands/init.md`.

### 3.3 Multi-runner pool and rate-limit handling

- **R-AR.13** **New:** the runner abstraction supports zero-or-more configured runners. `try_acquire_slot()` is the single admission method, encoding concurrency cap, rate-limit cooldown, and health into one decision. The pool iterates runners in descending `priority` order (higher value = higher priority, stable tie-break on declaration order) and admits to the first that grants a slot.
- **R-AR.13a** Slot admission must be lease-based. A successful `try_acquire_slot()` reserves capacity until spawn fails synchronously or the spawned process is reaped / forcibly terminated. This reservation prevents over-admission under concurrent Execute work.
- **R-AR.14** **New:** rate-limit detection is per-adapter. Adapters parse backend-specific signals (e.g. Claude Code `--print` exit patterns for 5-hour-window or weekly-quota errors) and update the runner's internal cooldown. Unknown failures must remain ordinary failures; only positively-identified quota signals are treated as rate limits. Where a precise reset hint cannot be extracted for a known rate-limit signal, the adapter sets a conservative 1-hour fallback cooldown and logs the imprecision.
- **R-AR.15** **New:** rate-limit hits do **not** consume `consecutive_failures`. For post-spawn detection, the corresponding `ProcessRun` is marked `is_stale = true` and excluded from retry accounting. For pre-spawn cooldown hits and spawn-time refusals, no `ProcessRun` row is created at all. Issues are not pushed to `Paused` because of backend capacity. Runner-local cooldown state is owned and updated by the runner adapter itself.
- **R-AR.16** **New:** when all runners refuse, the polling loop continues to evolve state (observe PRs, run transitions, fire post-processing); only `SpawnAction`s defer.
- **R-AR.17** Startup readiness for runners is "at least one healthy runner". `cupola start` and `cupola doctor` fail only if every configured runner probe fails; individual unhealthy runners are reported but do not block startup when another runner is healthy.

### 3.4 Model parameter

- **R-AR.11** The runner request carries an optional `model` string so future business-logic changes can choose models without changing the port.
- **R-AR.12** **Changed:** Cupola v1 uses a single fixed model for all agent phases: `claude-sonnet-4-6`. No weight/state-specific selection ladder exists in the MVP.

---

## 4. State machine

### 4.1 States

- **R-SM.1** The active workflow states are: `Idle`, `DesignRunning`, `DesignReviewWaiting`, `DesignFixing`, `ImplementationRunning`, `ImplementationReviewWaiting`, `ImplementationFixing`. `InitializeRunning` is removed; initialization is a synchronous local action, not a workflow state.
- **R-SM.2** Terminal states are `Completed` and `Closed`. **Changed:** the legacy implementation had `Completed` and `Cancelled`; the new design splits the legacy implementation's `Cancelled` into:
  - `Closed` — the issue was closed by a human; terminal, no automatic restart. Successor of the legacy `Cancelled`-by-issue-close.
  - `Paused` — retry exhaustion. Restartable via `cupola reset <issue>` only. Successor of the legacy `Cancelled`-by-retry-exhaustion.
- **R-SM.3** `Paused` is not terminal: `cupola reset <issue>` returns it to `Idle`. Reopen on the tracker has no effect on `Paused`.
- **R-SM.4** `Closed` issues do not auto-restart on reopen. The user must first reopen the tracker issue, then run `cupola reset <issue>`. `--hard` is optional when they want a clean slate.

### 4.2 Transitions

- **R-SM.5** All transition rules from the legacy `docs/architecture/state-machine.md` ("全遷移テーブル") are preserved modulo these intentional changes:
  - the legacy `Cancelled` (issue closed) → new `Closed`.
  - the legacy `Cancelled` (retry exhausted) → new `Paused`.
  - the legacy `Cancelled → Idle` row deleted; replaced by `cupola reset`.
  - `InitializeRunning` rows are folded into `Idle` plus an `InitializeWorkspace` local action.
- **R-SM.6** Smart routing is preserved, but it now happens from `Idle` after a prior cycle has completed initialization: `Idle -> DesignRunning / DesignReviewWaiting / ImplementationRunning / ImplementationReviewWaiting / Completed` depending on observed PR state.
- **R-SM.7** `*Fixing` transitions to next phase if the PR is merged mid-fixing, without waiting for the fix process to complete. Source: same (DesignFixing during merge).
- **R-SM.8** `*ReviewWaiting + pr.closed` returns to `*Running`. Source: same.
- **R-SM.9** Transition priority within a state is documented explicitly (merge > closed > review-comments > CI > conflict). Source: the legacy `docs/architecture/state-machine.md` (FixingRequired control).

### 4.3 Issue-Closed handling

- **R-SM.10** `IssueClosedObserved` outranks all other transition triggers in any active state and routes to `Closed`. Exception: if the impl PR has merged in the same observation, merge wins.

### 4.4 CI/Conflict fix budget

- **R-SM.11** CI failure and conflict each consume one `ci_fix_count` increment when triggering a `*Fixing` transition. Review-comment-driven `*Fixing` resets `ci_fix_count` to 0. Source: the legacy `docs/architecture/metadata.md` (`ci_fix_count`).
- **R-SM.12** Once `ci_fix_count >= max_ci_fix_cycles`, CI/Conflict alone do not trigger fixing. Review comments still do (resetting the counter). No tracker comment is emitted when the budget is hit. Source: the legacy `docs/architecture/state-machine.md` (FixingRequired control), modified per MVP scope.
- **R-SM.13** `ci_fix_count` is reset on: review-comment-driven fixing, `*ReviewWaiting + pr.closed → *Running`, `*Fixing + pr.closed → *Running`, `design_pr.merged → ImplementationRunning`, `impl_pr.merged → Completed`, `cupola reset`. Source: the legacy `docs/architecture/metadata.md`.

---

## 5. Decision and effects

### 5.1 Decide as a pure function

- **R-DE.1** `decide(prev_issue, world_snapshot, config) -> Decision` is a pure function. No I/O, no DB. Source: the legacy `docs/architecture/polling-loop.md` (Decide).
- **R-DE.2** A `Decision` is a typed struct, not a list of free-form effects. **Changed** vs the legacy implementation's `Vec<Effect>` (R-X.6). Fields:
  - `next_state: State`
  - `metadata_updates: MetadataUpdates` (non-state Issue fields only)
  - `local_actions: Vec<LocalAction>` (synchronous local setup)
  - `spawn: Option<SpawnAction>` (at most one spawn per issue per cycle)
  - `post_processing: Vec<PostProcessingAction>` (push, PR creation, thread reply delivery)
  - `tracker_actions: Vec<TrackerAction>` (label removal, issue close)
  - `git_actions: Vec<GitAction>` (cleanup worktree)
- **R-DE.3** Each action variant is specific (e.g. `TrackerAction::RejectUntrustedReadyIssue`), not generic. The list of variants is closed and small.
- **R-DE.4** Execution order across the action lists is determined by the struct field order plus type ordering inside each list — not by a separate priority field. This intentionally differs in some cases from the legacy implementation's numeric effect-priority ordering.
- **R-DE.5** All actions are either fail-fast (block subsequent actions on failure within the same kind) or best-effort (log and continue) — this property is encoded by type, not a runtime flag. Source modified: `T-E.3`.

### 5.2 Local and spawn actions

- **R-DE.6** `LocalAction` variants (closed list):
  - `InitializeWorkspace`
  This action is emitted only from `Idle` when the issue is trusted-ready, still uninitialized, and retry budget remains. It runs in `Execute`, not in a standalone polling phase, and never creates a `ProcessRun`.

- **R-DE.7** `SpawnAction` has one variant in the MVP:
  - `Process { kind: ProcessRunKind, causes: Vec<FixingCause>, session: SessionMode }` where `ProcessRunKind = Design | DesignFix | Impl | ImplFix`.
  Initialization is not a spawn action.
- **R-DE.8** Causes (`ReviewComments`, `CiFailure`, `Conflict`) are recomputed from the WorldSnapshot every cycle, not inherited from prior ProcessRun rows. Source: the legacy `docs/architecture/effects.md` (SpawnProcess preconditions, "monitor record only").
- **R-DE.9** **Changed:** branch/worktree execution context is derived from persisted Issue state, not carried inside `SpawnAction`. Execute uses `Issue.worktree_path` as the working tree and chooses the branch from the process kind: `Design|DesignFix -> cupola/{feature_name}/design`, `Impl|ImplFix -> cupola/{feature_name}/main`. For `Impl|ImplFix`, that impl branch must be checked out and pulled before spawn. Source: the legacy implementation's `SwitchToImplBranch` is folded into spawn execution.
- **R-DE.10** **New:** the spawn request carries `SessionMode`, but MVP autospawn always uses `New`. Future business logic may choose `Continue(SessionId)` using persisted `ProcessRun.session_id`.
- **R-DE.11** `InitializeWorkspace` is synchronous local setup executed inside `Execute`. It does not create `ProcessRun`s, does not consume agent runner slots, and records its own failures on `Issue`.

### 5.3 Tracker / Git actions

- **R-DE.12** `TrackerAction` variants (closed list):
  - `RejectUntrustedReadyIssue` (label removal only)
  - `CloseIssue` (only on `Completed`, only if configured; never on `Paused`)
- **R-DE.13** `GitAction` variants (closed list):
  - `CleanupWorktree`
- **R-DE.14** `PostProcessingAction` variants (closed list):
  - `Push { run_id, branch }`
  - `CreatePr { run_id, title, body, head, base, strip_close_keywords }`
  - `ReplyAndResolveThread { run_id, pr_number, thread_id, body, resolved }`
- **R-DE.15** **Changed:** post-processing of completed agent runs (push, PR creation, thread reply) is no longer done in Resolve. Resolve only marks the ProcessRun as completed and records its outputs (parsed structured output). Decide reads "this issue's most recent ProcessRun is `succeeded` with pending post-processing outputs" from the WorldSnapshot and emits `PostProcessingAction`s. This intentionally adds up to one polling interval of latency between a successful run finishing and its tracker/git post-processing. Source modified: the legacy `docs/architecture/polling-loop.md` (Resolve post-processing).

### 5.4 Idempotency

- **R-DE.16** Persistent actions (`CleanupWorktree`, `CloseIssue`, post-processing actions) re-fire each cycle until DB state reflects success. They must be idempotent.
- **R-DE.17** PR creation is idempotent on head branch (R-IT.9).
- **R-DE.18** Fix-phase thread replies are retried per thread, not per run. A partial success persists which `thread_id`s were already delivered so retries only target the remaining threads. Each successful reply is persisted immediately before the next thread is attempted.
- **R-DE.19** Crash recovery between Execute side effects and deferred persist relies on explicit idempotency chains: `CreatePr` is safe to re-fire because PR creation is idempotent on head branch (`R-IT.9`), and review replies are safe to re-fire because `delivered_thread_ids` tracks per-thread completion with per-thread eager persistence (`R-DE.18`). Push is intentionally part of the same chain: re-running `Push` after a crash is acceptable because it replays the same local branch state before the PR/reply actions are retried.

---

## 6. Polling loop

### 6.1 Phases

- **R-PL.1** The polling loop runs every `polling_interval_secs` and consists of these phases in order: **Resolve → Discover → Collect → Decide → Persist → Execute**.
- **R-PL.2** **Resolve** — reap finished spawns, read stdout/stderr to disk, parse structured output, mark the `ProcessRun` terminal, apply stale guard. No tracker I/O.
- **R-PL.3** **Discover** — read tracker for open issues with `agent:ready`, INSERT new ones into DB as `Idle`, and freeze the issue title/body/labels at insert time.
- **R-PL.4** **Collect** — pure read. Build a `WorldSnapshot` per issue, including ready-label trust checks for open `Idle` issues with `agent:ready`, and gather newly trusted review snapshot candidates.
- **R-PL.5** **Decide / Persist / Execute** — as described in §5. Persist commits `Decision.next_state`, `MetadataUpdates`, and trusted review snapshots. `InitializeWorkspace` is emitted by Decide and executed inside Execute. In the MVP, Execute runs per issue sequentially inside a cycle so DB writes remain compatible with R-DM.15's per-issue write-ordering rule (per-Connection `Mutex` + WAL + `busy_timeout`, with Execute ordering ensuring Resolve / Persist / Execute do not race in practice).

### 6.2 Process management

- **R-PL.7** A unified spawn pool composes one or more `AgentRunner`s. The pool sorts its runners by `priority` descending (higher value = higher priority, stable tie-break on declaration order) and admits to the first one whose `try_acquire_slot()` succeeds.
- **R-PL.8** When every runner refuses (concurrency-cap, rate-limit cooldown, or unhealthy), a `SpawnAction` is silently deferred to a later cycle. No DB record is created, `consecutive_failures` is unchanged, and the Issue remains in the same state until a later cycle can admit the spawn.
- **R-PL.9** Each spawn entry remembers `registered_state` at spawn time. On reap, if `registered_state != current_state`, the run is marked `is_stale=true` and post-processing data is discarded.
- **R-PL.10** `is_stale` is the persisted "excluded from retry accounting" flag on `ProcessRun`. It is set for rows whose outputs must not affect workflow retry logic, including state-mismatch reaps, known post-spawn rate-limit exits, and orphan recovery. `state` remains `Running | Succeeded | Failed`.

### 6.3 Failure isolation

- **R-PL.11** A failure in one issue's Decide/Execute does not change the decisions already computed for other issues in the same cycle and does not abort their later processing.
- **R-PL.12** A failure in `list_open_issues` (Discover) skips the rest of this cycle for all issues. Resolve still runs first.

### 6.4 Startup recovery

- **R-PL.13** On startup, every `ProcessRun.state == Running` row is force-failed with `error_message="orphaned at startup"` and any live OS process for that PID is SIGKILL-ed once.
- **R-PL.14** Security-critical snapshot persistence is fail-closed. Immutable text snapshots must be persisted before any spawn that consumes them. If that persist step fails for an issue, Cupola skips Execute for that issue this cycle. Implementations may also skip Execute on any other Persist failure for simplicity, but only snapshot persistence is security-critical.

---

## 7. Data model

### 7.1 Issue

- **R-DM.1** Issue fields: `id`, `tracker_issue_number`, `state`, `feature_name`, `weight`, `worktree_path`, `init_failure_count`, `last_init_error`, `run_generation`, `ci_fix_count`, `frozen_issue_title`, `frozen_issue_body`, `frozen_issue_labels_json`, `created_at`, `updated_at`.
- **R-DM.2** Defaults: `state=Idle`, `run_generation=0`, `ci_fix_count=0`, `feature_name="issue-{N}"`, `weight=Medium`. If a generated `feature_name` collides with existing local artifacts, append a numeric suffix. Source: the legacy `docs/architecture/data-model.md`.

### 7.2 ProcessRun

- **R-DM.3** ProcessRun fields: `id`, `issue_id`, `kind`, `index`, `run_generation`, `state`, `is_stale`, `pid`, `session_id`, `pr_number`, `causes`, `parsed_output`, `acted_on_output`, `delivered_thread_ids`, `error_message`, `started_at`, `finished_at`.
- **R-DM.4** `kind` is one of `Design | DesignFix | Impl | ImplFix`.
- **R-DM.5** `state` is one of `Running | Succeeded | Failed`. **Changed** vs the legacy implementation (`pending` removed, `stale` extracted).
- **R-DM.6** `(issue_id, kind, index)` is the natural ordering; `index` increments per kind, starting at 0. Source: same.

### 7.3 Configuration

- **R-DM.7** Required config fields: `tracker.kind`, `tracker.{owner,repo,default_branch}` for GitHub, `language`. **Changed:** `owner`/`repo`/`default_branch` are nested under `[tracker]` for tracker-agnostic config.
- **R-DM.8** Optional config fields with defaults: `polling_interval_secs=60`, `max_retries=3`, `max_ci_fix_cycles=3`, `stall_timeout_secs=1800`, `trusted_associations=[Owner, Member, Collaborator]`, `trusted_reviewers=["copilot-pull-request-reviewer"]`, `[log].level=info`. In v1, `trusted_associations` uses GitHub-shaped names because GitHub is the reference backend.
- **R-DM.9** **New:** `[[agent.runners]]` array of tables, each with `id`, `kind`, `priority` (desc), `max_concurrent`. Cupola v1 must accept `kind="claude-code"`; other kinds are reserved for future adapters.
- **R-DM.10** **New:** `tracker.close_issue_on_completed` (bool, default true). Replaces the implicit always-on CloseIssue from the legacy implementation.
- **R-DM.11** There is no user-configurable model-selection policy in the MVP. All agent spawns use `claude-sonnet-4-6`; the `AgentRunner` port still accepts a model argument for future extension.
- **R-DM.12** **New:** trusted review-comment snapshots are persisted separately from live PR observation. Each record stores at least `issue_id`, `pr_kind`, `thread_id`, `comment_id`, `author_login`, `author_association`, `body`, `comment_created_at`, and `trusted_at`.
- **R-DM.13** **New:** immutable text snapshots are write-once for payload fields. Re-observation may attach new tracker objects (for example a newly created trusted review comment) but must not overwrite the stored body/title/text of an already-snapshotted object.

### 7.4 Persistence

- **R-DM.14** SQLite, single file at `.cupola/cupola.db`. Schema initialization is idempotent and applied by every write-capable command (`cupola init`, `cupola start`, `cupola reset` — both soft and `--hard`). Source: the legacy `docs/commands/start.md` (widened from "every `start`" in v1).
- **R-DM.15** SQLite concurrency policy is explicit: enable WAL mode, configure a non-zero `busy_timeout`, and order writes through per-issue sequential Execute. Each repository owns its own `rusqlite::Connection` wrapped in a `Mutex`; WAL mode + 5s `busy_timeout` keeps cross-Connection access safe. Async code must not hold a `rusqlite::Connection` lock across `.await`; use sync repository methods, `spawn_blocking`, or an equivalent bridge.
- **R-DM.16** The legacy implementation runtime state / DB is not supported for in-place upgrade. Cupola v1 is a fresh-init release; compatibility with prior internal schemas is out of scope.

### 7.5 Filesystem layout

- **R-DM.17** Cupola owns `.cupola/` with this layout (committed vs ignored marked):
  - `cupola.toml` — committed
  - `cupola.db`, `cupola.db-wal`, `cupola.db-shm`, `cupola.pid`, `logs/`, `worktrees/` — ignored via `.cupola/.gitignore`
  - `specs/` — committed
  - `steering/` — optional user-owned directory; may be absent in the MVP
  - `settings/` — committed (`.version`, `rules/`, `templates/`)
  - `inputs/` (inside each worktree) — ignored
  Source: the legacy `docs/commands/init.md`, the legacy `docs/commands/README.md`.
- **R-DM.18** Branches created during synchronous initialization: `cupola/{feature_name}/main` (impl base) and `cupola/{feature_name}/design` (design working).

---

## 8. Retry, cancel, reset

### 8.1 Retry semantics

- **R-RT.1** `consecutive_failures` for a given `(issue_id, kind, run_generation)` is the count of trailing `state=Failed && !is_stale` ProcessRuns in the Issue's current `run_generation`, ordered by `index DESC`, stopping at the first non-failed entry. Source: the legacy `docs/architecture/observations.md` (consecutive_failures), changed to scope retry accounting across explicit resets.
- **R-RT.2** The Issue transitions to `Paused` when either:
  - `consecutive_failures >= max_retries` for the process kind active in the current state, or
  - `init_failure_count >= max_retries` while the issue is still `Idle` and trusted-ready but uninitialized.
- **R-RT.3** On entering `Paused`, Cupola records the retry exhaustion in persisted state and logs. No tracker comment is posted in the MVP.
- **R-RT.4** On entering `Paused`, Cupola does **not** close the GitHub Issue. **Changed** (R-X.7).

### 8.2 Cancel semantics

- **R-RT.5** When the tracker reports the issue as Closed (in any active state), Cupola transitions to `Closed`. Worktree and branches are retained (not auto-cleaned). Source: the legacy `docs/architecture/effects.md` (PostCancelComment, no cleanup), modified per MVP scope.

### 8.3 Reset semantics

- **R-RT.6** **New:** `cupola reset <issue>` is the only way to leave `Paused` or `Closed` and return to `Idle`. For `Closed`, the tracker issue must already be reopened. The command:
  - sets `state = Idle`, `ci_fix_count = 0`
  - clears `init_failure_count` and `last_init_error`
  - increments `run_generation` so future retry accounting ignores pre-reset failures
  - by default leaves `worktree_path`, branches, and PR records intact so smart-routing can pick them up
  - with `--hard`, additionally removes worktree/branches, closes open PRs, and clears all recorded PR references for the issue before returning to `Idle`
- **R-RT.7** `cupola reset <issue>` requires the daemon to be stopped. Source: the legacy `docs/commands/cleanup.md` (precondition), adapted to the absorbed hard-reset behavior.

---

## 9. CLI commands

### 9.1 Lifecycle commands (port from the legacy implementation)

- **R-CMD.1** `cupola init [--upgrade]` — creates `.cupola/`, DB, `cupola.toml` template, `.cupola/specs/`, and Claude Code agent assets. `.cupola/steering/` is optional and need not be created. Source: the legacy `docs/commands/init.md`, simplified for v1 scope.
- **R-CMD.2** `cupola start [--foreground|-F] [--polling-interval-secs N] [--log-level L]` — starts the polling loop. Default is daemon mode; `--foreground` runs in the invoking process. PID file at `.cupola/cupola.pid`, two-line format (`pid` + `mode`).
- **R-CMD.3** `cupola stop` — SIGTERM with 30s grace, SIGKILL fallback, removes PID file. Source: the legacy `docs/commands/stop.md`.
- **R-CMD.4** `cupola status [--all]` — process state + per-issue table. Source: the legacy `docs/commands/status.md`. **Changed:** `--all` shows `Paused` and `Closed` separately (no longer one merged `Cancelled` row).
- **R-CMD.5** `cupola doctor` — Start-Readiness + Operational-Readiness checks. Source: the legacy `docs/commands/doctor.md`.
- **R-CMD.6** `cupola logs [-f|--follow] [-n N]` — tail the last `N` lines (default 20) of the latest `cupola.YYYY-MM-DD` file in `.cupola/logs/`. `--follow` switches to newer rotated files. Source: the legacy `docs/commands/logs.md`.
- **R-CMD.7** **Removed:** standalone `cupola cleanup` does not exist in the rewrite. Its filesystem / git / tracker scrub behavior is absorbed by `cupola reset --hard`.

### 9.2 New commands

- **R-CMD.8** **New:** `cupola reset <issue>... [--hard]` — resets one or more `Paused` or `Closed` issues to `Idle`. Without `--hard`, it is a soft reset that preserves artifacts. With `--hard`, it also wipes worktree/branches/PRs and recorded PR references first.

---

## 10. Logging and observability

- **R-OB.1** Per-cycle structured logs at INFO with the issue number, current state, and decided next state. Per-effect logs at DEBUG. Source: the legacy `docs/commands/start.md`.
- **R-OB.2** Daily-rotated log files at `.cupola/logs/cupola.YYYY-MM-DD`. Source: the legacy `docs/commands/logs.md`.
- **R-OB.3** Per-ProcessRun stdout/stderr persisted to `.cupola/logs/process-runs/pid-{pid}-{stdout|stderr}.log`. Best-effort; does not affect ProcessRun success. The `{pid}` keying (rather than `{ProcessRun.id}`) reflects what is available at spawn time inside the runner adapter, which has the child PID but does not see the DB row id. Source: the legacy `docs/architecture/polling-loop.md` (Resolve, stdout/stderr persistence).
- **R-OB.4** `cupola logs` does not follow into `process-runs/`. Source: the legacy `docs/commands/logs.md`.

---

## 11. Non-functional requirements

- **R-NF.1** **Polling cycle latency.** A nominal cycle (no spawn, < 100 issues) completes in under 5 seconds against GitHub's normal latency. No hard SLO; this is a guideline.
- **R-NF.2** **API call budget per cycle.** `1 + 2N + M` where N = active issues with PRs and M = Idle issues with `agent:ready`, plus bounded backend-specific re-observation overhead for changed PRs. This budget assumes each `observe_pr` call batches PR-side trust-sensitive data (review threads, comment-author associations, CI, mergeability) instead of making per-comment follow-up calls. Tracker adapters MAY avoid fully re-observing unchanged PRs every cycle; cache validation / throttling strategy is backend-owned and deferred to v2.
- **R-NF.3** **No unbounded memory growth.** stdout/stderr are streamed, not buffered.
- **R-NF.4** **Graceful shutdown.** SIGTERM/SIGINT/SIGHUP all initiate the same shutdown: stop polling, kill running spawns, wait up to 10s, exit. SIGHUP does not reload config. Source: the legacy `docs/commands/start.md`.
- **R-NF.5** **No skipped pre-commit hooks** in CI/release flow. Source: implicit in user's global git-workflow rule.
- **R-NF.6** **Clippy lints.** `expect_used` and `unwrap_used` are deny-level. Source: existing `Cargo.toml`.

---

## 12. Test coverage requirements

- **R-T.1** The `decide` function is fully covered by per-row unit tests against the transition table (one test per row). Source: the legacy `docs/tests/test-spec.md` §6.
- **R-T.2** Each phase of the polling loop is unit-tested with mock ports. Source: same §10–13.
- **R-T.3** Integration scenarios exercise multi-cycle state evolution against in-memory SQLite + mock tracker + mock agent runner. Source: same §27.
- **R-T.4** Schema initialization and idempotent re-start are covered by integration tests against a fresh v1 SQLite DB. Backward-compatibility tests for the legacy implementation's fixture DBs are out of scope for v1.
- **R-T.5** E2E tests against an ephemeral GitHub repository validate Phase 0–7 narrative checkpoints. Optional / not run in CI by default. Source: the legacy `docs/tests/e2e-plan.md`.
- **R-T.6** **New:** Trait conformance tests for at least the GitHub tracker and the Claude Code agent runner; secondary backends (GitLab, Codex, OpenCode) follow the same conformance suite when added.

---

## 13. Open questions (to resolve in design docs)

These are points where the requirements are deliberately under-specified; the architecture docs must close them.

- **Q.3** For the GitLab tracker, how does "review thread resolution" map? GitLab discussions have a "resolved" flag too; the abstraction needs to absorb both. Shape of the `ResolvedThread` type?
- **Q.4** Future adapter extension point: session ID formats for non-Claude runners should remain opaque strings. The `SessionId` newtype must stay permissive enough for later Codex / OpenCode adapters.
