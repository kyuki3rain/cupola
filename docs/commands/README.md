# Commands

Cupola v1 exposes lifecycle commands only. Per-phase manual commands are deferred to v2.

| File | Command | Family | Status |
|------|---------|--------|--------|
| [start.md](./start.md) | `cupola start` | lifecycle | port |
| [stop.md](./stop.md) | `cupola stop` | lifecycle | port |
| [status.md](./status.md) | `cupola status` | lifecycle | port (Paused/Closed split) |
| [init.md](./init.md) | `cupola init` | lifecycle | port |
| [doctor.md](./doctor.md) | `cupola doctor` | lifecycle | port |
| [logs.md](./logs.md) | `cupola logs` | lifecycle | port |
| [reset.md](./reset.md) | `cupola reset` | lifecycle | **new** |

## Filesystem layout

All paths under `.cupola/`:

```
.cupola/
  cupola.toml           ← committed, user-editable
  cupola.db             ← ignored; created by `cupola init`
  cupola.pid            ← ignored; managed by start/stop
  .gitignore            ← committed
  specs/                ← committed; design artifacts
  steering/             ← committed; project-wide context
  settings/             ← committed; agent skill assets
  logs/                 ← ignored
  worktrees/            ← ignored
```

See [../architecture/data-model.md](../architecture/data-model.md) for the full filesystem contract.

## Common conventions

- All commands respect `cupola.toml` from the current directory upward (search for `.cupola/`).
- All commands honour `--log-level <trace|debug|info|warn|error>` to override config for the invocation only.
- Out-of-cycle write commands (`reset`) require the daemon to be stopped (`.cupola/cupola.pid` absent or stale).

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | User-actionable error (config, missing prereq, invalid arg) |
| 2 | Internal error (panic-equivalent, bug) |
| 3 | Concurrency precondition unmet (e.g. daemon running for a stop-required command) |

## See also

- [../requirements.md](../requirements.md) — full requirement list.
- [../architecture/](../architecture/) — internal architecture.
