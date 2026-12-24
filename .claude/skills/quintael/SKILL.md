---
name: quintael
description: Turn requirements into AEL and Quint, look for what breaks them, and make test cases (ITF) that an implementation in any language can play. Use when requirements have been decided or have changed, when asked to settle something with Quintael, or when quintael check fails.
---

# Quintael

Put decided requirements into a form that can be checked. Never fill in what the requirements leave open to suit yourself: ask a person. If the feature already runs but has neither requirements nor a model, first write down how it behaves today with the skill quintael-capture.

If there is no `.quintael/config.yml`, run `quintael init` first. If `quintael` is not found, run every command as `npx quintael`.

## Languages

Two settings in `.quintael/config.yml` say what to write in. Both are `en` if left out.

| What | Language |
|---|---|
| What you say to a person: questions, explanations, reports, and commit messages and pull requests unless the repository has its own way | `language` |
| Requirements in `.ael/`: `title`, `statement`, `description`, `rationale`, the reason of an `impl.Gap` | `ael-language` |
| Quint models: names and comments | always English |

- If a file in `.ael/` is already written in another language, go on in that one. Do not mix two in a file.
- A person approves the requirements. If they are written in another language than `language`, explain in `language` what each says when you show them.
- Use everyday words of that language. Do not carry over the wording of these skills.

## Steps

1. **quintael-ael**: write the requirements in AEL
2. **quintael-quint**: model in Quint the ones that depend on state or order, and compare the model with AEL. If there are none, stop after 1
3. `quintael check`: looks for ways to break what must always hold. If it finds one, see "When something breaks" below ("Not pinned yet" goes away in 4)
4. `quintael pin`: run it once "Not pinned yet" is all that is left and it lists only what was meant to change. It records that this is what was decided; all it does is run `ael pin`. It records nothing while something is broken
5. `quintael generate`: makes the test cases, in place of those it made before
   - If a scene is in 0 tests, nothing will notice when that scene breaks. Raise what the message says
6. If there is a product, have its own tests play the test cases (see "Playing them on the product")
7. Show it to a person, who approves it by a commit or a review

It goes the same way when requirements change. Do not remove pins first.

## When something breaks

| What you found | What to do |
|---|---|
| The requirements are clear, and the model is wrong | Go back to 2 and fix it. Do not ask |
| It follows the requirements and still breaks what must hold | **Ask a person**, and go back to 1 with the answer |
| The requirements say nothing, and users would notice the difference | **Ask a person**, and go back to 1 with the answer |
| The requirements say nothing, and users would not notice | Decide, record it as a `Decision` in AEL, and go back to 1 |
| A scene in the requirements never comes about | Fix the model or its sets of values. If it does with a higher `--max-steps` or `--max-samples`, raise that setting in `.quintael/config.yml` |

Never make it pass by dropping what must hold, or by adding "except in this case" to an operation.

Ask about what happens to people, not about the model. Give the choices, the one you recommend and why, and put all questions to them at once.

> A held the last item for 15 minutes without paying, and B then ordered it. A still has the page open and presses "Pay". What should happen?
> 1. Refuse A (recommended: it keeps the promise made to B)
> 2. Accept if there is another in stock

## Playing them on the product

The test cases are `.quintael/testcases/<model>/*.itf.json`. In each state, `mbt::actionTaken` is the operation, `mbt::nondetPicks` has its arguments, and the rest are the variables of the model: what they should be after the operation. Arguments go by the names the operation gives them, not by those in `step` (`take(someone)` called as `take(who)` is still `someone`). One that the operation does not have is `{ "tag": "None" }`. Write one adapter, in the language of the product, that turns the operations into calls to its API or steps on its screen.

- Work the product from outside, and compare what can be seen from outside. Compare the first state (`init`) too. Note why, for any variable you do not compare: leave it out if it does not matter to users; tell a person if it does and cannot be seen.
- If an operation makes time pass, the product must take its clock from outside.
- Put the adapter in the product's own tests (`npm test` or the like). `quintael check` looks at neither the test cases nor the product. After changing a model or a setting, run `quintael generate` before playing them.

## Report

Tell what you asked and the answers, what you decided yourself, **what is not in the model** (lengths of time, speed, looks: the test cases do not protect these), and what `check` said. That nothing broke means that this search found nothing. It is not a proof.
