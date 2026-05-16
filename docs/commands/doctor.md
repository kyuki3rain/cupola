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

| Check | Pass criterion |
|-------|----------------|
| `config` | `.cupola/cupola.toml` present and `Config::validate()` passes |
| `git` | `git --version` succeeds |
| `tracker token` | Tracker adapter's `probe()` succeeds (e.g. for GitHub: `gh auth token` returns a token AND the token authenticates) |
| `agent runners` | At least one configured AgentRunner `probe()` succeeds. Failed runners are listed individually; only "all runners failed" is fatal. |
| `database` | `.cupola/cupola.db` exists |

## Operational Readiness

Optional / best-practice. `Warn` does not fail the command.

| Check | Pass criterion | On miss |
|-------|----------------|---------|
| `assets version` | Bundled-asset version == `.cupola/settings/.version` | Warn with `fix: cupola init --upgrade` |
| `assets` | Agent skill directory and `.cupola/settings/` populated | Warn |
| `agent:ready label` | Tracker has `agent:ready` label (info source: `Tracker::list_labels`) | Warn with `fix:` hint |
| `weight labels` | Tracker has `weight:light` and `weight:heavy` (note: `weight:medium` is optional, equivalent to no label; info source: `Tracker::list_labels`) | Warn |

## Output format

```
$ cupola doctor
Start Readiness
  ✅ config         .cupola/cupola.toml loaded
  ✅ git            git version 2.47.0
  ✅ tracker token  github (authenticated as kyuki3rain)
  ✅ agent runners  1/1 healthy (claude-code-primary)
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
```

## Known caveats

- The `tracker token` check verifies basic authentication, not every write scope in detail. A token without `issues:write` will pass `doctor` but `CloseIssue` will fail at runtime; Cupola logs and retries that idempotent close later.
- `assets version` is a literal string compare against the bundled asset version, not a semver compatibility check.

## See also

- [start.md](./start.md), [init.md](./init.md)
- [../architecture/tracker.md](../architecture/tracker.md), [../architecture/agent-runner.md](../architecture/agent-runner.md)
