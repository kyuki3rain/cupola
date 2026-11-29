---
kind: fix-spec
method: 1                       # the epic's method version
id: {{epic-id}}-{{component}}-fix-{{n}}
component: {{component}}
epic: {{epic-id}}
restores: [{{C2.g1}}]           # contract guarantees (epic-local IDs) the acceptance check found broken
filed: {{YYYY-MM-DD}}
filed-by: cupola-epic-accept
---

<!--
Created by cupola-epic-accept when the acceptance check finds a component breaking its contract.
Targets the epic branch; delivered as a `spec` change. Same shape as a fix, with the contract as the agreement.
-->

# {{one line: which use case fails, at which component}}

## What happens

{{The failing acceptance-check example (X#) and what was observed, as a use: who does what, what they get.}}

## What should happen

- `{{C2.g1}}` — {{guarantee, quoted from the epic}}

<!-- precise layer -->

## Reproduce

- check: {{acceptance-check script path and the X# / E# it carries}}
- environment: {{environment name from e2e.md}}
- observed: {{exact output / state}}
- expected: {{exact output / state}}
