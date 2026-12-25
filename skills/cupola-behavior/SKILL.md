---
name: cupola-behavior
description: The behavior stage of Cupola - turns the agreed requirements into the behavior of the product with Quintael (AEL and models), asks people only about corner cases and changes to what the product does today, and settles it. Use when cupola says the epic is at the behavior stage.
argument-hint: "[epic]"
---

# Work out the behavior and settle it

If `cupola` is not found, run every command as `npx cupola`. Write what people read, the questions included, in the `language` of `.cupola/config.yaml` (English when it is not set). For `.ael/` and models, go by the skill **quintael**.

The requirements say what people want; they belong to this epic. The behavior says what the product does; it is in `.ael/`, one for the whole product, and goes on after the epic. Here you turn the one into the other, and find out before building whether it fits: what conflicts with what the product does today, and what touching did not show.

Work in `.cupola/worktrees/<name>/` (branch `epic/<name>`). It holds the documents, not the prototype's code. Do not write product code yet.

If the epic changes only looks nobody spoke of, there is nothing to write down: go to step 4.

## 1. Know what it does today

Run `npx quintael init` in the worktree (safe to repeat; add `--language <language>` if there is no `.quintael/config.yml` yet).

- **If what you change exists and has no model or requirement yet, write down first what it does today.** Make a branch from the base with `git worktree add --no-track -b capture/<epic name> <repository>/.cupola/worktrees/<epic name>-capture origin/<base>` (the local base branch without an origin) and follow **quintael-capture** there, for the results this epic changes only. It goes into the base branch before the change, and only once a person accepts it (ask together with the questions of step 3): a pull request they merge in GitHub mode; in local mode, on their yes, `git merge --no-ff` and push. Wait with `cupola wait`, and look at the reviews of that pull request yourself. Then remove that worktree and merge the base into the epic's branch. Bugs a person finds in it that have nothing to do with this case go into **cupola-case**.
- **Read `impl.Gap`** (`quintael check` prints them). If this change relies on something broken today, or makes it worse, ask whether to fix it first.
- Read the product's own tests: some behavior is only there. What conflicts with a requirement counts as settled before, as below.

## 2. Turn requirements into behavior

Give **quintael** `scenarios.md`, "To settle later" from the brief and what `cupola status` prints. Every requirement becomes behavior in `.ael/`, whether or not it can be modelled, split by component. Write the IDs behind each requirement in `scenarios.md`: one without an ID is left out. Read the new behavior against all of `.ael/`: `check` sees contradictions only in what is modelled.

How each is verified:

- **A model**, where the result depends on what happened before, or where something besides the formula itself must hold (the refunds never exceed the payment). For a calculation too, first ask what would hurt if it broke. Failures outside, two at once and retries go in as operations. See to it that every scenario can be gone through in the model.
- **An ordinary test**, for the rest: wording a person asked for, a formula, the shape of input. It is written at the next stage; until then write `impl.Gap` with that as the reason.
- What neither tells (speed, an outside service, moving existing data) and would hurt: try it out small now. For what differs each time, such as an AI's answer, write only what must always hold.

Go as far as `check` → `pin` → `generate`. Where the product runs through a screen, one test takes seconds: begin with `keep` and `test-steps` around 10, but do not shorten `max-steps`. The test cases are there to show that the code does what the model does, so every operation and each of its branches is passed at least once.

## 3. Ask

People are asked two things only: **corner cases whose answer changes the experience**, and **what the product does today that would change**. With neither, settle it without calling anyone. A requirement marked "must be answered" that still is not comes here too.

```sh
cupola ask "A holds the last item, 15 minutes pass, and B orders it. What happens when A, whose screen is still open, presses Pay?" \
  --option "Refuse (recommended: it keeps the promise to B)" \
  --option "Accept if there is other stock"
cupola wait
```

- Write what happens, not the words of the model. Give the choices and the one you recommend, with why. Ask as many at once as you can, in the conversation too.
- **Loosening** what was settled before takes consent, once. If it is just what the person asked for (in the case, in words on the prototype, by an answer to a question), do not ask again: give those words when you settle. Ask with `cupola ask "…" --loosens`, as a scene of before and after, only when they do not know of it: nobody asked for it, or what they asked for turns out to reach further.
- What makes no difference to people, decide yourself, and keep it as a `Decision` in AEL.
- Withdraw a question no longer needed: `cupola withdraw <number> -c "reason"`. Record answers given in the conversation word for word with `cupola answer <number> "…"` (`--yes` or `--no` for loosening).

When `wait` ends, sort the answers with **cupola-sort**, put them into `scenarios.md` as requirements of **the person**, and go back to step 2. If it cannot hold without changing a scenario, ask about that scene, and go back with `cupola sort use-case` if the answer says so.

## 4. Settle it

Commit, then `cupola settle`. It stops if something settled before was rewritten: look at each with `git diff`, and add `--keeps` if none is loosened, `--loosens` if one is (with `-c "<their words>"` when they asked for just that). One more condition makes it looser, even if you only meant to reword it.

Go on with **cupola-build**.

## Report

The new behavior and what changed of the old (one line each, in plain words), what you asked and the answers, and what is left for ordinary tests.
