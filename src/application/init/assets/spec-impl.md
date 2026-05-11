---
description: Execute spec tasks for a Cupola-managed feature using TDD
allowed-tools: Bash, Read, Write, Edit, MultiEdit, Grep, Glob, LS, WebFetch, WebSearch
argument-hint: <spec-id> [task-numbers]
---

# Implementation Task Executor

<background_information>
- **Mission**: Execute the implementation tasks for a Cupola-managed feature using Test-Driven Development against the approved specification.
- **Inputs**: `.cupola/specs/$1/{spec.json,requirements.md,design.md,tasks.md}` already committed in the worktree. The fix loop owns its own inputs (`review_threads.json`, `ci_errors.txt`); this skill does not consume them.
- **Success criteria**:
  - All tests written before the corresponding implementation code.
  - All tests pass — new and existing — with no regressions.
  - Tasks marked complete in `tasks.md`.
  - Implementation aligns with `design.md` and `requirements.md`.
</background_information>

<instructions>
## Core task

Execute implementation tasks for feature **$1** using Test-Driven Development.

## Execution steps

### Step 1: Load context

Read every artifact for the spec and the steering directory:

- `.cupola/specs/$1/spec.json`, `requirements.md`, `design.md`, `tasks.md`.
- Every file under `.cupola/steering/` if present.

Validate that `ready_for_implementation: true` is set in `spec.json`. If not, stop and surface the gap — the design phase has not finished.

### Step 2: Select tasks

- If `$2` is provided, execute the listed task numbers (e.g. `1.1` or `1,2,3`).
- Otherwise, execute every pending task (unchecked `- [ ]` in `tasks.md`).

### Step 3: Execute with TDD

For each selected task:

1. **RED — write a failing test** for the next small slice.
2. **GREEN — write the minimal code** required to make the test pass.
3. **REFACTOR — clean up** structure and remove duplication while keeping the suite green.
4. **VERIFY — run the full local suite** to confirm there are no regressions.
5. **MARK COMPLETE** — flip the checkbox from `- [ ]` to `- [x]` in `tasks.md`.

## Critical constraints

- **TDD mandatory**: Tests are written before implementation code.
- **Task scope**: Implement only what the selected task requires.
- **Test coverage**: Every new code path is covered by tests.
- **No regressions**: All previously passing tests continue to pass.
- **Design alignment**: Implementation follows `design.md`.
</instructions>

## Tool guidance

- **Read first**: Load all context before writing any code.
- **Test first**: Always write the failing test before the implementation.
- **External docs**: Use `WebSearch` / `WebFetch` for library documentation when needed.

## Output description

Provide a brief summary in the language specified in `spec.json`:

1. **Tasks executed**: task numbers and test results.
2. **Status**: completed tasks marked in `tasks.md`, remaining task count.

Format: concise (under 150 words).

## Safety and fallback

- **Not ready for implementation**: Stop and tell the operator to run `/cupola:spec-design $1` first.
- **Failing tests**: Stop the implementation, fix the failures, then continue.
- **Recommendation**: Clear conversation context between major tasks for fresh state.
