---
kind: card
method: 1
card: {{n}}
type: send-back                # always answered when written; written only by cupola-decide at G3
about: [{{E2 | X3 | <catalog-id> | A4 | needs-confirmation item}}]
redo: {{phase name of the work's mode}}   # earliest phase the send-back touches; later phases run again
---

<!--
HUMAN layer (what is wrong) followed by the AI's reading of it (precise, one fact per line).
Feedback left on the change is the other way to send it back; the run answers it in review.
-->

# {{What is wrong, in one line}}

> {{The human's own words, quoted as given.}}

## Read as

<!-- Written by cupola-decide after confirming with the human in the same dialogue. One line each. -->
- {{expected behavior that the change does not meet, with its ID}}
- {{what must change; what must not}}
