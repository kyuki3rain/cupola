# Cupola

**Issue-driven local agent control plane for spec-driven development.**

Cupola turns a GitHub issue into a merged pull request. You apply a label to an
issue, and Cupola drives an AI coding agent (Claude Code) through the full
**Design → Implementation → PR → review-response** cycle on your machine,
without you babysitting each step.

It runs as a local polling daemon: every cycle it observes your tracker, decides
the next state for each issue with a pure state machine, and spawns the agent in
an isolated git worktree when work is needed. Cupola — not the agent — owns all
GitHub and `git push` access.

> Status: `v0.1.0`. GitHub is the reference (and currently only) tracker backend.

---

## Features

- **Polling-based state machine.** Each issue advances through an explicit,
  testable state machine. `decide(prev_state, world_snapshot, config)` is a pure
  function — all I/O lives behind ports — so transitions are deterministic and
  unit-tested row by row.
- **Two-phase workflow.** Work is split into a **Design** phase (produces a
  design PR) and an **Implementation** phase (produces the impl PR). Each phase
  has its own running, review-waiting, and fixing states.
- **Automatic review-response.** When a *trusted* reviewer leaves comments on an
  open PR, Cupola re-spawns the agent to address them, reply to the threads, and
  push fixes. CI failures and merge conflicts also trigger a fix cycle (within a
  configurable budget).
- **Rate-limit handling.** Claude Code rate-limit (HTTP 429 / "you've hit your
  limit") responses are classified distinctly from real failures so they don't
  burn the issue's retry budget.
- **Safe agent spawning.** The agent runs in a dedicated worktree with a cleared,
  allowlisted environment; stdout/stderr are drained to disk; stalled runs are
  killed after a timeout; child processes are reaped on shutdown.
- **Trust model.** Only labels and review comments from trusted actors (by
  repository association or by username) can advance an issue or trigger a fix.

---

## Requirements

Cupola orchestrates external tools rather than reimplementing them. You need:

| Tool | Why | Notes |
|------|-----|-------|
| [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) (`claude`) | The AI agent Cupola spawns to design and implement | Authenticated via its own credentials under `~/.claude/` (see [Environment](#environment)) |
| [GitHub CLI](https://cli.github.com/) (`gh`) | Tracker access (issues, PRs, labels) and auth | `gh auth login` with the `repo` scope |
| [devbox](https://www.jetify.com/devbox) | Reproducible local toolchain (`rustup`, `git`, `sqlite`) | Provides the build/run shell |
| Git | Worktree-per-issue isolation and pushes | |
| SQLite | Per-repo state store at `.cupola/cupola.db` | Bundled via devbox |

---

## Getting Started

### 1. Clone and enter the dev shell

```bash
git clone https://github.com/kyuki3rain/cupola.git
cd cupola
devbox shell        # provides rustup, git, sqlite, and the cupola build
```

Build the binary (or run it through devbox):

```bash
devbox run -- build           # cargo build
devbox run -- cupola --help
```

> All examples below assume `cupola` is on your `PATH`. Inside the dev shell you
> can substitute `devbox run -- cupola …`.

### 2. Initialize the target repository

From the **root of the repository you want Cupola to manage**, run:

```bash
cupola init
```

`init` bootstraps everything needed to reach a green `cupola doctor`:

1. Creates `.cupola/` with the SQLite DB, a `cupola.toml` template, `.cupola/specs/`,
   and the Claude Code skill assets under `.claude/commands/cupola/`.
2. **Interactively** prompts for any blank required config field (see below).
   Owner / repo / default branch are pre-filled from your `origin` remote when
   possible.
3. Ensures the GitHub labels Cupola relies on: `agent:ready`, `weight:light`,
   `weight:heavy`.

Use `cupola init --non-interactive` to skip the prompts and label step (for CI),
and `cupola init --upgrade` later to refresh Cupola-managed assets without
touching your config or specs.

### 3. Review `cupola.toml`

Configuration lives at `.cupola/cupola.toml`. The required fields are filled by
`init`; the most relevant keys are under `[tracker]`:

```toml
language = "en"               # spec generation language (en, ja, …)

[tracker]
kind = "github"
owner = "your-org-or-user"    # GitHub owner
repo = "your-repo"            # GitHub repository name
default_branch = "main"

# Optional (shown commented in the template with their defaults):
# trusted_associations = ["Owner", "Member", "Collaborator"]
# trusted_reviewers    = ["copilot-pull-request-reviewer"]
# close_issue_on_completed = true

[[agent.runners]]
id = "primary"
kind = "claude-code"
priority = 100
max_concurrent = 2

[log]
level = "info"
```

`trusted_associations` / `trusted_reviewers` define **who Cupola will obey** — only
the `agent:ready` label and review comments from these actors advance an issue.

### 4. Verify readiness

```bash
cupola doctor
```

`doctor` checks start-readiness and operational-readiness (config validity, tracker
auth, labels, etc.) and prints a `fix:` hint for anything missing. Any start-readiness
failure exits non-zero.

### 5. Label an issue and start

Apply the **`agent:ready`** label to a GitHub issue you want Cupola to drive
(optionally `weight:light` / `weight:heavy` to tune concurrency). Then start the
daemon:

```bash
cupola start            # daemon mode (detaches; the default operating mode)
cupola start -F         # foreground mode, for development / watching logs live
```

Cupola will pick up the labeled issue, run the Design phase, open a design PR,
wait for it to merge (and respond to trusted review comments), then run the
Implementation phase to a merged impl PR — at which point the issue reaches
`Completed`.

---

## Commands

| Command | Description |
|---------|-------------|
| `cupola init [--upgrade] [--non-interactive]` | Bootstrap a repository: `.cupola/` layout, DB, `cupola.toml`, skill assets, and GitHub labels. |
| `cupola start [-F, --foreground] [--polling-interval-secs <N>] [--log-level <L>]` | Start the polling daemon. Default detaches; `-F` keeps it in the foreground. |
| `cupola stop` | Stop the daemon via its PID file (SIGTERM, 30s grace, then SIGKILL). |
| `cupola status [--all]` | Show daemon process state and a per-issue workflow table. |
| `cupola doctor` | Diagnose start- and operational-readiness; prints `fix:` hints. |
| `cupola logs [-f, --follow] [-n <N>]` | Tail the daily log file under `.cupola/logs/`. |
| `cupola reset <issue>... [--hard]` | Reset `Paused`/`Closed` issues back to `Idle`. `--hard` also closes recorded PRs, clears DB PR references, and removes the worktree. |

Run `cupola <command> --help` for full per-command options. Detailed docs live
under [`docs/commands/`](docs/commands/).

---

## Workflow states

Each issue advances through an explicit state machine. The happy path is:

```
Idle
  └─ DesignRunning            (agent produces the design PR)
       └─ DesignReviewWaiting  (design PR open; await merge or trusted feedback)
            └─ ImplementationRunning            (design PR merged → agent implements)
                 └─ ImplementationReviewWaiting  (impl PR open; await merge or feedback)
                      └─ Completed               (impl PR merged)
```

Additional states handle review and exits:

- **`DesignFixing` / `ImplementationFixing`** — entered from a `*ReviewWaiting`
  state when a trusted review (or, for impl, CI failure / merge conflict) arrives;
  the agent produces fixes and returns to review-waiting.
- **`Paused`** — retry budget exhausted while the issue is still open. Polling no
  longer advances it; restart with `cupola reset <issue>`.
- **`Closed`** — the tracker issue was closed by a human. Terminal; reopening alone
  has no effect (reopen, then `cupola reset`).

See [`docs/architecture/state-machine.md`](docs/architecture/state-machine.md) for
the normative transition table and diagram.

---

## Environment

Cupola resolves credentials for the two external services it drives:

- **GitHub.** Token resolution order is `gh auth token` → `GH_TOKEN` →
  `GITHUB_TOKEN`. The recommended setup is `gh auth login --scopes repo`; the
  environment variables are honored as fallbacks (useful in CI).
- **Claude Code.** The spawned agent authenticates through the `claude` CLI's own
  stored credentials under `~/.claude/` (e.g. via `claude` login). In v1, Cupola
  deliberately runs the agent with a cleared, allowlisted environment and does
  **not** inject `ANTHROPIC_API_KEY` — authenticate the `claude` CLI directly
  instead.

---

## Documentation

- [`docs/requirements.md`](docs/requirements.md) — normative requirements.
- [`docs/architecture/`](docs/architecture/) — state machine, world snapshot,
  data model, agent runner, tracker, decision flow.
- [`docs/commands/`](docs/commands/) — per-command reference.
- [`AGENTS.md`](AGENTS.md) — development environment and standard commands.

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
