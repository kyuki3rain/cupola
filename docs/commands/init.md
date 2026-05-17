# `cupola init`

Bootstrap a repository for use with Cupola.

Authoritative for: R-CMD.1.

## Usage

```
cupola init [--upgrade]
```

| Option | Description | Default |
|--------|-------------|---------|
| `--upgrade` | Overwrite Cupola-managed files with bundled latest | first-run-only |

## What it does

1. Create `.cupola/` if absent.
2. Initialize `.cupola/cupola.db` (idempotent schema migration).
3. Generate `.cupola/cupola.toml` template if absent (with `tracker.owner` / `tracker.repo` / `tracker.default_branch` left blank for the user to fill).
4. Generate `.cupola/.gitignore` if absent (covers runtime files).
5. Create `.cupola/specs/` if absent.
6. Install Claude Code assets at `.claude/commands/cupola/{spec-design,spec-impl,fix,steering}.md`.
7. Generate `.cupola/settings/` (templates + `.version`).
8. Runtime log directories such as `.cupola/logs/` are created lazily by `cupola start`, not eagerly by `init`.

`init` does not create `.cupola/steering/`. That directory is optional in the MVP and may be added later by the user if they want project-specific steering material.

### `--upgrade`

Overwrites Cupola-managed files with the latest bundled versions. User-owned files are skipped:

| Class | Examples | `--upgrade` behaviour |
|-------|----------|------------------------|
| Cupola-managed | `.cupola/settings/rules/*`, `.cupola/settings/templates/*`, agent skill files (e.g. `.claude/commands/cupola/*`), `.cupola/.gitignore` | overwrite |
| User-owned | `.cupola/cupola.toml`, `.cupola/specs/*`, `.cupola/steering/*` if present | skip |

Without `--upgrade`, existing files are preserved; only missing files are created.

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

```text
$ cupola init
  database:   initialized
  config:     created (.cupola/cupola.toml)
  .gitignore: created (.cupola/.gitignore)
  specs:      ensured (.cupola/specs/)
  assets:     installed (claude-code; 31 files)
```

Re-running `init` against an already-bootstrapped tree leaves each
file row reporting `exists` (the file was found and untouched), each
directory row reporting `ensured`, and the aggregated `assets:` row
collapsing to `unchanged`:

```text
$ cupola init
  database:   initialized
  config:     exists  (.cupola/cupola.toml)
  .gitignore: exists  (.cupola/.gitignore)
  specs:      ensured (.cupola/specs/)
  assets:     unchanged (claude-code; 31 files)
```

`--upgrade` against a tree where some Cupola-managed files have
drifted from the bundled latest reports `upgraded` on the `assets:`
line and surfaces how many files were rewritten alongside the total
touched. The example below shows three rule files refreshed against
a 31-file bundle:

```text
$ cupola init --upgrade
  database:   initialized
  config:     exists  (.cupola/cupola.toml)
  .gitignore: exists  (.cupola/.gitignore)
  specs:      ensured (.cupola/specs/)
  assets:     upgraded (claude-code; 3 of 31 files refreshed)
```

The per-file verb reflects what the run actually did to that artifact. See [Idempotency](#idempotency) below.

## Errors

| Condition | Behaviour |
|-----------|-----------|
| Not inside a git repository | Exit 1 |
| Cupola daemon is running | Exit 3 suggesting `cupola stop` first |
| A directory on the `.claude/commands/cupola/` or `.cupola/settings/` chain is a symlink | Exit 1 (refused — `create_dir_chain_no_symlinks` rejects intermediate symlinks to prevent writes outside the repo root) |

## Idempotency

Running `cupola init` again without `--upgrade` is a no-op for existing files: missing files are created, present files are left alone. The DB schema migration is always idempotent.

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

## See also

- [doctor.md](./doctor.md) — verifies the result of `init`.
- [../architecture/data-model.md](../architecture/data-model.md) — full config reference.
- [../architecture/agent-runner.md](../architecture/agent-runner.md) — per-backend skill paths.
