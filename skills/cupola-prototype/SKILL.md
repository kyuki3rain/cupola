---
name: cupola-prototype
description: The use case stage of Cupola - builds a rough prototype that carries the scenarios and gives it to a person to touch. Use right after an epic is sealed, or when offering changed use cases again.
argument-hint: "[epic]"
---

# Build the prototype

If `cupola` is not found, run every command as `npx cupola`. Write what people read, the chat included, in the `language` of `.cupola/config.yaml` (English when it is not set).

This is for a person to touch and see whether it is what they want. **This code is thrown away.** The real thing is built anew without looking at it, so do not make it clean. It is enough when touching it shows the flow of the scenarios.

## Argument

The epic's name (optional; `3-todo-filter` or the case number `3`). Without it, it is told from the worktree you are in. Work in `.cupola/worktrees/<name>-prototype/`. `cupola status` tells where things stand.

## Rules

- Do not touch outside services or production data. Where another side is needed, put a mock there.
- Do not add features or screens the scenarios do not have, and do not work out edge cases.
- It starts with `start` (and `try`) of `.cupola/config.yaml`. http and web listen on PORT from the environment. Configuration you correct here is carried over to the implementation at the agreement.
- Do not rewrite a scenario to make it pass. Change one only when a person's words ask for it or it was written wrongly.

## Steps

1. Build it until the scenarios pass in `cupola test`. The product's own tests run too, but only to tell you what breaks. Leave them as they are. If one fails because something the product keeps today would change (such as "nothing is kept after a delete"), write that under "What the AI decided" in the brief, so that the person agrees knowing it, and under "To settle later".
2. Stand it up with `cupola try` and go through the scenarios yourself. Fix what is odd. Add forks you notice to "To settle later" in the brief.
3. Bring "What the AI decided" in the brief up to date.
4. Commit and offer it.

```sh
git add -A && git commit -m "prototype: <epic name>"
cupola wait
```

`wait` makes sure the scenarios pass, offers the version and waits. Exit code 2 means the time is up: run it again.

`wait` does not return until there is a reply, so run it in the background. Once it says it is waiting for agreement (before that, the version cannot be agreed to yet), run `cupola try <epic>` in the background too and tell the person: how to touch it (the URL to open for screens and APIs, the line "To run it" for commands), the scenarios to go through, and the line `cupola review … -a <version>` it printed. **When they reply in the conversation, record their exact words with `cupola review`** ("nice" is `-a <version>`; "just fix …" is `-r -c "…"`; praise with a change asked for is `-r` too). Do not reword them. If you cannot tell which it is, ask. Add no commits while waiting.

When `wait` ends, stop `try` if it is still running (for a command-line product it ended at once) and follow the "Next" printed last: **cupola-sort** for people's words, **cupola-behavior** for the behavior stage.
