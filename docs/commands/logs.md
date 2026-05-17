# `cupola logs`

Tail the daemon's daily log file under `.cupola/logs/`.

Authoritative for: R-CMD.6, R-OB.2, R-OB.4.

## Usage

```sh
cupola logs [-f|--follow] [-n <N>]
```

| Option | Description | Default |
|--------|-------------|---------|
| `-f`, `--follow` | Follow appended log lines and switch to newer daily files after rotation | `false` |
| `-n <N>` | Number of trailing lines to print before exiting or beginning follow mode | `20` |

## Behavior

1. Resolve `.cupola/logs/`.
2. Find the latest `cupola.YYYY-MM-DD` file.
3. Without `--follow`, print the last `N` lines (default 20) and exit.
4. With `--follow`, print the last `N` lines first, then stream appended lines.
5. If midnight rotation creates a newer `cupola.YYYY-MM-DD`, reopen the newer file and continue following it.

`cupola logs` follows only the top-level daemon log files. It does **not** descend into `.cupola/logs/process-runs/`.

## Output

```text
$ cupola logs -f
2026-05-01T10:00:00.123456Z  INFO cupola::application::start: cupola start (daemon): polling loop entering polling_interval_secs=60
2026-05-01T10:00:01.654321Z  INFO cupola::application::cycle: cycle decided issue_number=42 current_state=DesignRunning next_state=DesignReviewWaiting
...
```

`cupola logs` prints log-file lines verbatim. The format above
(`<timestamp>  <LEVEL> <target>: <message> <fields...>`) is what the
default `tracing_subscriber::fmt` subscriber emits — the `target` is
the emitting Rust module path, included so an operator reading a log
file by hand can tell which use case produced the line.

## Errors

| Condition | Output | Exit |
|-----------|--------|------|
| `.cupola/logs/` missing | `logs directory not found; run cupola start first` | 1 |
| No `cupola.YYYY-MM-DD` file exists | `no log files found` | 1 |

## Notes

- Process-run stdout/stderr live under `.cupola/logs/process-runs/` and are inspected directly when needed.
- `--follow` is for daemon logs only; it is not a multi-file tail for process-run logs.

## See also

- [start.md](./start.md)
- [status.md](./status.md)
- [../requirements.md](../requirements.md)
