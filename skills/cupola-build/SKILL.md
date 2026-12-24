---
name: cupola-build
description: The finish stage of Cupola - writes tests first from the settled behavior, builds the real thing without looking at the prototype's code, and gives it to a person to touch. Use when cupola says the epic is at the finish stage.
argument-hint: "[epic]"
---

# Build the real thing

If `cupola` is not found, run every command as `npx cupola`. Write what people read, the brief and the chat included, in the `language` of `.cupola/config.yaml` (English when it is not set).

It is built from the scenarios, the settled behavior (`.ael/` and `.quintael/testcases/`) and what `cupola status` prints under "To be done at this stage". Work in `.cupola/worktrees/<name>/` (branch `epic/<name>`).

**Do not read the prototype's code**: its rough construction would pull you along. For looks and feel, run the prototype with `cupola try` (in its own worktree) and match what you see.

## 1. Write the tests first

- If there are test cases, write the adapter that plays them on the product as one of the product's tests (in the skill quintael, the part about running them on the product). It runs when `.cupola/config.yaml` says so, such as `test: npm test`. That is only run at the root of the worktree (the product is not up and PORT is not given), so the test starts the product itself where it needs to.
- If the product has no test setup, start with the smallest one (such as `node --test`). Always write the tools you use into `package.json` or its like: something that merely happens to be installed here fails elsewhere.
- **Make an ordinary test of each question a person answered, even if there are test cases.** Use the scene in the question as its steps. The test cases do not necessarily pass through that scene.
- Requirements the test cases cannot guard (wording, calculation, lengths of time) also become ordinary tests, one by one from the text in AEL.
- Give each test a timeout (such as `node --test --test-timeout=60000`). They run at every `cupola wait`, so one that hangs keeps people waiting too.
- Run `cupola test` and commit only after seeing it **fail for the right reason**. A test that passes before anything is built may check nothing: look at it again.
- If a test that was there before fails because of something a person consented to, change it to match. If they did not, do not change it: go back and ask, as below.

## 2. Design and build

Settle in a few lines how data is held, how responsibilities are split and which files you touch. Follow the project's rules (CLAUDE.md, or else the code around it).

- Build until all of `cupola test` passes. Do not hard-code values from the examples, and do not loosen a test to pass it.
- Do not add abstractions for cases that will not happen, or rework unrelated parts.
- Once it passes, put the construction right: look for duplication, long functions, names, mixed responsibilities, and tidy while it keeps passing.

If something cannot be built or turns out not to be settled, do not decide it on your own. Go back to the behavior stage with `cupola reopen -c "reason"` and work it out with cupola-behavior.

## 3. Check it

- **Check that the tests notice.** Choose 2 or 3 promises that matter (first the ones from questions people answered), break the product on purpose, see `cupola test` fail, and undo it. If it does not fail, add a test. Once you see it fail you may stop it without waiting for the end.
- Have another agent review it, given only the AEL, the scenarios and the diff. It looks for design mistakes, promises left out and leftovers of temporary work. Do not act on matters of taste. If you cannot use one, review it yourself and say so in the report.
- Stand it up with `cupola try` and go through the scenarios yourself.

## 4. Offer it

Bring "What the AI decided" in the brief up to date, and remove from "To settle later" what has been settled. Add promises that people cannot notice by touching, one line each, under a heading "Promises you cannot see by touching".

```sh
git add -A && git commit -m "…"   # word it as the repository does
cupola wait
```

`wait` offers the version after making sure that the behavior is as it was settled, that every test passes and that the base branch is merged in. While waiting, do as in cupola-prototype (run `cupola try <epic>` once `wait` is waiting for the agreement, tell people how to touch it and the line to agree with, and record a reply in the conversation word for word).

If merging in the base branch brings another epic's promises, settle again with `cupola reopen` → `cupola settle --keeps`.

`wait` goes on after the agreement, until a person gives the word. When the epic is merged this worktree goes away, so go on at the root of the repository. **Run `cupola merge` only when a person says so.** When words arrive, **cupola-sort**.

## Report

In a few lines: what was built, the promises you checked by breaking them, and what still worries you.
