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
| `steering` | At least one visible file in `.cupola/steering/` | Warn |
| `agent:ready label` | Tracker has `agent:ready` label | Warn with `fix:` hint |
| `weight labels` | Tracker has `weight:light` and `weight:heavy` (note: `weight:medium` is optional, equivalent to no label) | Warn |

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
  ✅ assets version  v1.2.0
  ✅ assets          commands and settings found
  ✅ steering        3 file(s) found
  ✅ agent:ready label   found
  ✅ weight labels       light, heavy found
```

Symbols:

- `✅` OK
- `⚠️` Warn (Operational only; non-fatal)
- `❌` Fail (Start Readiness only; fatal)

## Examples of fix hints

```
⚠️ assets version  v1.0.0 → v1.2.0 available
   fix: cupola init --upgrade

❌ tracker token  not authenticated
   fix: gh auth login --scopes repo
```

## Known caveats

- The `tracker token` check does **not** verify scopes/permissions in detail. A token without `issues:write` will pass `doctor` but `CloseIssue` will fail at runtime, leaving issues stuck in `Completed` (with a Cupola-attempted close that never succeeds; the issue stays open on the tracker but Cupola continues retrying idempotently). This is logged but not surfaced.
- The `tracker token` check verifies basic authentication, not every write scope in detail.
- `assets version` is a literal string compare against the bundled asset version, not a semver compatibility check.

## See also

- [start.md](./start.md), [init.md](./init.md)
- [../architecture/tracker.md](../architecture/tracker.md), [../architecture/agent-runner.md](../architecture/agent-runner.md)
