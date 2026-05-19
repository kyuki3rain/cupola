#!/usr/bin/env bash
# fake_claude_fail.sh — PATH-shadowing `claude` shim used by S08
# (retry exhaustion). Mirrors cupola-old/scripts/e2e/fake-claude-fail.sh.
#
# Prepend the parent directory of this script to PATH for the duration
# of the scenario; the daemon then resolves `claude` to this script
# instead of the real CLI, and every spawn run records as Failed.
#
# The exit code is intentionally non-zero so the runner records a
# Failed `process_runs` row (not Stale). 42 is arbitrary but distinct
# from the panic exit code (101) so log diffs make the source obvious.
set -euo pipefail
echo "fake_claude_fail: intentional failure for E2E test" >&2
exit 42
