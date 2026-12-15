---
kind: behavior-area
method: 1
area: {{area}}                  # kebab-case; also the file name and the first part of every entry ID
component: {{component}}
summary: "{{one line: what users do in this area}}"   # inside the quotes, write \" for a quote
---

<!--
FORMAT NOTES (for agents; delete nothing above the first heading)
A component's catalog is a folder of area files, one per area, each in two layers:
- HUMAN layer ("What users do here"): at most ten lines, told through use cases. No corner cases.
- PRECISE layer (entries, after the `precise layer` marker below): one behavior per entry, for agents and the CLI.
ENTRY grammar (the CLI reads only front matter, ID-led entries and marker comments):
  ### <area>.<name>            ← ID: a few English words, kebab-case, says what the entry promises; never reused
  <one statement paragraph: "When <situation>, <component> <does what>, so that <observable result>.">
  - origin: catalog <work id> | epic <epic-id> E3 | spec <feature>
  - verified: test | e2e | manual: <how> | untestable: <what is done instead> | none
  - model: <name>[, <name>…] | none: appearance|external|timing: <why>
  - mark: known-issue <case-id> | deprecated <case-id>      (optional)
`model:` names what in the area's behavior model (`<area>.qnt` beside this file; `cupola template behavior-model`)
states the entry. The statement is the promise in one sentence; its details are in the model only, so that the two
cannot disagree (an entry with `model: none` states its own). Only behavior no model can hold says none, with its kind: appearance (how it looks or is laid
out: screens, wording, the format of files it writes), external (what another system does), timing (how long it
takes).
`verified:` is how the entry is checked: `test` once a tagged test (`@req <entry id>` on the line above it, or in
its name) checks it AND a mutation that breaks what the entry promises is caught by it. Which tests check an entry
and their latest results are derived, never written here. Wording may be refined in place; a behavior change
retires the ID and adds a new one.
-->

# {{Area title}}

## What users do here

{{Who uses this area, how, and what they get: a few lines, main paths only.}}

<!-- precise layer -->

## Entries

### {{area}}.{{entry-name}}
{{When <situation>, <component> <does what>, so that <observable result>.}}
- origin: catalog {{work id}}
- verified: none
- model: {{name in <area>.qnt}}

## Retired

<!-- One line per ID that must never be used again. Newest last. -->
- `{{area}}.{{old-name}}` → `{{area}}.{{new-name}}` ({{epic that changed it}})
