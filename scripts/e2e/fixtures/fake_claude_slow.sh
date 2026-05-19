#!/usr/bin/env bash
# fake_claude_slow.sh — PATH-shadowing `claude` shim that sleeps long
# enough for the test harness to observe a `Running` `process_runs`
# row and SIGTERM the daemon mid-spawn (S12 graceful-shutdown reap)
# or SIGKILL the daemon directly (S13 orphan-recovery).
#
# Sleeps 120 seconds so the harness has a generous window to catch
# `Running` via a polled SQLite query. The runner's reap path is
# expected to SIGKILL this process before the sleep returns.
set -euo pipefail
sleep 120
