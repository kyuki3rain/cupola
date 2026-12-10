---
kind: runbook
method: 1
id: {{runbook-id}}            # kebab-case, never reused; also the file's name
title: "{{one line: what following it does to the running system}}"   # inside the quotes, write \" for a quote
params:                       # what a run is given; a name and a one-line meaning each
  - name: {{param}}
    meaning: "{{what it selects or sets}}"
---

<!--
FORMAT NOTES (for agents; delete nothing above the first heading)
- A runbook is read by whoever follows it (a person, or an AI walking a person through it): small, precise,
  one fact per entry. The CLI reads only the front matter above.
- A STEP is a heading whose first token is an ID (R1, R2, …), with `- key: value` bullets; IDs are never
  renumbered or reused. Every step says how to tell it worked, when to stop, and how to undo it.
- The release authorizes every step: a pause for an explicit "go on" before an irreversible step is a step of
  the runbook (`- confirm: yes`), not a gate.
-->

# {{title}}

{{Two or three sentences: when this is followed, what it changes, what is the same afterwards.}}

## Before

- {{precondition, checkable: what must be true before R1}}

## Steps

### R1 {{what is done, as an action}}
- do: {{the command or the action, with the parameters written as `<param>`}}
- check: {{how to tell it worked: a command and what it shows}}
- stop when: {{what means the run must stop here}}
- undo: {{how to put it back; "none" when it cannot be undone, and then say so in `confirm`}}

## Rehearsal

<!-- Written by the spec that wrote this runbook: where it was rehearsed (a test environment) and what
     happened, or why it could not be and what that leaves unproven. -->
- rehearsed: {{where, with which parameters, and the result; or "not rehearsed: <why>"}}
