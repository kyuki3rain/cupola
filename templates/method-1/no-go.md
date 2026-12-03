---
kind: card
method: 1
card: {{n}}
type: no-go                    # written by the gate that processed a No-Go (cupola-respond, cupola-decide)
about: [{{E2 | X3 | <catalog-id> | A4 | needs-confirmation item}}]
from: [{{the reactions it takes in: the No-Go's id, then the comments' ids}}]
redo: {{phase name of the work's mode | epic | revision}}   # earliest phase to run again (acceptance), `epic` to redraft at the start gate, `revision` to revise the epic at release; empty while the card asks
take:                          # optional: the try branch whose diff the run takes in ("take try-2")
ask: []                        # with `redo` empty: who gave the No-Go, the one who answers it
---

<!--
HUMAN layer (what is wrong, in the words of whoever gave the No-Go) followed by the AI's reading of it
(precise, one fact per line). A No-Go reads its own words and the comments given at the gate since the last
No-Go. With content, the card is written answered: `redo` set, "Read as" filled. Without any, it asks its giver
(`ask:`) what was wrong and where to go back, `redo` empty; cupola-decide fills both in with their answer.
-->

# {{What is wrong, in one line — or, while it asks: "What was wrong, and where should the work go back?"}}

> {{The No-Go's words and the comments it takes in, quoted as given, each with who gave it.}}

## Read as

<!-- One line each. Empty while the card asks. -->
- {{expected behavior that the change does not meet, with its ID}}
- {{what must change; what must not}}
