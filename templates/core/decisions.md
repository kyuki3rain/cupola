---
kind: catalog-decisions
method: 1
component: {{component}}
---

<!--
FORMAT NOTES (for agents; delete nothing above the first heading)
- Written by `cupola-phase-reconcile` (and amended by whoever chooses the work) BEFORE a catalog run, and given to
  the run, which never asks. One ID-led entry per difference between the catalog and the code of the component.
- `decision`: `catalog` records the behavior as the code does it today; `epic` leaves it out of the catalog and an
  epic restores what was intended (it stops at G1, where a person decides); `nothing` leaves it out and does
  nothing (neither side changes). Behavior the run meets that is not listed here and looks wrong is left out and
  gets an epic as well; behavior that looks right is recorded as it is.
- The CLI reads only the front matter and the `decision` bullet of each entry.
-->

# Decisions for the catalog of {{component}}

### D1 {{the difference, in a few words}}
- where: {{area, entry ID, or code path}}
- catalog says: {{what the catalog says, or "nothing"}}
- code does: {{what the code does}}
- decision: catalog
- why: {{one line: why this side is the truth}}
