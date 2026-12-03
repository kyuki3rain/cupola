<!-- cupola:change {"kind":"fix","work":"{{fix-id}}","component":"{{component}}","method":1} -->
## Needs confirmation

<!-- Acceptance reads only this. Merging releases the fix. An item worth a closer look ends with " — [explainer](<url>)". -->
1. {{Restores `area.name`: entry statement, one line | No behavior change (`restores: []`): what changed, one line}}.
2. {{anything else changed, or "No other behavior changed (independent summary)."}}

## Related

Refs: fix `{{fix-id}}` ({{link to .cupola/specs/<id>.md}}) · {{case-id, if any}}

## Evidence

- {{reproducing test `test id` (`@req area.name`): failed before, passes after (commit) | with `restores: []`: the component's whole suite passed before and after (commits)}}
- independent summary: {{no behavior change beyond the restored entry | drift: …}}
- requirement tags removed or moved: {{none}}
- catalog: {{unchanged | `area.name` verified: none → test}}

## Review

- rounds {{n}}/{{max}} · declined: {{…}}
