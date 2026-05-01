# `cupola stop`

Stop a running Cupola daemon (or foreground instance) using the PID file.

Authoritative for: R-CMD.3.

## Usage

```
cupola stop
```

No options. The PID file path is fixed at `.cupola/cupola.pid`.

## Procedure

1. Read `.cupola/cupola.pid`.
2. If absent: print `cupola is not running` and exit 0.
3. If file present but PID invalid (parse error): delete the file, print error, exit 1.
4. If PID is dead (process not present): treat as stale, delete the file, print `cleaned up stale PID file`, exit 0.
5. If PID is alive: send SIGTERM.
6. Poll every 500ms for the process to exit. Up to 30 seconds.
7. If still alive after 30s: send SIGKILL, print `force killed cupola (pid=...)`.
8. Once the process is gone (gracefully or forced): delete the PID file. Exit 0.

## Output

| Outcome | Output |
|---------|--------|
| Daemon not running | `cupola is not running` |
| Stale PID file cleaned | `cleaned up stale PID file` |
| Graceful exit | `stopped cupola (pid=12345)` |
| Forced kill after timeout | `force killed cupola (pid=12345)` |

## Notes

- `stop` is the preferred way to terminate the daemon. The internal graceful-shutdown handler (see [start.md](./start.md)) cleans up running spawns and writes their final states to DB. `kill -9` does not.
- `stop` works for both foreground and daemon-mode instances; the PID file format is the same.
- After a clean stop, `cupola status` prints `Process: not running`.
- After a forced stop with `kill -9` directly (bypassing this command), the next `cupola start` runs orphan recovery to flip in-flight ProcessRuns to `Failed`.

## See also

- [start.md](./start.md)
- [status.md](./status.md)
