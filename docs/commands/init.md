# `cupola init`

Bootstrap a repository for use with Cupola.

Authoritative for: R-CMD.1.

## Usage

```
cupola init [--upgrade] [--non-interactive]
```

| Option | Description | Default |
|--------|-------------|---------|
| `--upgrade` | Overwrite Cupola-managed files with bundled latest | first-run-only |
| `--non-interactive` | Skip the configuration prompts and the GitHub label ensure step. Useful for CI / scripted runs. | off (prompts run when stdin is a TTY) |

## What it does

`cupola init` is a single command that takes a fresh repository from zero to `cupola doctor` green. It runs three phases in order:

### Phase 1 — Bootstrap filesystem and database

1. Create `.cupola/` if absent.
2. Initialize `.cupola/cupola.db` (idempotent schema migration).
3. Generate `.cupola/cupola.toml` template if absent.
4. Generate `.cupola/.gitignore` if absent (covers runtime files).
5. Create `.cupola/specs/` if absent.
6. Install Claude Code assets at `.claude/commands/cupola/{spec-design,spec-impl,fix,steering}.md`.
7. Generate `.cupola/settings/` (templates + `.version`).
8. Runtime log directories such as `.cupola/logs/` are created lazily by `cupola start`, not eagerly by `init`.

### Phase 2 — Configure `cupola.toml` (interactive)

If, after Phase 1, `cupola.toml` still has at least one required field with a **blank** value (empty string), `init` prompts the operator for each blank field one at a time. The prompts only ask for what is genuinely blank — re-running `init` against a filled config (or against a fresh template that already carries a non-blank default like `default_branch = "main"`) is a no-op for Phase 2.

The "blank only" rule is intentional: it means the template's `tracker.default_branch = "main"` does **not** trigger a prompt on first run — the value is already valid. An operator who wants a different default branch either edits the file by hand or blanks the value (`default_branch = ""`) and re-runs `init`, which then prompts for it.

| Required field | Prompt | Default suggested |
|----------------|--------|-------------------|
| `language` | "Spec generation language (e.g. `en`, `ja`, `fr`)" | `en` |
| `tracker.owner` | "GitHub owner (user or org)" | parsed from `git remote get-url origin` if present |
| `tracker.repo` | "GitHub repository name" | parsed from `git remote get-url origin` if present |
| `tracker.default_branch` | "Default branch" | parsed from `git symbolic-ref --short refs/remotes/origin/HEAD` (the raw output is `origin/<branch>`; `init` strips the `origin/` prefix before suggesting). Falls back to `main` if no `origin/HEAD` symref exists. |

`agent.runners` is *not* prompted: `init` writes a single default `claude-code` runner (`id="primary"`, `priority=100`, `max_concurrent=2` — the actual value the bundled `cupola.toml` template ships with) and an operator who needs a multi-runner setup edits `cupola.toml` by hand. Same rule for the commented optional knobs (`polling_interval_secs`, `max_retries`, `trusted_associations`, etc.) — defaults are good enough for first-cycle, and the template comments stay in place as in-file documentation.

After every required field is filled, `init` rewrites `cupola.toml` preserving the operator's existing values and the template's existing comments (so re-running `init --upgrade` does not blow away hand-tuned overrides).

`--non-interactive` skips Phase 2 entirely. If required fields are still blank when the run finishes, `init` reports that as a TODO row in the output and exits 0 (the operator is opting out of prompts and accepting that they will fill the file by hand).

### Phase 3 — Ensure GitHub labels (network)

If Phase 2 produced a fully-valid `cupola.toml` (or one was already on disk) *and* `--non-interactive` was not passed, `init` ensures the three labels `cupola doctor`'s operational-readiness check expects:

| Label | Color | Description |
|-------|-------|-------------|
| `agent:ready` | `0e8a16` (green) | "Cupola can drive this issue" |
| `weight:light` | `c2e0c6` (pale green) | "Light scope; default admission tier" |
| `weight:heavy` | `d93f0b` (orange) | "Heavy scope; reduced concurrency" |

For each label, `init` calls `Tracker::ensure_label(name, color, description)`. A missing label is created; an existing one is left untouched (no color / description override — operators may have intentionally tweaked them). Failures per label are reported on their own row and never abort the run.

Phase 3 is skipped when:
- `--non-interactive` was passed
- `cupola.toml` still has blank required fields (Phase 2 was skipped or did not produce a valid config)
- the tracker token probe fails (no `gh auth` token, no network) — the run reports the skip with a `fix: gh auth login --scopes repo` hint and exits 0

`weight:medium` is intentionally NOT created. Per `docs/commands/doctor.md`, a missing `weight:medium` is equivalent to "default tier" (no label), so creating it would add noise without adding behaviour.

`init` does not create `.cupola/steering/`. That directory is optional in the MVP and may be added later by the user if they want project-specific steering material.

### `--upgrade`

Overwrites Cupola-managed files with the latest bundled versions. User-owned files are skipped:

| Class | Examples | `--upgrade` behaviour |
|-------|----------|------------------------|
| Cupola-managed | `.cupola/settings/rules/*`, `.cupola/settings/templates/*`, agent skill files (e.g. `.claude/commands/cupola/*`), `.cupola/.gitignore` | overwrite |
| User-owned | `.cupola/cupola.toml`, `.cupola/specs/*`, `.cupola/steering/*` if present | skip |

Without `--upgrade`, existing files are preserved; only missing files are created.

`--upgrade` does *not* re-prompt Phase 2: an already-valid `cupola.toml` keeps its values verbatim. `--upgrade` does run Phase 3 — the label ensure step is idempotent and useful as a periodic re-check (e.g. after a tracker UI cleanup deleted a label).

## `cupola.toml` template

The generated template covers all fields documented in [../architecture/data-model.md](../architecture/data-model.md). Required fields are left blank (commented examples are provided). Optional fields are written as commented defaults.

Example skeleton:

```toml
language = ""

# polling_interval_secs = 60
# max_retries = 3
# max_ci_fix_cycles = 3
# stall_timeout_secs = 1800
[tracker]
kind = "github"
owner = ""
repo = ""
default_branch = "main"

# trusted_associations = ["Owner", "Member", "Collaborator"]
# trusted_reviewers = ["copilot-pull-request-reviewer"]
# close_issue_on_completed = true
# strip_close_keywords_from_design_pr = true

[[agent.runners]]
id = "primary"
kind = "claude-code"
priority = 100
max_concurrent = 2

[log]
level = "info"
```

## `.cupola/.gitignore`

```gitignore
cupola.db
cupola.db-wal
cupola.db-shm
cupola.pid
logs/
worktrees/
inputs/
```

The `inputs/` line ignores `{worktree}/.cupola/inputs/` since the same `.cupola/.gitignore` is replicated to each worktree.

## Output

First-run on a fresh repo, interactive mode (operator answers the three blank-required-field prompts and the labels did not exist on the remote):

```text
$ cupola init
  database:   initialized
  config:     created (.cupola/cupola.toml)
  .gitignore: created (.cupola/.gitignore)
  specs:      ensured (.cupola/specs/)
  assets:     installed (claude-code; 31 files)

Configure cupola.toml — required fields are blank:
  Spec generation language (e.g. en, ja, fr) [en]: ja
  GitHub owner (user or org) [kyuki3rain]:
  GitHub repository name [cupola]:
  config:     filled (.cupola/cupola.toml)

Ensure GitHub labels on kyuki3rain/cupola:
  agent:ready:   created
  weight:light:  created
  weight:heavy:  created
```

`Default branch` is not in the prompt list because the bundled template ships `default_branch = "main"` — a valid non-blank value, so the "blank only" rule (see Phase 2) skips it on first run. An operator who wants a different default branch blanks the value and re-runs `init`; the prompt then fires for that one field.

Re-running `init` against an already-bootstrapped, already-configured tree is a no-op for all three phases — Phase 2 finds no blank fields so it skips, Phase 3 finds every label present so each row reads `exists`:

```text
$ cupola init
  database:   initialized
  config:     exists  (.cupola/cupola.toml)
  .gitignore: exists  (.cupola/.gitignore)
  specs:      ensured (.cupola/specs/)
  assets:     unchanged (claude-code; 31 files)

Ensure GitHub labels on kyuki3rain/cupola:
  agent:ready:   exists
  weight:light:  exists
  weight:heavy:  exists
```

`--upgrade` against a tree where some Cupola-managed files have drifted reports `upgraded` on the `assets:` line and names how many files were rewritten. Phase 2 still skips because `--upgrade` never edits user-owned `cupola.toml`. Phase 3 runs as normal:

```text
$ cupola init --upgrade
  database:   initialized
  config:     exists  (.cupola/cupola.toml)
  .gitignore: exists  (.cupola/.gitignore)
  specs:      ensured (.cupola/specs/)
  assets:     upgraded (claude-code; 3 of 31 files refreshed)

Ensure GitHub labels on kyuki3rain/cupola:
  agent:ready:   exists
  weight:light:  exists
  weight:heavy:  exists
```

`--non-interactive` on a fresh repo skips Phase 2 entirely and reports the still-blank fields as a TODO row, then skips Phase 3 because the config is not valid yet. Exit code is 0 because the operator explicitly opted out:

```text
$ cupola init --non-interactive
  database:   initialized
  config:     created (.cupola/cupola.toml)
  .gitignore: created (.cupola/.gitignore)
  specs:      ensured (.cupola/specs/)
  assets:     installed (claude-code; 31 files)

TODO (non-interactive mode):
  - fill required fields in .cupola/cupola.toml: language, owner, repo
  - then re-run `cupola init` (interactive) to ensure GitHub labels
```

Three required fields (not four) because `default_branch` ships with the valid value `"main"` in the template and so does not need filling. Field names match the TOML key (`owner`, `repo`) rather than a dotted path; the keys live under `[tracker]`.

The per-file verb reflects what the run actually did to that artifact. See [Idempotency](#idempotency) below.

## Errors

| Condition | Behaviour |
|-----------|-----------|
| Not inside a git repository | Exit 1 |
| Cupola daemon is running | Exit 3 suggesting `cupola stop` first |
| A directory on the `.claude/commands/cupola/` or `.cupola/settings/` chain is a symlink | Exit 1 (refused — `create_dir_chain_no_symlinks` rejects intermediate symlinks to prevent writes outside the repo root) |
| Phase 2 prompt: stdin is not a TTY | `init` auto-implies `--non-interactive` (matches the documented default `off (prompts run when stdin is a TTY)`) — Phase 2 skips, Phase 3 skips, the TODO block is printed, and the command exits 0. Reading prompts from a piped stdin would otherwise consume piped data unexpectedly. |
| Phase 2 prompt: operator aborts (Ctrl-D) | Exit 1; partial answers are discarded, the bootstrap from Phase 1 is preserved. Re-running `init` resumes from the same prompts. Ctrl-C terminates the process via the default SIGINT handler before Phase 2's Err path runs. |
| Phase 3: tracker probe fails (no `gh auth` token, network down) | Phase 3 is skipped with a `fix: gh auth login --scopes repo` row. Exit 0 — the operator can re-run `init` after authenticating without re-doing Phase 1 or Phase 2. |
| Phase 3: a single `ensure_label` call fails (rate-limit, permissions, etc.) | The failing label reports `failed (see logs)` on its own row; the remaining labels are still attempted. Exit 0 because all three steps are best-effort and `cupola doctor` will surface the residual gap. |

## Idempotency

Running `cupola init` again without `--upgrade` is a no-op for existing files: missing files are created, present files are left alone. The DB schema migration is always idempotent. Phase 2 (config prompts) only fires if at least one required field is blank, so a re-run against a filled config skips it. Phase 3 (label ensure) is also idempotent per-label — see the label-verb table below.

Each per-file line in the [Output](#output) renders one of three verbs:

| Verb | Meaning | When |
|------|---------|------|
| `created` | The file did not exist and was just written from the bundled template. | First-run `init`, or any later run that finds the artifact missing. |
| `exists` | The file was already present and was left untouched. | Re-running `init` without `--upgrade` against an already-initialized tree. |
| `upgraded` | The file was present but its on-disk contents had drifted from the embedded bundle, and `--upgrade` rewrote it. | Only on `cupola init --upgrade`, and only for Cupola-managed files (user-owned files like `.cupola/cupola.toml` never report `upgraded`). |

Directories use a single verb, `ensured`, that covers both fresh-creation and already-present cases — the post-condition is just "this directory exists".

The `assets:` line aggregates the same three verbs across every
Cupola-managed asset the run touched (skill files, rules, templates,
the `.cupola/settings/` directory, and its `.version` marker) into a
single summary verb:

| Verb | Meaning | When |
|------|---------|------|
| `installed` | At least one asset moved from missing to `created`. | First-run `init`, or any later run that found one or more bundled assets missing. |
| `unchanged` | Every asset was already `exists`. | Re-running `init` without `--upgrade`, or `init --upgrade` against an already-current bundle. |
| `upgraded` | At least one asset moved from `exists` to `upgraded`. | Only on `cupola init --upgrade` against a tree where some Cupola-managed files have drifted from the embedded bundle. |

The `installed` / `unchanged` detail is `claude-code; N files`, where
`N` is the total assets the verb aggregated over. The `upgraded`
detail is `claude-code; N of M files refreshed`, where `N` is the
number of rewritten files and `M` is the total — so an operator can
distinguish a single-file refresh from a wholesale bundle migration
without parsing per-file output.

Phase 2's `config:` line uses one extra verb on top of the file verbs above:

| Verb | Meaning | When |
|------|---------|------|
| `filled` | At least one required field was prompted for and filled. | Phase 2 ran successfully and rewrote the file. |

Phase 3's per-label lines render one of three verbs:

| Verb | Meaning | When |
|------|---------|------|
| `created` | The remote did not have the label and `ensure_label` created it. | First-ever interactive `init` against a tracker with no Cupola labels. |
| `exists` | The remote already had the label; left untouched. | Re-running `init` against a tracker that already carries the label, regardless of who created it or with what color/description. |
| `failed (see logs)` | `ensure_label` returned an error other than "already exists". | Rate-limit, missing scope, network blip. The row is best-effort; the run does not abort. |

## See also

- [doctor.md](./doctor.md) — verifies the result of `init`.
- [../architecture/data-model.md](../architecture/data-model.md) — full config reference.
- [../architecture/agent-runner.md](../architecture/agent-runner.md) — per-backend skill paths.
