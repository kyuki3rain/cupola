---
name: cupola-epic
description: Starts an epic from a Cupola case (what a person wants, written down) by confirming its scope and writing how it is used as scenarios with their requirements. Use when told to make the epic of case N, or when taking up the first case in the queue.
argument-hint: "[case number]"
---

# Start an epic

If `cupola` is not found, run every command as `npx cupola`. Write what people read in the `language` of `.cupola/config.yaml` (English when it is not set).

An epic goes case → **use cases** (is this what is wanted? agreed on by touching a prototype) → **behavior** (what does the product do then, corner cases included?) → **finish** (is the real thing what was agreed on?). This is the way into the first: the case becomes a few scenarios, with the requirements they need beneath.

## Argument

The number of the case (optional; in GitHub mode, of the Issue). Without it, go down the queue and take the first case that has no epic yet (local mode: `.cupola/queue.md`; GitHub mode: the board; it has one if `.cupola/epics/<number>-*` is there, or `git branch -a --list "*epic/<number>-*"` lists a branch). Ask only when that does not settle it.

## Steps

### 1. Read the case

Only the words of the case count. Read until you can say in one sentence why it is wanted. See what the product does today where they touch it. What the words do not have is outside this case; if it is too large, narrow it to the smallest form that satisfies them. Read the other cases not started yet too: one may already hold what you would leave out, or have to come first.

### 2. Confirm the scope

Before making anything, show the person the scope and wait for the reply. Do it always, and once: a wrong scope found by touching costs the whole prototype. One short message:

- **In this epic:** what a person will be able to do at the end, in 1 to 4 lines.
- **Not in this epic:** what someone reading the case could expect and will not get.
- **Split or not:** when a part is of use by itself, or another cannot be tried without it, propose separate epics, which comes first, and why. Otherwise leave this out.
- Where the experience would differ widely and asking is quicker than building, a question with choices and the one you recommend (2 at most).

Take the reply as it is and go on; do not come back for another OK. When it changes the scope, say in one line how you took it. Put parts split off down with `cupola case`, in the words of the case and of the reply, and when one of those comes first, start with it instead.

### 3. Take the branch

```sh
cupola epic <case number> <short name>     # such as: cupola epic 3 todo-filter
```

Exit code 3 means another session has it already: stop and report. Otherwise work in the worktree it prints (branch `prototype/<epic>`).

### 4. Write the scenarios and their requirements

`.cupola/epics/<epic>/scenarios.md` holds 1 to 4 scenarios: a numbered line with the name, then, indented, what a person does and gets, and the requirements it takes for that to hold.

```markdown
1. Stop halfway and go on the next day
   1. Draw some lines and close the page
   2. Open it the next day: the lines are still there
   - What stays is only in the same browser on the same device (recommended)
   - With two tabs open, the later change stays (recommended)
   - Reset always asks first (the person)
   - **Must be answered:** a save that cannot be read starts from an empty board
```

This list is what the epic decides. People read the scenarios, and correct only the requirements that catch their eye. So say of each requirement whose it is, in the `language`:

- **the person**: they said it, or answered it. It changes only after asking them again. What they only let pass when you showed the scope is not theirs but recommended.
- **recommended**: your choice. It stands when nobody objects, and you may change it later, telling the person.
- **must be answered**: a wrong guess would cost much: data is lost, money moves, or it is hard to change once released (the shape of an API or of stored data). Keep these few.

Estimate beforehand what the prototype should settle, and write it here. It need not be complete: touching it and working out the behavior add more. Leave out looks such as a color or a margin unless the person spoke of them.

### 5. Seal it

Write `.cupola/epics/<epic>/brief.md`, which a person skims before touching: what one has to know to touch it, the scope as confirmed (in, not in), and "To settle later": corner cases you noticed and do not ask yet. Then:

```sh
cupola epic
```

Go on with **cupola-prototype**.

## Report

Briefly: the epic's name, the scenarios, the scope as confirmed, and the cases split off.
