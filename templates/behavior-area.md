---
kind: behavior-area
method: 1
area: {{area}}                  # kebab-case; also the file name and the first part of every entry ID
component: {{component | system}}
summary: "{{one line: what users do in this area}}"   # inside the quotes, write \" for a quote; copied into the catalog's README.md by `cupola trace --index`
---

<!--
The living record of how this area behaves now. Two layers:
- HUMAN layer ("What users do here"): at most ten lines, told through use cases. No corner cases.
- PRECISE layer (entries, after the precise-layer marker comment below): one behavior per entry, for agents, `cupola trace`, and `cupola ask`.
ENTRY grammar:
  ### <area>.<name>            ← ID: a few English words, kebab-case, says what the entry promises; never reused
  <one statement paragraph: the behavior, precise and testable, in the configured language>
  - origin: epic <epic-id> E3 | epic <epic-id> C2.g1 | spec <feature> | catalog <spec-id> | assumed <feature> A4
  - verified: acceptance | acceptance-check | test | e2e | manual: <how> | untestable: <what is done instead> | none
  - model: <name>[, <name>…] | none: appearance|external|timing: <why>
  - mark: provisional <case-id> | known-issue <case-id> | deprecated <case-id>      (optional)
  Any other key is ignored by the CLI and kept.
`model:` names what in the area's behavior model (`<area>.qnt` beside this file; `cupola template behavior-model`)
states the entry: an operation, a decision table, or a property. Only behavior no model can hold says none, with its
kind — appearance (how it looks or is laid out: screens, wording, the format of files it writes), external (what another system does), timing (how long it takes) — and why.
`verified:` is how the entry is checked, as its catalog spec or epic found it (a test that lets through a mutation
that breaks the entry's promise does not count). Which tests check it and their latest results are DERIVED by `cupola trace`,
never written here. Wording may be refined in place; a behavior change retires the ID and adds a new one.
-->

# {{Area title}}

## What users do here

{{Who uses this area, how, and what they get — a few lines, main paths only.}}

<!-- precise layer -->

## Entries

### {{area}}.{{entry-name}}
{{When <situation>, <component or system> <does what>, so that <observable result>.}}
- origin: {{…}}
- verified: {{…}}
- model: {{…}}

## Retired

<!-- One line per ID that must never be used again. Newest last. -->
- `{{area}}.{{old-name}}` → `{{area}}.{{new-name}}` ({{epic or spec that changed it}})
