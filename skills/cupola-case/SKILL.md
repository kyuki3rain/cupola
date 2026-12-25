---
name: cupola-case
description: Makes a Cupola case together with a person from the one thing they said, and puts it down. Use when someone says "make it a case" or says what they want ("I want to …", 「ケースにして」「〜したい」).
argument-hint: "[what they first said]"
---

# Make a case

If `cupola` is not found, run every command as `npx cupola`. Write what people read, the case included, in the `language` of `.cupola/config.yaml` (English when it is not set).

A case is what a person wants, written down. Asking a little before putting it down leaves less for the AI that makes the epic to fill in by guessing. Every field is optional, and a case of a single line may be put down too. Once put down, a case is not rewritten.

## Argument

The argument is what the person first said (optional). Without it, take their last request in the conversation; ask what they want only when there is none.

## Fields

All optional. Leave an empty one out, heading and all. Write the headings in the language of the case.

- **What I want to do:** the thing wanted.
- **Who uses it and where:** the people, and the situation or screen they are in.
- **What is in the way today:** how it is done now, and what is wrong with that.
- **How we know it is solved:** what it looks like once it is done.

## Steps

```
- [ ] 1. Fill in the fields that can be read from what was said
- [ ] 2. Ask about missing fields, one at a time (3 at most)
- [ ] 3. Show the whole and get an OK
- [ ] 4. Put it down with cupola case
```

### 1. Read

Write into the fields only what can be read from what was said and from the conversation around it. Do not add what was not said. Filling in by guessing is for when the epic is made, and there the person sees it as a recommended requirement.

### 2. Ask

Among the empty fields, ask one at a time, starting with the one most likely to change how the epic is understood.

- One at a time. To make answering easy, you may add two or three choices that come to mind.
- 3 at most. When the person says "none" or "skip it", leave that field empty and go on.
- When they say "it is fine as it is", go straight to step 3.
- When they want no questions now ("just put it down", "make it a case and go on"), ask nothing: put it down at once, then show it. What is missing is asked with the scope of the epic.
- Do not ask how to build it. The epic decides that.

### 3. Show

Show it just as it will be put down and get an OK. If they want changes, make them and show it again.

```markdown
## What I want to do

See at once in the list which tasks are past their due date.

## How we know it is solved

When I run list, the overdue lines catch my eye.

## What was first said

> I want to see overdue tasks at a glance
```

The last section quotes the person's first words exactly. Do not reword them.

### 4. Put it down

Pass the text they said OK to on standard input.

```sh
cupola case < case.md
```

In local mode it becomes `.cupola/cases/<number>.md` and goes to the end of the queue. In GitHub mode it becomes an Issue.

## Report

One line: the number of the case, and the fields left empty. Told to go on, go on with **cupola-epic**.
