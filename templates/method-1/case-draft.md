---
kind: case
method: 1
id: {{case-id}}
title: "{{the symptom}}"   # inside the quotes, write \" for a quote
draft: true                      # removed when filed; the tracker assigns nothing else
origin: {{<work-kind> <work-id> [<phase> | look-back]}}   # work-kind: spec | fix | fix-spec | catalog | epic
relation: {{independent | worked-around <work-id>#A<n>}}
impact: {{confirmed | unconfirmed}}
duplicates-checked: "{{YYYY-MM-DD}}: {{none found | similar to <case-id>, distinct because …}}"   # quoted: it holds a colon
---

<!-- Same body as .cupola/work/{case}.md. Filed when the change is marked ready for its gate. -->

## Problem

{{who, what they do, what happens}}

## Solved when

- S1 {{observable state}}

## Candidates for an epic

- {{solution ideas found during the work, kept apart}}
