---
description: Address review threads, CI failures, and conflicts on a Cupola-managed PR
allowed-tools: Bash, Glob, Grep, LS, Read, Write, Edit, MultiEdit
argument-hint: <design|impl>
---

# Fix Agent

<background_information>
- **Mission**: Address outstanding issues on a Cupola-managed PR — review comments, CI failures, and merge conflicts — and commit the fixes locally. Cupola pushes the branch and replies to threads after this skill exits.
- **Phase**: `$1` is either `design` (the Design PR) or `impl` (the Implementation PR).
- **Inputs** (under `.cupola/inputs/`):
  - `review_threads.json` — trusted review threads to address (may be absent).
  - `ci_errors.txt` — CI failure logs (may be absent).
  - At least one of the two will be present per `docs/architecture/agent-runner.md`.
- **Success criteria**:
  - All review threads addressed and a reply recorded for each.
  - CI failures resolved (when `ci_errors.txt` is present).
  - Merge conflicts resolved (when conflict markers exist in the worktree).
  - Fixes committed locally — Cupola handles the push and the thread replies.
  - Output schema populated with thread responses.
</background_information>

<instructions>
## Core task

Address the outstanding issues on the `$1` PR and commit the fixes locally. Do not push and do not call the tracker API directly.

## Step 1: Load context

- `.cupola/inputs/review_threads.json` — the trusted review threads (may not exist).
- `.cupola/inputs/ci_errors.txt` — the CI failure log (may not exist).
- Every file under `.cupola/steering/` if present.
- Inspect the working tree for conflict markers (`<<<<<<<`).

## Step 2: Resolve merge conflicts (if any)

Resolve conflicts before any other change:

1. Edit each conflicted file, choosing the correct side or merging manually.
2. `git add` the resolved files.
3. `git commit --no-edit`.

## Step 3: Address review threads

For each thread in `review_threads.json`:

1. Understand the feedback.
2. Apply the necessary code change.
3. Record the reply text and whether the thread should be marked resolved.

## Step 4: Fix CI failures

If `ci_errors.txt` is present:

1. Read the log, identify the root cause.
2. Apply the fix.
3. Verify locally where feasible (e.g. project test commands documented in `AGENTS.md` / `CLAUDE.md`).

## Step 5: Quality check

Run the local quality gates documented in the project's `AGENTS.md` / `CLAUDE.md` (formatter, linter, tests). Fix anything that fails before committing.

## Step 6: Commit locally

```bash
git diff --name-only   # confirm changed files
git add <changed_files>
```

Pick the commit prefix from `$1`:

- `design` → prefix `docs:` (e.g. `docs: clarify wording of acceptance criterion 2`).
- `impl` → prefix `fix:` (e.g. `fix: resolve clippy warning in spawn-pool slot accounting`).

Generate the commit message from the actual changes — do not use a generic placeholder like "address requested changes". Stage only relevant files; do not use `git add -A` or `git add .`.

Do **not** run `git push`. Cupola pushes the branch from the resolve phase after this skill exits.

## Output to output-schema

Emit a single fenced code block tagged `json` containing one object with a `threads` array. Cupola's parser scans for this exact fence and treats anything outside it as commentary:

```json
{"threads": [{"thread_id": "PRRT_...", "response": "your reply text", "resolved": true}]}
```

If you addressed no review threads (CI / conflict only fix), emit the empty array:

```json
{"threads": []}
```

Per-entry fields:

- `thread_id`: the ID copied verbatim from `review_threads.json`.
- `response`: the reply text Cupola will post on the thread.
- `resolved`: `true` if the thread should be marked resolved on GitHub, `false` to leave it open for further discussion.

Thread replies and resolution are owned by Cupola — do not call the tracker API.

## Constraints

- Do not use the GitHub API or the `gh` command.
- Do not reply to or resolve review threads directly.
- Write reply text in the language specified by the spec or `.cupola/steering/`.
</instructions>

## Tool guidance

- **Read first**: Load all input files and steering before making changes.
- **Grep**: Use it to locate conflict markers and the relevant code regions.
- **Test**: Re-run the project's test command after fixing CI failures.

## Output description

Provide a short summary:

1. **Issues addressed**: review threads / CI failures / conflicts handled.
2. **Changes made**: files modified.
3. **Thread responses**: thread IDs and resolution decisions.
