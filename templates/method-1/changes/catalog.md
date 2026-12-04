<!-- cupola:change {"kind":"catalog","work":"{{catalog-id}}","component":"{{component}}","area":"{{area}}","method":1} -->
## Needs confirmation

<!-- Acceptance reads only this. Merging makes these entries agreed behavior. An item worth a closer look ends with " — [explainer](<url>)". -->
1. {{n}} entries describe what `{{area}}` does now — read the "What users do here" lines in [`{{area-path}}`]({{link}}).
2. Looks wrong, decided on cards: {{entry — kept / known issue (fix filed on merge) / left out}}
3. Important entries still unverified: {{area.name}}, … — {{why they could not be pinned}}

## Related

Refs: catalog spec `{{catalog-id}}` · {{case or report that prompted it}}

## Entries

| Verified | Count | Entries |
|----------|-------|---------|
| test (existing, tagged) | {{n}} | {{…}} |
| test (new, pins current behavior) | {{n}} | {{…}} |
| none | {{n}} | {{…}} |

- mutation check: {{n}} caught at once, {{n}} caught after a test was added, left unverified: {{entry — why}} | not available for {{language}}
- other areas proposed: {{area — one line}}, …

## Review

- reviewer: {{copilot | subagent}} · rounds: {{n}} of {{max}} · CI: {{pass | none reported}}
- fixed: {{finding → commit}}, …
- declined: {{finding — why failures would be noticed and reversible}}, …
- escalated (also in Needs confirmation): {{finding}}, …
