#!/usr/bin/env bash
# fake_claude_conflict_resolver.sh — PATH-shadowing `claude` shim used
# by S20 (issue #259). Drives the full Design → Impl → ImplFix walk
# end-to-end without a real Claude credential, with extra behaviour
# beyond `fake_claude_success.sh`:
#
# - **Impl phase** writes a known file `feature.txt` in the worktree
#   so a competing commit on `origin/main` to the same path produces
#   a real merge conflict. The daemon's pre-spawn `fetch + merge`
#   (`src/application/cycle.rs::prepare_impl_fix_worktree`) then leaves
#   conflict markers in `feature.txt`, and the ImplFix invocation of
#   this shim resolves them.
# - **ImplFix conflict phase** detects the `<<<<<<<` markers, writes
#   a resolved blob, and commits — mirroring the resolve-then-commit
#   shape the real `impl-fix` skill follows (see
#   `src/application/init/assets/fix.md` Step 2).
# - **Design / DesignFix / other phases** fall back to an empty commit
#   so the post-processing push has something to publish, exactly the
#   way `fake_claude_success.sh` handles them.
#
# OUTPUT CONTRACT
# ---------------
# Identical to `fake_claude_success.sh:90`: a single canonical
# `result` envelope on stdout
# (`{"type":"result","subtype":"success","is_error":false,...}`). The
# session_id field is unique per invocation so a follow-up spawn with
# `SessionMode::Continue(session_id)` resolves cleanly.
#
# PHASE DETECTION
# ---------------
# - `feature.txt` exists AND has `<<<<<<<` conflict markers → resolve.
# - Worktree's current branch matches `cupola/*/main` and
#   `feature.txt` is absent → Impl phase: create `feature.txt` with a
#   deterministic blob, commit.
# - Anything else (Design phase, fallback) → empty commit so the post-
#   processing chain still has a tip to push.
#
# Phase detection via the checked-out branch name is intentional: the
# input bundle alone is ambiguous (DesignFix and the no-CI/no-conflict
# ImplFix both carry only `review_threads.json`), but the branch
# prefix `cupola/{feature}/{design,main}` is set by the production
# `CheckoutBranch` action exactly when Decide intends to land work on
# that side of the feature.

set -euo pipefail

session_id="fake-conflict-resolver-$$-${RANDOM}-$(date +%s)"

# Echo the envelope before doing any work so a Bash error inside the
# commit step (e.g. missing git, locked index) does not also block the
# JSON output the runner's tail scan is looking for. Same ordering as
# `fake_claude_success.sh`.
printf '%s\n' "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"session_id\":\"${session_id}\",\"result\":\"fake_claude_conflict_resolver: synthesised stub output\"}"

# Outside a worktree (e.g. integration test invoking the script
# directly) the side effect is suppressed so the script still
# functions as a pure-stdout JSON producer.
if [ ! -e ".git" ]; then
    exit 0
fi

git_id_args=(-c user.email="fake-claude@cupola.test" -c user.name="fake-claude")
current_branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")

# Path 1: conflict resolution. The pre-spawn fetch+merge has left
# `<<<<<<<` markers in `feature.txt`. Pick a deterministic resolved
# blob, stage everything (the merge-in-progress also has the conflict
# index entries), and commit to finalise the merge.
if [ -f "feature.txt" ] && grep -q '^<<<<<<<' feature.txt; then
    cat > feature.txt <<EOF
RESOLVED_BY_FAKE_CLAUDE_CONFLICT_RESOLVER
session: ${session_id}
EOF
    git add feature.txt >/dev/null 2>&1 || true
    # `git commit` with the merge in progress finalises it; if the
    # merge was already aborted (unlikely under the production
    # prepare_impl_fix_worktree path) the `--allow-empty` keeps the
    # script idempotent. `|| true` keeps a transient commit failure
    # from masking the JSON envelope above with a non-zero exit.
    git "${git_id_args[@]}" \
        commit -m "fake_claude_conflict_resolver: resolved conflict ${session_id}" \
        --allow-empty >/dev/null 2>&1 || true
    # Push the resolution back to origin so the daemon's next observe
    # cycle sees a `mergeable=MERGEABLE` PR. The production
    # `decide_impl_fixing_succeeded` slice only emits
    # `PostProcessingAction::Push` when the run carries pending review-
    # thread replies (see `src/domain/decide.rs::build_push_and_reply_chain`);
    # a conflict-only ImplFix run has no replies, so without this push
    # the resolution would stay local and the impl PR would remain
    # `CONFLICTING` for the rest of the scenario, deadlocking S20's
    # mergeable-flip wait. The push is the shim's responsibility — fix
    # skills are normally told not to push (`fix.md:78`), but the
    # production push-after-resolve gap for conflict-only fixes is a
    # separate concern from what S20 covers (the pre-spawn fetch+merge
    # and `conflict_info.txt` materialisation). The merge commit is
    # a fast-forward over the previous remote tip (the impl agent's
    # last commit) plus the merged origin/main, so a non-force push
    # succeeds.
    if [ -n "${current_branch}" ]; then
        git push origin "${current_branch}" >/dev/null 2>&1 || true
    fi
    exit 0
fi

# Path 2: Impl phase. The worktree is on `cupola/*/main` and
# `feature.txt` is absent. Write a known blob the test can later
# overwrite on `origin/main` to force a real merge conflict.
if [[ "${current_branch}" == cupola/*/main ]] && [ ! -f "feature.txt" ]; then
    printf '%s\n' "IMPL_VERSION_FROM_FAKE_CLAUDE" > feature.txt
    git add feature.txt >/dev/null 2>&1 || true
    git "${git_id_args[@]}" \
        commit -m "fake_claude_conflict_resolver: impl ${session_id}" \
        >/dev/null 2>&1 || true
    exit 0
fi

# Path 3: Design phase / fallback. Drop a note file the daemon's
# post-processing can push so the design branch carries at least one
# commit beyond base. Mirrors the `.cupola/outputs/...` shape used by
# `fake_claude_success.sh` so any downstream tooling looking for that
# directory keeps finding artefacts.
note_path=".cupola/outputs/fake-claude-${session_id}.md"
mkdir -p "$(dirname "${note_path}")"
{
    printf '# fake_claude_conflict_resolver — stub commit\n\n'
    printf 'Session: %s\n' "${session_id}"
    printf 'Branch: %s\n' "${current_branch}"
} > "${note_path}"

git add "${note_path}" >/dev/null 2>&1 || true
git "${git_id_args[@]}" \
    commit -m "fake_claude_conflict_resolver: ${session_id}" \
    --allow-empty >/dev/null 2>&1 || true

exit 0
