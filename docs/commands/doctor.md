# `cupola doctor`

Diagnose preconditions for running and operating Cupola.

Authoritative for: R-CMD.5.

## Usage

```
cupola doctor
```

No options. Always reports both Start-Readiness and Operational-Readiness sections.

## Exit semantics

- Any `Fail` in **Start Readiness** → exit 1.
- `Warn` in Operational-Readiness only → exit 0.
- All-OK → exit 0.

## Start Readiness

Hard requirements: any failure here means `cupola start` will not work.

| Check | Pass criterion | Fix hint on miss |
|-------|----------------|------------------|
| `config` | `.cupola/cupola.toml` present and `Config::validate()` passes | See [Content-aware fix hints](#content-aware-fix-hints) below |
| `git` | `git --version` succeeds | `install git: https://git-scm.com/` |
| `tracker token` | Tracker adapter's `probe()` succeeds (e.g. for GitHub: `gh auth token` returns a token AND the token authenticates) | `gh auth login --scopes repo` |
| `agent runners` | At least one configured AgentRunner `probe()` succeeds. Failed runners are listed individually; only "all runners failed" is fatal. | Backend-specific (e.g. `claude login` for `claude-code`) |
| `database` | `.cupola/cupola.db` exists | `cupola init` |

## Operational Readiness

Optional / best-practice. `Warn` does not fail the command.

| Check | Pass criterion | On miss |
|-------|----------------|---------|
| `assets version` | Bundled-asset version == `.cupola/settings/.version` | Warn with `fix: cupola init --upgrade` |
| `assets` | Agent skill directory and `.cupola/settings/` populated | See criteria below: `fix: cupola init` when the skill / settings directory is **missing** (first-run not completed); `fix: cupola init --upgrade` when the directories exist but a Cupola-managed file inside them differs from the bundled bundle (drift). The `assets version` row above is the canonical drift surface; this row is the "missing" surface. |
| `agent:ready label` | Tracker has `agent:ready` label (info source: `Tracker::list_labels`) | Warn with `fix: cupola init` — Phase 3 of `init` creates the label idempotently |
| `weight labels` | Tracker has `weight:light` and `weight:heavy` (note: `weight:medium` is optional, equivalent to no label; info source: `Tracker::list_labels`) | Warn with `fix: cupola init` — Phase 3 of `init` creates both labels idempotently |

## Content-aware fix hints

The `config` row distinguishes three failure modes and emits a different fix hint for each so an operator who has already run `init` is not told to re-run it pointlessly:

| Underlying error | Verb | Fix hint |
|------------------|------|----------|
| File not found (`ConfigError::NotFound`) | `❌ config  .cupola/cupola.toml not found` | `cupola init` — the bootstrap step has not run yet. |
| Validation failed (e.g. blank `tracker.owner`) (`ConfigError::Invalid { message }`) | `❌ config  required field missing: tracker.owner` | `cupola init` (re-runs Phase 2 prompts) — the bootstrap ran but the operator skipped or aborted the interactive configuration step. |
| TOML parse failed (`ConfigError::Parse`) | `❌ config  parse error at line N: <detail>` | `edit .cupola/cupola.toml: fix the TOML syntax error at line N` — Cupola will not silently rewrite hand-edited content. |

The label rows (`agent:ready label`, `weight labels`) collapse to the same `fix: cupola init` hint regardless of whether the underlying failure is "tracker not configured yet" (Phase 2 has not run) or "tracker is configured but the labels are missing" (Phase 3 has not run): in both cases the next step is `cupola init`, which Phase 2 + Phase 3 idempotently re-resolve. The "GitHub-specific `gh label create`" workaround the row used to advertise pre-#235 is replaced by the canonical init flow.

## Output format

```
$ cupola doctor
Start Readiness
  ✅ config         .cupola/cupola.toml loaded
  ✅ git            git version 2.47.0
  ✅ tracker token  github (authenticated as kyuki3rain)
  ✅ agent runners  1/1 healthy (primary)
  ✅ database       .cupola/cupola.db exists

Operational Readiness
  ✅ assets version  <version>
  ✅ assets          commands and settings found
  ✅ agent:ready label   found
  ✅ weight labels       light, heavy found
```

`<version>` is rendered literally as the value of `BUNDLED_VERSION`
(`src/application/init/assets.rs`), which is the source of truth — the
example uses a placeholder so the doc does not need to be touched on
every bundle bump.

Symbols:

- `✅` OK
- `⚠️` Warn (Operational only; non-fatal)
- `❌` Fail (Start Readiness only; fatal)

## Examples of fix hints

```
⚠️ assets version  <installed> → <bundled> available
   fix: cupola init --upgrade

❌ tracker token  not authenticated
   fix: gh auth login --scopes repo

❌ config           required field missing: tracker.owner
   fix: cupola init

❌ config           parse error at line 7: expected newline
   fix: edit .cupola/cupola.toml: fix the TOML syntax error at line 7

⚠️ agent:ready label  missing
   fix: cupola init
```

## Known caveats

- The `tracker token` check verifies basic authentication, not every write scope in detail. A token without `issues:write` will pass `doctor` but `CloseIssue` will fail at runtime; Cupola logs and retries that idempotent close later.
- `assets version` is a literal string compare against the bundled asset version, not a semver compatibility check.

## See also

- [start.md](./start.md), [init.md](./init.md) — `init` is the single command that takes a fresh repo from zero to `doctor` green.
- [../architecture/tracker.md](../architecture/tracker.md), [../architecture/agent-runner.md](../architecture/agent-runner.md)
