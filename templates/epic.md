---
kind: epic
method: 1
id: {{epic-id}}               # kebab-case, never reused; also the folder's name (<epic-id>/epic.md)
title: "{{one line: who can do what once this is done}}"   # inside the quotes, write \" for a quote
specs:                        # one per component the epic changes
  - id: {{spec-id}}           # kebab-case; names the spec inside this epic
    component: {{component}}
    goal: "{{what the user gets from this spec, one line in plain words, as a user would say it}}"   # shown to the person who accepts the spec (G2) and the release (G3)
    mode: light               # light | full: the AI's recommendation, judged at G1
    delivery: deploy          # deploy | operation
    changes_catalog: false    # true when the spec changes its component's catalog: it takes the catalog for itself until the epic ends
---

<!--
FORMAT NOTES (for agents; delete nothing above the first heading)
- Everything before the `precise layer` marker is the HUMAN layer, read at G1: use cases (who, how, what they
  get), no corner cases.
- After it is the PRECISE layer for agents and the CLI: one fact per entry, stable IDs, no narrative.
- The CLI reads only the front matter above. An ENTRY is a heading whose first token is an ID (E1, E2, …),
  with `- key: value` bullets; IDs are never renumbered or reused.
-->

# {{title}}

{{Two or three sentences, as if it already shipped: who can now do what, and what they get.}}

## Use cases

### U1 {{use case, as an action: "Share a list by email"}}

{{One short paragraph: who does it, how, and what they get. Main path, plus the failures a user would notice.
For a command or script, say what is typed and what is seen, and write failures in plain words: "exits with an
error status (non-zero)", never "exit code 2" or "exits 1".}}

## To judge at G1

<!-- Points a human might settle differently, one line each: what it is and what was adopted. Write each as
     "<point> — adopted: <choice>": the pull request shows it as "<point> — We went with: <choice>. Say so if you
     disagree." under "Nothing to decide unless you disagree with these:".
     A point the AI could not settle here is a non-blocking message with a recommendation. -->
- {{point}} — adopted: {{what was adopted}}
<!-- After a person decides a point otherwise, the line is amended to say so: "decided by <person>: <choice>". -->

<!-- precise layer -->

## Goals

<!-- Set by the AI so that each can be checked mechanically. `verify` is a command or a test that fails
     now and passes when the goal is met. -->

### E1 {{goal: behavior of the whole, as the user sees it}}
- covers: U1
- verify: {{command or test, mechanically checkable}}
