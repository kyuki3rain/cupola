---
kind: adr
method: 1
id: {{imperative-slug}}          # e.g. `keep-invitations-forever`; also the file name <id>.md; never reused
date: {{YYYY-MM-DD}}
summary: "In the context of {{use case}}, we chose {{chosen option}} over the recommended {{recommended option}}, because {{reason, short}}."   # inside the quotes, write \" for a quote
applies-to: [{{component | area | operations.<item> | topic}}]   # what later recommendations check before reading this ADR
from: {{message <message id> | elsewhere}}   # `message <id>` is what `cupola core adr pending` matches; the old method wrote `card <work>#<n>`, `epic-create <epic>`, `resolve <case>`, `steering`
supersedes: [{{adr-id}}]         # optional; the superseded ADR is not edited — its status is derived from this field
---

<!--
An ADR exists only because a human chose against the AI's recommendation (or chose an option not offered)
and gave a reason. Choosing the recommendation leaves no ADR. Without a reason, nothing is recorded.
HUMAN layer: Context and Why, told through the use case. AGENT use: `summary` and `applies-to` are what the
index shows and what recommenders match on; "Guidance" is the rule a later recommendation must follow.
-->

# {{Chosen option, as a decision: "Invitations never expire"}}

## Context

{{Who is affected and what had to be decided. Facts only, as of the decision. Two to five lines.}}

## Options

- **{{recommended option}}** — recommended by the AI: {{its reasoning, one line}}
- **{{chosen option}}** — chosen
- {{other option not chosen}} — {{one line}}

## Why

> {{The human's reason, in their own words.}}

## Guidance

<!-- What later recommendations should do differently because of this. One line per rule, precise. -->
- {{When <situation>, recommend <option kind>, because <the reason above>.}}
