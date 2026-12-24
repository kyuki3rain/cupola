---
name: cupola-behavior
description: The behavior stage of Cupola - from the agreed use cases, works out with Quintael the promises that hold at all times, asks people only where the experience would change, and settles them. Use when cupola says the epic is at the behavior stage.
argument-hint: "[epic]"
---

# Work out the behavior and settle it

If `cupola` is not found, run every command as `npx cupola`. Write what people read, the questions included, in the `language` of `.cupola/config.yaml` (English when it is not set). For `.ael/` and models, go by the skill **quintael**.

People agreed only to the flow of the scenarios. Here you work out what touching does not show: things happening in another order or at once, timeouts, retries, values at the edges. **Ask people only where the answer changes the experience.** If there is nothing like that, settle it without calling anyone.

Work in `.cupola/worktrees/<name>/` (branch `epic/<name>`). It holds only the documents, not the prototype's code. **Do not read the prototype's code** (running it to see is fine). Do not write product code yet either.

## 1. Decide whether to write it in Quintael

Write it if the case touches any of these: results that depend on what happened before, promises to keep, permissions, rules of calculation. If it only changes wording or looks, do not, and go to step 4. When in doubt, write it.

If you do, run `npx quintael init` in the worktree (safe to repeat; each worktree needs its tools). If there is no `.quintael/config.yml` yet, add `--language <language>` with the one of `.cupola/config.yaml`. `npx` works inside worktrees.

### When changing something that exists

- **If what you change has no model yet, first write down what it does today.** Apart from the epic, make a branch from the base branch with `git worktree add --no-track -b capture/<epic name> <repository>/.cupola/worktrees/<epic name>-capture origin/<base>` (such as `capture/3-todo-filter`; the local base branch when there is no origin), and follow the skill **quintael-capture** there (only for this do you read the product's code). Cover only the results this case changes. A wholly new feature does not need it.
- What was written down goes into the base branch before the change. Show it as a pull request in GitHub mode, in the conversation in local mode, and **it goes in only once a person accepts it**: in GitHub mode they merge the pull request; in local mode, once they have said yes, you merge it and push the base branch. Do not fix bugs a person finds in it; if they have nothing to do with this case, note them with **cupola-case**.
- Wait for that with `cupola wait` (exit code 2: run it again). It hears only the epic, so each time look at the reviews on that pull request yourself. Once it is in, remove that worktree, merge the base branch into the epic's branch, and come back here. In local mode merge with `git merge --no-ff` (a squash hides that it went in).
- **If there is a model, read `impl.Gap` first** (`quintael check` prints the reasons). If this change relies on a promise that is broken today, or makes the break worse, ask with `cupola ask` whether to fix it first.

## 2. Work it out

Follow the skill **quintael**. Give it the case, the scenarios, "To settle later" from the brief, what `cupola status` prints (what is to be done at this stage, questions and answers) and the `.ael/` there is.

**Before that, read the product's own tests too.** Some promises are only in a test and not in `.ael/` (such as "nothing is kept after a delete"). Treat one that conflicts with the case or a scenario as a promise made before, and ask about it together with the other questions, with `cupola ask --loosens`. When settling, add `--loosens` even if nothing in `.ael/` was rewritten.

Only the following is different inside Cupola.

- **Ask people with `cupola ask`**, not in the conversation.
- **Before loosening a promise** (removing or weakening a requirement or promise made before), get consent with `cupola ask "…" --loosens`. Write as a scene what is loosened and what can happen because of it. What the case or a person's words already asked to change needs no question: only what they may not have noticed does.
- **The adapter's test goes into the product's own tests** (the ones `test` in `.cupola/config.yaml` runs). `quintael check` looks only at requirements and models and does not run the product.
- **Search deep, run light.** Where the product runs through a screen, one test takes seconds, so start with `keep` around 10 and `test-steps` (how long one test is) around 10 in `.quintael/config.yml`. Do not shorten `max-steps` (how deep `check` searches): too shallow, and it misses gaps that only long sequences reach.
- **Scenes that matter are always covered.** `quintael generate` prints how many tests pass through each scene. If a scene settled by asking a person, or one that would hurt if it broke, has 0, raise the number as it tells you, or write an ordinary test for it at the next stage. Other scenes may have 0; say in the report that no test looks at them. List only scenes that matter in `observation`, not everything you can think of.
- The adapter is written at the next stage. Here you go as far as `check` → `pin` → `generate`. `cupola settle` makes the test cases anew and stops if they differ.

## 3. Ask

```sh
cupola ask "A holds the last item, 15 minutes pass, and B orders it. What happens when A, whose screen is still open, presses Pay?" \
  --option "Refuse (recommended: it keeps the promise to B)" \
  --option "Accept if there is other stock"
cupola wait
```

- Write what happens, not the words of the model. Give the choices, the one you recommend, and why.
- Put as many questions as you can at once, then `cupola wait`. Show people the questions in the conversation too.
- What makes no difference to the people using it, decide without asking and keep as a `Decision` in AEL. Details that touching shows go under "What the AI decided" in the brief. Empty "To settle later" as you go: what is settled moves to "What the AI decided" or into the requirements.
- Withdraw a question no longer needed: `cupola withdraw <number> -c "reason"`.
- When people answer in the conversation, record their exact words with `cupola answer <number> "…"` (for a question of loosening, `--yes` or `--no`).

When answers arrive, `wait` ends. Sort them with **cupola-sort**, then go back to step 2.

If you find it cannot hold without changing a scenario, ask about that scene. If the answer says so, go back with `cupola sort use-case`.

## 4. Settle it

Commit, then:

```sh
cupola settle
```

- It stops if a requirement file settled before was rewritten. Look at each change with `git diff`; add `--keeps` if no promise is loosened, or `--loosens` if one is (after getting consent).
- Even if you only meant to reword it, one more condition makes it looser.

Go on with **cupola-build**.

## Report

The promises written (one line each, in plain words), what you asked and the answers, what the AI decided, and what was left out of the model.
