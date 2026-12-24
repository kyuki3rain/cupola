---
name: cupola-epic
description: Starts an epic from a Cupola case (what a person wants, written down) by writing how it is used as scenarios. Use when told to make the epic of case N, or when taking up the first case in the queue.
argument-hint: "[case number]"
---

# Start an epic

If `cupola` is not found, run every command as `npx cupola`. Write what people read, the scenarios, examples and brief included, in the `language` of `.cupola/config.yaml` (English when it is not set).

An epic goes through three agreements: **the use cases** (is this what is wanted?) → **the behavior** (what must hold at all times?) → **the finish** (is the real thing right?). This is the way into the first: it turns the words of the case into a few scenarios that can be touched and checked.

Do not settle fine rules or edge cases yet. If the wrong thing is being made, all of that is wasted, so the second agreement settles them. Note the ones you see in the brief.

## Argument

The number of the case (optional; in GitHub mode, of the Issue). Without it, go down the queue and take the first case that has no epic yet (local mode: `.cupola/queue.md`; GitHub mode: the board; whether it has one: `git branch -a --list "*epic/<number>-*"`). Ask only when that does not settle it.

## Steps

### 1. Read the case

Only the words of the case count. Read until you can say in one sentence why it is wanted. If you feel like adding something the words do not have, that is outside this case. If it is too large, narrow it to the smallest form that satisfies the words.

Ask the person beforehand only where the experience would differ widely and asking is quicker than building and showing (2 questions at most, with choices and the one you recommend).

### 2. Take the branch

```sh
cupola epic <case number> <short name>     # such as: cupola epic 3 todo-filter
```

Exit code 3 means another session has it already: stop and report. Otherwise work in the worktree it prints (branch `prototype/<epic>`).

### 3. Write the scenarios

In `.cupola/epics/<epic>/scenarios.md`, write 1 to 4 flows of a person using it. Every part of what the case says is checked by one of them. Requirements that are fixed from outside (law, the shape of another system) go below them as sentences.

```markdown
1. Complete a task that was added
   - post-todos/add: add milk
   - patch-todo/complete: complete milk
```

A step is `<entrance>/<name>: <example name>` and points at an example in `.cupola/behaviors/<entrance>/<name>.yaml`. How to write one is in [step-format.md](step-format.md).

- The steps of a scenario run in order on one running product. State such as "the second one gets number 2" is made by the steps before.
- Use realistic values ("milk", "2026-12-19"). If the time or something random shows in the result, make it something that can be passed in, and write it in the example.
- Do not add examples where the existing ones will do.

### 4. Seal it

Write `.cupola/epics/<epic>/brief.md`:

```markdown
# Brief

To touch it: after adding one, press the circle on its left.

<!-- cupola:decided -->
## What the AI decided

- Completed ones stay in the list, struck through.

## To settle later

- Adding the same name twice.
```

Keep the line `<!-- cupola:decided -->` as it is, whatever language the headings are in: Cupola looks for it. Write "To touch it" only when there is something one has to know (an answer, a value to try). "What the AI decided" is what the case does not say and touching shows; leave out choices nobody can see. "To settle later" is what you noticed but do not ask yet; the next stage uses it.

```sh
cupola test     # nothing is built yet, so it fails: see that "not there yet" is the only reason
cupola epic
```

Go on with **cupola-prototype**.

## Report

Briefly: the epic's name, the scenarios, and what you asked beforehand.
