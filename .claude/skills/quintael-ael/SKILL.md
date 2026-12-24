---
name: quintael-ael
description: Write decided requirements, what must always hold, and the reasons behind the design in AEL (.ael/), or change them. The first step of Quintael.
---

# Writing in AEL

The requirements live in `.ael/`. Start from the sample below. For anything it does not show, ask the tool; do not write syntax from memory. The text goes in `ael-language` (see the skill quintael). `init` leaves `.ael/system.k` in English: if `ael-language` is another, put its `title` and `statement` in that one first.

```sh
.quintael/bin/ael-* doc authoring            # how to write it
.quintael/bin/ael-* doc Requirement Invariant Component impl.Bind
.quintael/bin/ael-* skill show init          # when there is no .k file yet
.quintael/bin/ael-* inspect --kind requirement   # what is there now
```

## Sample

A single seat, for one person at a time. Its model is `seat`, in the skill quintael-quint.

```python
# .ael/seat.k
import ael
import ael.impl
import ael.ref

ael.Requirement("take_a_seat") {
    title = "Taking the seat"
    statement = "A guest can take the seat while it is free."
    description = "While someone else has it, they are turned away."
}
ael.Invariant("taken_by_someone") {
    title = "Turned away only when taken"
    statement = "A guest is told the seat is taken only while someone has it."
    scope = [ref.component("counter")]
}
ael.Invariant("short_name") {
    title = "Names fit on one line"
    statement = "The name shown on the seat is never longer than 20 characters."
    scope = [ref.component("counter")]
}
ael.Component("counter") {
    title = "Counter"
    statement = "The counter lets guests take the seat and give it back."
    satisfies = [ref.requirement("take_a_seat")]
    preserves = [ref.invariant("taken_by_someone"), ref.invariant("short_name")]
}
ael.Decision("no_waiting_line") {
    title = "No waiting line"
    statement = "While the seat is taken, guests are turned away instead of put in a line."
    rationale = "There is one seat, and it is soon free again."
    motivated_by = [ref.requirement("take_a_seat")]
    governs = [ref.component("counter")]
    rejected_alternatives = { waiting_line = "It needs rules for calling guests and for no-shows, and more work from the staff." }
}

# From here on: links to the model. Write these in the next step (quintael-quint), with the model
impl.Bind(ref.requirement("take_a_seat")) {
    verified_by = [impl.file(".quintael/models/seat.qnt", "someoneWaits"), impl.file(".ael/seat.k")]
}
impl.Bind(ref.invariant("taken_by_someone")) {
    verified_by = [impl.file(".quintael/models/seat.qnt", "takenBySomeone")]
}
impl.Bind(ref.invariant("short_name")) {
    unverified = [impl.Gap { reason = "Settled by one calculation; no state is involved" }]
}
```

## What goes where

| What | Kind |
|---|---|
| Who does what, and what happens | `Requirement` |
| What holds whatever is done, in whatever order | `Invariant` |
| A choice, with the options turned down and why | `Decision` |
| The parts of the product, and what they must not depend on | `Component` |

- Go through the requirements you were given sentence by sentence, and make sure of which entry each became. Add nothing that is not in them.
- One thing in one entry. Split "does this, and also that".
- Word an `Invariant` so that anyone can tell from outside whether it was broken.
- If nothing is designed yet, make the whole product one `Component`. The `scope` of an `Invariant` is the part that keeps it.
- The part must also list the requirements it meets in `satisfies` and the invariants it keeps in `preserves`. AEL does not accept `scope` alone.
- Write values (15 minutes, at most 2) in the text. Those that do not go into the model are still kept here.
- One file of requirements for each model: what `stock.qnt` checks goes in `.ael/stock.k`. Whole files are pinned, so if they are mixed, requirements that have nothing to do with a change become errors too.
- Do not be quick to say that no state is involved. "Only an admin can delete" can be followed to the moment just after someone stops being one, if who is an admin is part of the state. Leave out only what gives nothing more to look into as state, such as wording or a single calculation.
- Links to the model (`verified_by`) are written in the next step, together with the model.

## Changing it

- First read the entries that will change with `inspect`. If the change goes against a recorded reason (`Decision`), tell a person before making it.
- Before **loosening** what was promised (removing an `Invariant` or `Requirement`, adding a condition, narrowing its scope), show it to a person with the reason, and go on only once they agree.
- Do not change the text of requirements you were not asked to change. Look at what you changed with `.quintael/bin/ael-* diff`.
- After a change, `quintael check` lists the file as an error. That is expected: it goes away once the model has been gone over and pinned.
- It is a person who approves, by a commit or a review. Do not use `--allow-spec-edit`.

## Next

**Use the skill quintael-quint.** Do so even if only the wording changed: that is where you make sure the model still fits. Only if no requirement can be put as state, skip it and run `quintael check`.
