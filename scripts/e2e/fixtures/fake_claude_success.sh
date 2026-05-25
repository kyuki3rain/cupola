#!/usr/bin/env bash
# fake_claude_success.sh — PATH-shadowing `claude` shim that emits a
# clean `--output-format json` success envelope so the daemon's
# runner adapter can resolve the spawn against a fake agent.
#
# Sibling to:
#   - fake_claude_fail.sh   (exits 42, used by S08 retry exhaustion)
#   - fake_claude_slow.sh   (sleeps 120s, used by S12/S13 reap paths)
#
# Used by scenarios that need a clean spawn cycle without depending
# on the real Claude CLI's credentials. The harness drops this file
# into `.cupola/_e2e_bin/claude` and prepends that directory to PATH
# via `DaemonOpts::path_prefix`, mirroring the existing fake-fail
# wiring in `drive_issue_to_paused` (tests/e2e_lifecycle.rs).
#
# OUTPUT CONTRACT
# ---------------
# Emits exactly one JSON object on stdout matching the Claude CLI
# 2.x `result` envelope shape that
# `src/adapter/outbound/claude_code.rs::parse_result_event` parses:
#
#     {"type":"result","subtype":"success","is_error":false,
#      "session_id":"<unique>","result":"<stub text>"}
#
# - `type=result` is the canonical envelope key. The adapter scans
#   for this from the end of the rolling tail buffer.
# - `session_id` is unique per invocation so a follow-up spawn with
#   `SessionMode::Continue(session_id)` resolves cleanly.
# - `is_error=false` matches what a real successful Claude CLI run
#   emits. Resolve's non-zero-exit branch is driven by the process
#   exit status (`exit 0` below), not by this field — the adapter's
#   `translate_exit_status()` decides Code(0) vs Code(N>0) from the
#   OS-level status. The `is_error` field is consumed only by
#   `detect_rate_limit()`, and setting it false here is harmless
#   for a clean spawn.
# - `result` carries a short human-readable summary. The production
#   adapter parses this field per-skill (see "PARSER WIRING" below):
#   Design / Impl → `ParsedOutput::PrDraft`; DesignFix / ImplFix →
#   `ParsedOutput::ThreadReplies(vec![])` (the documented CI / conflict
#   -only shape per issue #244, because the stub carries no
#   `{"threads": [...]}` JSON fence); Steering → `ParsedOutput::Empty`.
#
# WORKTREE SIDE EFFECT
# --------------------
# After printing the envelope, the script also makes a trivial
# commit in the current worktree (the runner's `current_dir` is
# set to the issue's worktree path per `claude_code_runner.rs`).
# This is what lets the daemon's later `git push` + `gh pr create`
# post-processing succeed for Design/Impl skills — without a fresh
# commit, the design branch would be identical to base and GitHub
# would reject the PR creation.
#
# The commit is conditional: it only runs when the script appears
# to be inside a git worktree (presence of `.git`). Outside a
# worktree (e.g. when an integration test invokes the script
# directly without setting `cwd`) the side effect is suppressed
# so the script still functions as a pure-stdout JSON producer.
#
# PARSER WIRING — issues #213 and #244 landed
# -------------------------------------------
# The production claude_code adapter derives a typed `ParsedOutput`
# from the `result` envelope per-skill (see
# `src/adapter/outbound/claude_code.rs::parse_skill_output`):
# Design / Impl → `PrDraft` whose `pr_title` is the first non-empty
# line of `result` and `pr_body` is the trimmed full text; DesignFix
# / ImplFix → `ThreadReplies` extracted from a fenced ```json``` block
# in the text (#244 split — this shim's single-line stub carries no
# such block, so the fix arm yields `ThreadReplies(vec![])`, which
# `decide_*_fixing_succeeded` Row 8 advances cleanly through);
# Steering → `Empty`. Resolve therefore lands `Succeeded` for a
# clean envelope whose `result` text is a single non-empty line —
# which is what this shim emits below.
#
# Scenarios that previously SKIP'd on the parse-failure branch
# (S05 / S06 / S07 / S11 / S14 / S15) can now drive end-to-end
# against this shim by flipping their `prereqs::require_claude_cli()?`
# gate to the path-prefix path used by S08 (`drive_issue_to_paused`).

set -euo pipefail

# A unique session id per spawn keeps `Continue(session_id)` requests
# self-consistent and matches what a real Claude CLI run would emit.
# Use $$, RANDOM and the wallclock so a tight loop of spawns inside
# one second still produces distinct values.
session_id="fake-success-$$-${RANDOM}-$(date +%s)"

# Echo the envelope before doing any work so a Bash error inside
# the commit step (e.g. missing git, locked index) does not also
# block the JSON output the runner's tail scan is looking for.
printf '%s\n' "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"session_id\":\"${session_id}\",\"result\":\"fake_claude_success: synthesised stub output\"}"

# Determine if we're in a worktree we can commit into. The runner
# sets `current_dir` to the issue worktree, so PWD is the right
# place to check. `.git` may be a file (worktree) or a dir
# (primary repo) — both count.
if [ -e ".git" ]; then
    # The note file lives under `.cupola/outputs/` so it doesn't
    # collide with the agent's input bundle (`.cupola/inputs/`)
    # and is namespaced under a directory the daemon already owns.
    note_path=".cupola/outputs/fake-claude-${session_id}.md"
    mkdir -p "$(dirname "${note_path}")"
    {
        printf '# fake_claude_success — stub commit\n\n'
        printf 'Session: %s\n' "${session_id}"
        printf 'Generated: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
        printf '\nThis file is written by the E2E fake-claude shim so the daemon has\n'
        printf 'something to push when the post-processing PR-creation step runs.\n'
    } > "${note_path}"

    git add "${note_path}" >/dev/null 2>&1 || true
    # Pass the author/committer identity inline via `-c` rather than
    # writing it into the worktree's local config — a non-ephemeral
    # repo could already have a `user.email`/`user.name` set, and we
    # must not clobber it. `-c key=value` scopes the override to this
    # one git invocation only.
    #
    # `--allow-empty` keeps the script idempotent if a previous run
    # already staged the same content; `|| true` keeps a transient
    # commit failure (e.g. concurrent index lock from another agent)
    # from masking the JSON envelope above with a non-zero exit.
    git -c user.email="fake-claude@cupola.test" \
        -c user.name="fake-claude" \
        commit -m "fake_claude_success: ${session_id}" --allow-empty >/dev/null 2>&1 || true
fi

exit 0
