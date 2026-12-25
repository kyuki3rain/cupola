---
name: cupola-build
description: The finish stage of Cupola - writes tests first from the settled behavior, builds the real thing, compares it with the prototype and gives it to a person to touch. Use when cupola says the epic is at the finish stage.
argument-hint: "[epic]"
---

# Build the real thing

If `cupola` is not found, run every command as `npx cupola`. Write what people read, the brief and the chat included, in the `language` of `.cupola/config.yaml` (English when it is not set).

It is built from `scenarios.md`, the settled behavior (`.ael/`, `.quintael/testcases/`) and what `cupola status` prints under "To be done at this stage". Work in `.cupola/worktrees/<name>/` (branch `epic/<name>`).

**The running prototype is the example for looks and feel; its code is not read.** People speak of what is wrong and not of what they liked, so what they liked is only there. Whoever wrote the prototype knows its code: hand steps 1 and 2 to another agent that has not seen it, with this skill and the worktree. Only where a feel cannot be matched from outside, look at that part.

## 1. Write the tests first

They are the product's own tests, in its language, its tools and its style; without any, set up the smallest with the person's OK. `test` in `.cupola/config.yaml` runs them all from the root of the worktree.

- **Acceptance tests:** one for each scenario, from end to end, as a person would use it. They stay, so that a later epic that breaks the scenario is noticed.
- **What is modelled:** an adapter that plays the test cases on the product (the skill quintael, on running them on the product). It only translates, operations into the product's and what the product shows into the model's state. It holds no judgment of its own on what should be: that would let a wrong product pass.
- **What is not modelled:** an ordinary test for each, from its text in AEL. List it in `verified_by` in place of the `impl.Gap`, then `quintael pin`. Where something must hold of a calculation, try it with many values, large ones and fractions too.
- Tests never send anything outside, and make time go on by themselves. Give each a time limit.

See them **fail for the right reason** before building (put in empty functions first, so that it is not only that nothing is there). A test that was there before and now fails is changed only if a person agreed to what changed; otherwise go back and ask.

## 2. Build

Follow the project's rules (CLAUDE.md, or else the code around it). Build test by test until all pass, then put the construction right while they keep passing. Do not hard-code values from the tests, loosen one, or add what no case needs.

If something turns out not to be settled and it changes the experience, do not decide it: `cupola reopen -c "reason"` and work it out with cupola-behavior. What is rare and easily undone goes into the brief instead. Only the ways to verify may be added after settling; Cupola stops when the behavior or a model changed.

## 3. Check it

- **Break the product on purpose** in 2 or 3 places that matter, first those people answered, and see a test fail each time. If none does, add one, or put the adapter right.
- **Compare it with the prototype.** Run both, go through the scenarios, and measure rather than guess: colors, spacing, sizes, how long things take, the output of commands. Put right what differs without a reason, and list the rest in the brief.
- Have another agent review it, given only the AEL, the scenarios and the diff: design mistakes, behavior left out, leftovers. Do not act on matters of taste.

## 4. Offer it

In the brief write, one line each: what differs from the prototype, which recommended requirements you changed, and what cannot be seen by touching. Commit, then `cupola wait`.

It offers the version once the behavior is as settled, every test passes and the base branch is merged in. While waiting do as in cupola-prototype: stand it up as `.cupola/run.md` says, tell the person where to touch it, what differs, and the line to agree with, and record their reply word for word. When the prototype was as good as the real thing and nothing differs, say just that.

If merging in the base brings another epic's behavior, settle again with `cupola reopen` → `cupola settle --keeps`.

After the agreement `wait` goes on until a person gives the word. **Run `cupola merge` only when a person says so**, and from the root of the repository, since this worktree goes away. When words arrive, **cupola-sort**.

## Report

In a few lines: what was built, what you broke on purpose and whether it was noticed, and what still worries you.
