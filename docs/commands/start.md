# `cupola start`

Start the Cupola daemon: launch the polling loop that drives the state machine.

Authoritative for: R-CMD.2, R-NF.4 (graceful shutdown).

## Usage

```
cupola start [--foreground|-F] [--polling-interval-secs <N>] [--log-level <L>]
```

| Option | Description | Default |
|--------|-------------|---------|
| `-F`, `--foreground` | Run in the invoking process; do not detach | off (daemon by default) |
| `--polling-interval-secs <N>` | Override `cupola.toml` value | from config |
| `--log-level <L>` | One of `trace|debug|info|warn|error` | from config |
| `--daemon-child` | Internal flag, used by daemon respawn; hidden from help | n/a |

The default is **daemon mode**. Foreground is available for development and debugging (live stderr stream, easy Ctrl-C). For most users, `cupola logs -f` against the daemon's log file is the standard way to watch progress.

> **Implementation status (T7.9.e):** only `--foreground` is wired up today. Invoking `cupola start` without `--foreground` exits 1 with `daemon mode is not yet implemented; pass --foreground (T7.9.f)`. Daemon-mode detach (`fork`/`setsid`/stdio redirect) lands in T7.9.f and will make `cupola start` (no flag) the default invocation as documented above.

## Modes

### Daemon (default)

```
cupola start
```

Two-step:

1. The parent validates config, atomically creates `.cupola/cupola.pid` (O_CREAT|O_EXCL), then re-execs itself with `--daemon-child`.
2. The child calls `setsid()`, redirects stdin/stdout/stderr to `/dev/null`, overwrites the PID file with the final `pid + mode`, and runs the polling loop.

The parent exits immediately after spawning, printing the child PID.

### Foreground (`--foreground`)

```
cupola start --foreground
```

The invoking process runs the polling loop. Logs go to stderr and to the daily-rotated log file in `.cupola/logs/`. Ctrl-C triggers graceful shutdown. Useful during development; not the standard operating mode.

### PID file format

The PID file is two lines:

```
{pid}
{mode}     # "foreground" or "daemon"
```

`cupola status` reads the second line to display the start mode.

## Initialization sequence

On startup (foreground or daemon-child):

1. Load `.cupola/cupola.toml`. Apply CLI overrides. Run `Config::validate()`. Fail-fast on missing required fields.
2. Open `.cupola/cupola.db`. Fail if absent (suggest `cupola init`).
3. Apply idempotent schema migrations.
4. Resolve tracker token (e.g. `gh auth token` for GitHub). Build the `Tracker` adapter.
5. Probe every configured `AgentRunner`. Startup succeeds if at least one runner is healthy; unhealthy runners are logged and excluded from admission until they recover. If all runner probes fail, startup fails.
6. Initialize the spawn pool, logger, and signal handlers.
7. Run startup recovery: for every orphan `state=Running` ProcessRun, SIGKILL the recorded PID once if it is still live, then flip the row to `Failed` with `is_stale=true`, `error_message="orphaned at startup"`, and `pid=NULL`.
8. Begin the polling loop.

## Signal handling

| Signal | Action |
|--------|--------|
| SIGTERM | Initiate graceful shutdown |
| SIGINT (Ctrl-C) | Initiate graceful shutdown |
| SIGHUP | Initiate graceful shutdown (does **not** reload config) |

Graceful shutdown:

1. Stop accepting new polling cycles.
2. SIGTERM all in-flight spawn entries.
3. Wait up to 10 seconds. SIGKILL stragglers.
4. Run a final Resolve pass to record their final states in DB.
5. Exit. Best-effort removal of the PID file.

> Reloading `cupola.toml` requires a full daemon restart. SIGHUP is intentionally not a reload trigger to keep config-state coherence simple.

## Errors

| Condition | Behaviour |
|-----------|-----------|
| `.cupola/cupola.toml` invalid | Exit 1 with validation error |
| `.cupola/cupola.db` missing | Exit 1 suggesting `cupola init` |
| PID file exists and PID is alive | Exit 3 `cupola is already running (pid=...)` |
| PID file exists but PID is dead | Treat as stale, delete and proceed |
| All agent runner probes fail | Exit 1 |
| Tracker auth missing | Exit 1 |

## Output

Daemon (default):

```
$ cupola start
started cupola (pid=12345)
```

The daemon child writes only to log files, not stdout.

Foreground:

```
$ cupola start --foreground
2026-04-08T10:23:00Z INFO cupola starting
2026-04-08T10:23:00Z INFO polling cycle start
...
```

## Concurrency invariants

- At most one Cupola daemon per `.cupola/` (enforced by O_CREAT|O_EXCL on PID file).
- `cupola reset` requires the daemon stopped (PID file absent or stale).

## See also

- [stop.md](./stop.md)
- [status.md](./status.md)
- [../architecture/polling-loop.md](../architecture/polling-loop.md)
