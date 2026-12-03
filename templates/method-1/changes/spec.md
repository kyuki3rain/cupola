<!-- cupola:change {"kind":"spec","work":"{{feature}}","epic":"{{epic-id}}","component":"{{component}}","method":1} -->
## Needs confirmation

<!-- Acceptance reads only this. At most five, by impact if wrong; each in user terms, linking to its detail below.
     Epic with one spec: the first line is "Merging this releases epic `<id>`", and the release lines of
     release.md (unacceptable failures' solved criteria) are added here. A fix spec uses fix.md's sections
     under this marker kind.
     An item worth a closer look ends with " — [explainer](<url>)". -->
1. {{assumption / decision / escalated finding / drift}} — {{what users would experience if it is wrong}} ([A2](#decisions))

## Related

Refs: spec `{{feature}}` · epic `{{epic-id}}` · case {{case-id}}

## Summary

{{What and why, two or three lines, as a use case.}}

## Behavior changes

<!-- precise: one line each -->
- added `{{area.name}}` — serves {{E1 / C2.g1}}
- changed `{{area.name}}` — {{old → new, one line}} — serves {{E2}}
- retired `{{area.old}}` → `{{area.new}}`
- tests: changed expectation `{{test id}}` — {{reason}} · deleted `{{test id}}` — {{reason}}
- drift (independent summary vs catalog diff): {{none | item}}

## Decisions

- card {{n}}: {{question}} → {{answer}}{{ (ADR `adr-id`)}}
- A{{n}} {{assumption}} — basis: {{…}} — override: {{…}}

## Review

- reviewer: {{copilot | subagent}}, rounds {{n}}/{{max}}
- escalated (not acted on): {{finding}} — {{why it changes direction}}
- declined: {{finding}} — {{reason}}

## Problems found

- fixed in place: {{one line}}
- provisional: {{one line}} — A{{n}}, case `{{case-id}}`
- split off: case `{{case-id}}` ({{independent / worked around by A#}})

## Verification

| ID | How | Result |
|----|-----|--------|
| {{E1 / area.name}} | {{acceptance / test / e2e on <env> / mutation}} | {{passed / unverified / assumed / not promised}} |

<details><summary>Not checked, and outside the repository</summary>

- not checked by e2e: {{item — why}}
- left outside the repository: {{resource}} — created with {{credential reference}} — {{why it remains}}
</details>
