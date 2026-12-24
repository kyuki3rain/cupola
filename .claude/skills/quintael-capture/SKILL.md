---
name: quintael-capture
description: Write down how a running product behaves today, as requirements (AEL) and a model (Quint), and hold it in place with test cases. Use before changing a feature that has neither, or when bringing Quintael into an existing product. To build something new, or to change what has been written down, use quintael.
---

# Writing down how it behaves today

Before changing something, settle how it works now. This goes the other way round from the usual (the skill quintael).

| | Usually | Here |
|---|---|---|
| What is right | The requirements people decided | The product as it is |
| What to fix when they differ | The product | The model |
| The code of the product | Do not read it | Read it |
| Bugs | Fix them | Write them down as they are |

**Do not change the code of the product.** If testing it cannot do without a change, such as passing in a clock, ask a person first.

For the languages, see the skill quintael. For how to write, use quintael-ael and quintael-quint. Where they tell you to go about it differently from here, follow this one.

## 1. Choose one thing

Choose one **outcome**, such as who is shown to have the seat. Do not try to write down everything.

1. List the state that decides the outcome.
2. Include **every** operation that changes that state. Search the code: screens, APIs, scheduled jobs, another tab, starting and stopping, calls made from inside a function that was passed in, and exceptions on the way.
3. For other values those operations look at, do not follow where they come from: let them be anything. Make each an argument of the operation, and pick it in `step`. For options that are set at creation and never change, make them arguments of an operation that creates it anew.

Each state belongs to one model only. If two outcomes depend on the same state, put them in one model.

## 2. Look for what you missed

The test cases only do what you know can be done, so they never show an operation you missed. Look for those before writing the model.

1. Give **another agent**, one that has not seen your work, only the outcome you chose and the code. Have it list every operation that changes the state, and every condition that changes the outcome. Do not show it your list.
2. Compare the two lists, and settle each difference by looking at the code.

## 3. Write what you see

- In the model, write what the code does, not what it should do. If something looks odd, do not correct it: note it.
- In AEL, write what you see as short `Requirement` entries. Begin each `description` by saying that this is how it behaves today. Code does not tell whether something was decided or just turned out that way.
- Do not write any `Invariant` yet. Put what looks like one only in the model, as an `invariant` (`check` looks at it without a link from AEL), and show it to a person in 5.
- As scenes (`observation`), choose where something is refused, the edges, and whatever looked odd.

## 4. Play it on the product until they agree

```text
write the model and AEL -> quintael check -> pin -> generate -> play it on the product
   ^                                                                 |
   +------------- where they differ, fix the model ------------------+
```

- For the adapter, see "Playing them on the product" in the skill quintael. After each `generate`, run it with the product's own tests.
- When a test fails, suspect the adapter first and then the model. Do not fix the product, and do not make it pass by comparing less.
- You may run `pin` as often as you like. It becomes settled when a person approves the pull request.
- If `check` breaks an invariant, try those steps on the product. If it happens there too, that is how it behaves today: remove the invariant and note it. If it does not, the model is wrong. If the reason is that a value you let be anything in 1 cannot be that in the product, add just that value to the state.

## 5. Show it to a person

Describe what happens to people, and put it all to them at once.

- **Should it always hold?** What held throughout. Only what a person chooses becomes an `Invariant`, with its `verified_by`.
- **Is it meant, or a bug?** What you noted as odd. If nobody knows, leave it as how it behaves today.

You may go on without waiting for the answers. Put open questions in the pull request, and do not make an `Invariant` of them.

Do not fix here even what turns out to be a bug.

- Write what should hold as an `Invariant`. In place of `verified_by`, give an `impl.Gap` that says it is broken for now, and how.
- Write the broken scene as a `Requirement`, linked to an `observation`. Once the bug is fixed, `check` says that the scene never came about, so nobody forgets to remove it.

## 6. Break it on purpose

In a copy of the product, make about 10 changes, one at a time: turn a condition around, remove a line, shift a number by one. Play the test cases on each. If a change within what you chose goes unnoticed, find out what is not being looked at: a missing scene, something the adapter does not compare, something not in the model. Fix that and go back to 4. A change that makes no difference to the outcome need not be noticed; note why it makes none. Always leave the real product as it was.

## 7. Make it a pull request of its own

Once `quintael check` and the product's tests all pass, commit this work alone, **before starting on the change**, as one pull request. Have it merged first, then branch from `main` for the change.

- In the same pull request as the change, a squash merge leaves no trace in the history of how it was before.
- If you went on without waiting for the merge, move the branch once it is merged (`git rebase --onto origin/main <this branch> <branch of the change>`).
- If `ael.pins` or test cases conflict, do not merge them by hand. Resolve the requirements and the model, then make them again with `check`, `pin` and `generate`.

From the change on, use the skill quintael.

## Report

Tell the outcome you chose and what it covers, operations you left out and why, what looked odd, what a person chose to always hold, changes that went unnoticed, and variables you do not compare with the product. Nothing outside of what you wrote down is protected.
