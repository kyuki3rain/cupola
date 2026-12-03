---
kind: execution
method: 1
id: {{execution-id}}            # <runbook>-<n>: n counts this runbook's executions, never reused; the file is <n>.md
runbook: {{runbook-id}}
version: {{commit}}             # the commit of the runbook it follows
for: {{epic-or-case}}           # the epic (its procedures) or the case it is carried out for
params: {{params}}              # the values of the runbook's params for this run
started: {{YYYY-MM-DD}}
result:                         # finished | given-up: written by `cupola execution record`, never by hand
---

<!--
FORMAT NOTES (for agents)
- Written by `cupola execution start` and `cupola execution record`, one commit per recorded step, on the
  execution's branch; its change is merged at acceptance to accept it, and the record stays for good (the evidence
  at resolution and for later audits).
- The CLI reads only the front matter and the ID-led entries; headings and prose are for people.
- Arrangement: how this run differs from the runbook, each with why, written before the step it affects:
    - P4 skip: <why it is not needed this time>
    - P3 change: <what is done instead, and why>
    - X1 add after P2: <what to do, how to tell it worked, whether it can be undone, and why>
    - X2 add first: <…>
  The runbook itself is never changed here: a fix for it goes under "Runbook fixes", and the next epic
  that uses it (or a revision) takes it in at its start gate.
- Steps: entries `- P1 done (<date>, <who>): <the human's words>` are written by the CLI only, before the
  next-step marker; a stop is `stopped`, and resuming records the same step again.
- Runbook fixes: `- F1 <what the runbook got wrong, and the fix>`, one per fix.
- Humans read it: write in the configured language. Keys and IDs stay English. Never write secrets: name
  where they come from.
-->

# {{runbook-title}} ({{execution-id}})

- **Runbook:** {{runbook-id}}, at {{commit}}
- **For:** {{epic-or-case}}
- **Params:** {{params-list}}

## Arrangement

None.

<!-- precise layer -->

## Steps

<!-- cupola:next-step -->

## Result

<!-- cupola:result -->

## Runbook fixes

None.
