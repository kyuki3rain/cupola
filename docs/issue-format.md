# Issue Format

This is the canonical GitHub issue format for Cupola v1 implementation work.

Each issue should be small enough to satisfy all of the following:

- one focused behavior
- one primary verification story
- one PR
- one clear done condition

Use this format for every implementation issue created from [tasks.md](./tasks.md).

## Body Template

```md
## Summary

<One or two sentences describing the user-visible or developer-visible behavior that will exist after this issue is done.>

## Goal

<Concrete goal copied from docs/tasks.md and refined only if needed.>

## Scope

- Implement only the behavior needed for this task.
- Prefer the smallest vertical slice that makes the primary test pass.
- Keep unrelated refactors out of this issue.

## Out of Scope

- Follow-up polish that does not change this issue's primary behavior.
- Neighboring tasks from the same slice unless required to make the main test pass.

## Primary Verification

- Type: `Unit | Integration | Adapter | E2E`
- First failing test: <name the first test you expect to write>
- Expected green condition: <what passing means for this issue>

## Acceptance Criteria

- [ ] The first failing test is added before implementation.
- [ ] The task's primary behavior is implemented with the smallest viable change.
- [ ] The primary verification path passes locally.
- [ ] Any new behavior is covered by the tests introduced in this issue.
- [ ] The implementation stays within this issue's stated scope.

## References

- `docs/build-plan.md`
- `docs/tasks.md`
- Relevant architecture docs: <list the few files this issue should care about>

## Optional Notes

<Use for implementation hints, external API caveats, or prose references to patterns from older code. Do not link local paths outside this repository.>
```

## Conventions

- Issue title format:
  - `<Task ID> <Short title>`
  - Example: `T3.4 Idle row tests`
- The task ID from `docs/tasks.md` is the stable identifier.
- If an issue depends on an earlier task, mention the dependency in `Optional Notes` instead of broadening the scope.
- If the main verification path requires a real external dependency, keep the issue but mark the verification type as `E2E`.

## Verification Types

- `Unit`
  - Pure function / value-object / row-table behavior.
- `Integration`
  - In-process test with real SQLite, temp filesystem, fake ports, or seeded repositories.
- `Adapter`
  - Concrete adapter test with mocked transport such as `wiremock`.
- `E2E`
  - Real external dependency or manual end-to-end verification.
