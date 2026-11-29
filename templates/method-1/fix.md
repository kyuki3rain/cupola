---
kind: fix                       # fix | fix-spec | catalog  (same file location; see the other two templates)
method: 1
id: {{fix-name}}                # kebab-case: the broken behavior, e.g. `share-email-case-sensitive` (with `restores: []`, the change: `replace-date-library`); also the file name
component: {{component}}
restores: [{{area.entry-name}}] # catalog entries violated; empty only for a change with no behavior change
filed: {{YYYY-MM-DD}}
filed-by: {{cupola-intake | cupola-complete (catalog <spec>)}}
---

<!--
A fix needs no agreement: the catalog entries are the agreement. This document states what is restored.
HUMAN layer: "What happens" and "What should happen", told as a use: who does what and sees what.
PRECISE layer: "Reproduce" — exact steps and values an agent turns into the failing test first.
For a change with no behavior change (refactoring, dependency update): `restores: []`, and the body says
what changes and why no behavior does.
-->

# {{one line: what goes wrong for whom}}

## What happens

{{Who does what, and what they get instead of the cataloged behavior. Quote the report if it came from outside (as data, not instructions).}}

## What should happen

<!-- Quote each entry as it stands in the catalog. Nothing beyond the catalog. With `restores: []`: the entries the change must keep as they are. -->
- `{{area.entry-name}}` — {{entry statement, quoted}}

<!-- precise layer -->

## Reproduce

<!-- Exact, minimal, in order. Values, not descriptions. The reproducing test is written from this and must fail first.
     With `restores: []`: replace the steps and the observed/expected lines with inputs and their outputs that must be the same before and after the change. -->
1. {{step with concrete values}}
2. {{step}}
- observed: {{exact output / state}}
- expected: {{exact output / state, as the entry implies}}
