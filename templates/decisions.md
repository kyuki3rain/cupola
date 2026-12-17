---
kind: catalog-decisions
method: 1
component: {{component}}
---

<!--
FORMAT NOTES (for agents; delete nothing above the first heading)
- Written by `cupola-phase-reconcile` (and amended by whoever chooses the work) BEFORE a catalog run, and given to
  the run, which never asks. One ID-led entry per difference between the catalog and the code of the component.
- Every behavior is recorded as the code does it today. `decision`: `catalog` records it, and that is all;
  `candidate` records it too, and the CLI files it as a case in the backlog (it may not be what was meant), for a
  person to make ready or withdraw. For a `candidate`, `code does` is what it does today, `catalog says` what it
  may be instead, and `why` why it may not be what was meant. Behavior the run meets that is not listed here and
  looks wrong becomes a candidate as well.
- The CLI reads only the front matter and the bullets of each entry.
-->

# Decisions for the catalog of {{component}}

### D1 {{the difference, in a few words}}
- where: {{area, entry ID, or code path}}
- catalog says: {{what the catalog says, or "nothing"}}
- code does: {{what the code does}}
- decision: catalog
- why: {{one line: why this side is the truth}}
