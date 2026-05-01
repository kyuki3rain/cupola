---
name: TDD Task
about: A focused implementation issue sized for one PR and one primary test story
title: ""
labels: ""
assignees: ""
---

## Summary

<!-- One or two sentences: what behavior will exist when this issue is done? -->

## Goal

<!-- Copy the concrete goal from docs/tasks.md and refine only if needed. -->

## Scope

- Implement only the behavior needed for this task.
- Prefer the smallest vertical slice that makes the primary test pass.
- Keep unrelated refactors out of this issue.

## Out of Scope

- Follow-up polish that does not change this issue's primary behavior.
- Neighboring tasks from the same slice unless required to make the main test pass.

## Primary Verification

- Type: `Unit | Integration | Adapter | E2E`
- First failing test:
- Expected green condition:

## Acceptance Criteria

- [ ] The first failing test is added before implementation.
- [ ] The task's primary behavior is implemented with the smallest viable change.
- [ ] The primary verification path passes locally.
- [ ] Any new behavior is covered by the tests introduced in this issue.
- [ ] The implementation stays within this issue's stated scope.

## References

- `docs/build-plan.md`
- `docs/tasks.md`
- Relevant architecture docs:

## Optional Notes

<!-- Use for implementation hints, external API caveats, or prose references to cupola-old patterns. -->
