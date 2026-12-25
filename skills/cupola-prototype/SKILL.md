---
name: cupola-prototype
description: The use case stage of Cupola - builds a rough prototype that carries the scenarios, gives it to a person to touch, and brings the requirements up to what they say. Use right after an epic is sealed, or when offering changed use cases again.
argument-hint: "[epic]"
---

# Build the prototype

If `cupola` is not found, run every command as `npx cupola`. Write what people read, the chat included, in the `language` of `.cupola/config.yaml` (English when it is not set).

A person touches it to see whether it is what they want; what is agreed on is the scenarios and requirements in `scenarios.md`. **This code is thrown away**, so do not make it clean.

Work in `.cupola/worktrees/<name>-prototype/`. `cupola status` tells where things stand. Without an argument the epic is told from the worktree you are in.

## What to build

**What reaches people is real; what is behind it is a mock.** Screens, commands and their output, an API as its caller sees it, mail and notifications with their timing and where they lead: each scenario can be gone through from end to end, also across several of these. Behind that, sample data will do.

- In a product that exists already, change that product, and mock only what is new.
- Use the real thing behind it only where waiting or the quality of a result decides whether it is good (a search, an answer from an AI).
- Make time go on by hand where a scenario needs it (the next day, the end of the month). Make it easy to switch between the roles and states that differ (an admin, nothing there yet, very many, an error).
- **Never send anything outside or touch production data.** Show mail and notifications here instead.
- When nobody would see any difference, show an example of the result, or ask for agreement to the requirements alone.

## How to touch it

How a product is stood up and touched is the project's own, in `.cupola/run.md`. If it is there, follow it, and put it right where it no longer works. If not, find out how, settle with the person what suits this project where there is a choice (a browser, a simulator, their own device), and write it down in a few lines: how to start it, where to touch it, how to move time and switch states, and what needs a person (a key, signing). It goes along to the implementation.

## Steps

1. Build it and go through every scenario yourself. Fix what is odd.
2. Run the product's own tests too, but only to learn what breaks. If one fails because something the product does today would change, write that as a requirement, so that the person agrees knowing it.
3. Bring `scenarios.md` up to the prototype, add corner cases you noticed to the brief ("To settle later"), and commit.
4. Offer it:

```sh
cupola wait      # does not return until there is a reply: run it in the background
```

Once it says it is waiting for the agreement, stand the prototype up and tell the person: where to touch it, the scenarios to go through with the requirements beneath, first those that must be answered, and the line `cupola review … -a <version>` it printed (leave that out while they reply in the conversation). From the second time on, tell only what changed. Add no commits while waiting.

**When they reply in the conversation, record their exact words with `cupola review`**: "nice" is `-a <version>`, with `-c` only for words that say more than yes; "just fix …" is `-r -c "…"`, praise with a change asked for too. If you cannot tell which it is, ask. If only something about a tool was recorded by mistake, take it back with `cupola unsay`.

When `wait` ends, follow the "Next" it prints: words are sorted with **cupola-sort** first, and after the agreement comes **cupola-behavior**. When you change something because of what they said, put it into `scenarios.md` as a requirement of **the person**, in place of what it overturns; drop those they took back, and put the scope in the brief right if it changed. Do not take the agreement while something that must be answered is open: ask for it in the same reply.
