---
kind: runbook
method: 1
id: {{runbook-id}}              # kebab-case name, never reused; also its folder (<paths.runbooks>/<id>/runbook.md)
title: "{{one line: what the procedure does}}"   # inside the quotes, write \" for a quote
applies-to: [{{component}}]     # the components whose running system or surroundings it operates on
params:                         # what one run is given, each with what it means; {} when nothing
  {{name}}: "{{what it is, e.g. the tenant whose keys are rotated}}"
---

<!--
FORMAT NOTES (for agents)
- A runbook is the procedure a human carries out on the running system or outside the code: a data
  migration, a backfill, a production setting, access for someone, a request to another team. It is
  written so the next person can repeat it, agreed at an epic's start, and kept: each run of it is an
  execution, recorded next to it (`executions/<n>.md`), and a later epic reuses it as it is, or revises it.
- params: what differs between runs (a tenant, a date, a list), by name. The steps name them as
  `<name>`; each execution records their values. A runbook with no params takes `params: {}`. An epic
  gives the values in its `procedures`; a case's execution takes them from the case (cupola-intake).
- Humans read and run it: write it in the configured language. Keys and IDs stay English.
- Two layers. Before the precise-layer marker: what it is for, when it is used, who runs it, and what
  it needs. After it: the steps, in order.
- A step is a heading whose first token is P1, P2, … followed by `- key: value` bullets:
  do (what to do, concrete enough to repeat: commands, screens, values; one or more), check (how to
  tell it worked; one or more), stop-if (optional: when to stop instead of going on), undo (how to undo
  it, or `none` when it cannot be undone — the human gives an explicit go before such a step).
- IDs are never renumbered; a step removed later keeps its ID out of use.
- Never write secrets: name where they come from.
-->

# {{title}}

{{What it does and why, in two or three sentences: what is different for users or the system after it.}}

- **When:** {{when it is used: after which release, how often, at what time of day}}
- **Who:** {{who carries it out, and the access they need}}
- **Needs:** {{what must be true before it starts: a release, a backup, a quiet window}}

<!-- precise layer -->

### P1 {{step}}
- do: {{what to do}}
- check: {{how to tell it worked}}
- stop-if: {{when to stop instead of going on}}
- undo: {{how to undo it, or none}}
