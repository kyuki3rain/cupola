---
kind: case
method: 1
id: {{case-id}}               # kebab-case name of the need, never a solution; also the file name in the files tracker
title: "{{the need, as the person would say it}}"   # inside the quotes, write \" for a quote
---

<!--
FORMAT NOTES (for agents; delete nothing above the first heading)
- A case is a need and how to tell it is met. It names no solution: a solution someone offered goes
  to the epic that meets the case, not here.
- The CLI reads only the front matter above and the criteria: ID-led bullets under "Solved when" (C1, C2, …),
  never renumbered or reused. Everything else is prose for the person who judges.
- The history of the case (works, judgments) is in the log, not in this file.
-->

## Need

{{Who needs what, and what happens now instead. Observable, with an instance if there is one.}}

## Solved when

<!-- Each is something the person can check when judging: what they can see or do once the need is met. One per line. -->
- C1 {{an observable state}}
- C2 {{an observable state}}
