---
name: quintael-quint
description: Model in Quint the AEL requirements that depend on state or order, or change the model there is. Have another agent compare it with AEL, and fix it until they agree. Use after quintael-ael.
---

# Writing in Quint

A model is the **requirements** in a form that runs. It is not a copy of the implementation, so do not read that code. (The one exception is writing down a product that already runs: follow the skill quintael-capture there.) Names and comments in a model are always in English, whatever the languages in the settings.

## What to model

Model the requirements whose outcome depends on what happened before. If one does not seem to, first consider whether it can be put as state and operations. Leave out what gives nothing more to look into as state, such as wording or a single calculation. For an invariant (`Invariant`) you leave out, write the reason in AEL; without one, `check` reports an error.

```python
impl.Bind(ref.invariant("price_with_tax")) {
    unverified = [impl.Gap { reason = "Settled by one calculation; no state is involved" }]
}
```

Note the requirements (`Requirement`) you did not model, with the reason, and report them.

Keep models small. How far an invariant reaches decides where to split them.

| How they relate | How to write them |
|---|---|
| Not at all | Separate models |
| One needs only the outcome of the other | Separate models, with "payment succeeded" and "payment failed" as operations |
| An invariant spans both | Add a small model that imports the two, with only what spans them (it gets no test cases) |

Use each variable name in one model only: they clash when imported. For the sets that arguments are picked from, give even imported ones a name of their own (`pure val WHO = NAMES`).

## The form

`.quintael/models/<name>.qnt`, with one module of the same name. A file beside it can be read with `import seat as S from "./seat"`.

```quint
module seat {
  type Result = Quiet | Ok | Taken | NotYours
  pure val PEOPLE = Set("a", "b")
  var holder: str
  var result: Result

  action init = all { holder' = "", result' = Quiet }
  action take(who: str): bool =
    if (holder == "" or holder == who) all { holder' = who, result' = Ok }
    else all { holder' = holder, result' = Taken }
  action leave(who: str): bool =
    if (holder == who) all { holder' = "", result' = Ok }
    else all { holder' = holder, result' = NotYours }

  // Always holds (invariant.taken_by_someone in AEL)
  invariant takenBySomeone = result == Taken implies holder != ""
  // A scene that must come about at least once (requirement.take_a_seat in AEL)
  observation someoneWaits = result == Taken

  // What can be done from outside
  action step = { nondet who = PEOPLE.oneOf() any { take(who), leave(who) } }
}
```

- `step` only picks values from sets that have a name (`nondet`) and lists operations. Conditions and assignments go inside the operations.

## Linking it in AEL

The links live in AEL. Write a `verified_by` for every requirement and invariant that the model checks.

```python
# .ael/seat.k
impl.Bind(ref.requirement("take_a_seat")) {
    verified_by = [impl.file(".quintael/models/seat.qnt", "someoneWaits"), impl.file(".ael/seat.k")]
}
impl.Bind(ref.invariant("taken_by_someone")) {
    verified_by = [impl.file(".quintael/models/seat.qnt", "takenBySomeone")]
}
```

- The second argument is just the name in the model: for an `Invariant`, an `invariant`; for a `Requirement`, an `observation`, a scene that must come about at least once. For several scenes, list several `impl.file`.
- **Name the file of requirements itself in the first of its entries** (`impl.file(".ael/seat.k")` above). Once per file is enough. That way a change to the text of any requirement in it is noticed.
- Name shared files that are imported in some `verified_by`, too.

## Rules

- **Every operation can happen at any time.** Do not assume "the button is not shown, so it cannot be pressed": things can change while a page is open. When it cannot be done, return a result that says it was refused.
- **Do not pick values inside operations or `init`** (`nondet`, `oneOf`). Make them arguments, and pick them in `step`.
- **Do not call a variable or an argument by a name that Quint has built in** (`head`, `tail`, `to`, `next`, `item`, `size`, `length`, `keys`, `get`, `set`, `put`, `map`, `filter`, `select`, `contains`, `exists`, `range`, `indices`, `field`, `fields`, `with`, `in`, `fail`, `run`, `type` and others). The model then cannot be read, often with `QNT101`. Use another word, such as `version` for the current one, or `goal` for where something goes.
- Put parentheses around a condition you assign: `lost' = (n > 3 and ready)`. Without them it fails with `QNT200`, whose advice to use `all { ... }` does not help.
- Make time an operation, such as "the deadline passes". Its length does not go into the model, so note it. If which of two lengths is longer changes the outcome (2 seconds or 3, say), count in small ticks such as 1, 2, 3, and make the passing of time an operation.
- Keep sets of values as small as they can be while things still collide. With 1 item in stock, a second one lost cannot be seen. Have enough people that someone loses out.
- As scenes, choose where something is refused, and the edges. **Make a scene of whatever a person decided when you asked, too.** Each scene is in at least one test case, provided it comes about in the runs `generate` makes.
- If a requirement says that something changes, put how it was before into the scene, too. For "clearing everything takes undo away", `did == Clear and not(undoable)` also comes about when there was nothing to undo.
- If the variables there are cannot tell a scene ("this was not cleaned up"), you may add one for it. It is not compared with the product.
- To make a rare scene more likely, pick from smaller sets, or make one operation of those that only ever follow each other. Listing an operation twice in `step` changes nothing. While a scene never comes about, finding nothing broken means little.

## Comparing it with AEL

1. Give **another agent**, one that has not seen how the model was written, only the requirements in AEL and the model. Tell it that a file of requirements names itself in `verified_by` on purpose, so that changes to it are noticed. Have it list:
   - requirements that are not in the model
   - behavior that the model decides and the requirements do not mention
   - differences in meaning ("within" and "before", "anyone" and "only the owner"), each with concrete steps where the two part
   - scenes (`observation`) that can come about, and invariants that can hold, even though the requirement they are linked to is not met, each with concrete steps
2. If the model is wrong, fix it. If you changed how it behaves, go back to 1. If you changed only scenes, invariants or the variables that are there for them, have just those looked at again.
3. If the model decides something the requirements leave open, do not remove it: follow "When something breaks" in the skill quintael.
4. If they still do not agree after three rounds, the requirements are probably ambiguous. Show a person the steps where they part, and ask.

## Next

**Run `quintael check`, and do what "Next" at the end says.** Requirements and models you changed are listed as errors until they are pinned. If one you did not mean to change is among them, you changed it by accident: put it back.
