---
kind: reaction
method: 1
reaction: {{n}}                # 1, 2, … within this work; the file is <n>.md
type: {{comment | try | no-go}}
who: {{who gave it: a login or a name}}
at: {{ISO 8601 time it was given}}
---

<!--
A reaction given in a session outside a gate (while a run goes on), or to a work whose host takes none, kept in
.cupola/runs/<work>/reactions/ until the next gate processes it. Written by `cupola reaction add`; the gate that
processes it removes the file (`cupola reaction reply`), so a file here is always unprocessed. Only a No-Go
changes the work; a comment is answered; a try is built by cupola-try.
-->

{{The person's words, quoted as given. Empty for a No-Go given without any.}}
