---
kind: epic
method: 1
id: {{epic-id}}                 # kebab-case name, never reused; also the folder's name (<epic-id>/epic.md)
title: "{{one line: who can do what once this is done}}"   # inside the quotes, write \" for a quote
cases: [{{case-id}}]
compatibility: required         # required | not-required; the operations profile's default unless a reason is given in "To accept"
specs:                          # one per spec; `after` = this spec's design waits for those specs' designs
  - component: {{component}}    # feature name is derived: <epic-id>-<component>, then -2, -3, … for follow-ups
  - component: {{component}}
    after: [{{component}}]
procedures:                     # optional: runbooks a human carries out after the specs are released (no specs: once agreed), in this order, one execution each
  - runbook: {{runbook-id}}     # <paths.runbooks>/<id>/runbook.md, reused or written with this epic. No specs: only procedures
    params: {{{name}}: {{value}}}  # the value of each param the runbook declares; omit when it declares none
---

<!--
FORMAT NOTES (for agents; delete nothing above the first heading)
- Two layers. Everything before the precise-layer marker line (below) is the HUMAN layer:
  read at the start gate, told through use cases (who, how, what they get). No corner cases there.
- After that line is the PRECISE layer for agents and the CLI: contracts, composition,
  revisions. One fact per line, stable IDs, no narrative.
- An ENTRY is a heading whose first token is an ID (U1, X1, E1, EA1, C1, R2), followed by
  one statement paragraph and `- key: value` bullets. Keys are English and fixed; values are in
  the configured language. The CLI finds entries by ID, never by section heading, so section
  headings may be translated.
- IDs are numbered within this epic and never renumbered or reused, even when an entry is removed
  (write `- removed: <reason>` instead of deleting it after the start gate).
- A single-component epic has no C# entries and no Composition: its E# entries are its contract.
-->

# {{title}}

{{Two or three sentences, as if it already shipped: who can now do what, and what they get.}}

## Cases

<!-- One line per case: `<case-id>` — facts separated by ` · `. A fact is `S# → U# (E#, …)` or `**S# not covered**: <reason>`.
     Coverage itself comes from each E#'s `covers:`; every S# no E# covers appears here as not covered. -->
- `{{case-id}}` — S1 → U1 (E1) · S2 → U2 (E2, E3) · **S3 not covered**: {{reason}}

## Use cases

```mermaid
flowchart LR
  actor1([{{Actor}}]) --> U1[U1 {{use case}}]
  actor2([{{Actor}}]) --> U2[U2 {{use case}}]
```

## U1 {{use case, as an action: "Share a list by email"}}

{{One short paragraph: who does it, how, and what they get. Main path, plus the failures a user would notice. Nothing finer.}}

```mermaid
sequenceDiagram
  actor P as {{Actor}}
  participant A as {{component}}
  participant B as {{component}}
  %% Every message between components starts with the contract ID it belongs to.
  %% Keep to conservative syntax (participant/actor, ->>, -->>, alt/else/opt, Note); no ";" in labels.
  P->>A: {{what the person does}}
  A->>B: C1 {{message, with the shape of the data}}
  alt {{normal}}
    B-->>A: C1 {{result}}
  else {{failure or empty, as the user would meet it}}
    B-->>A: C1 {{how it is represented}}
  end
  A-->>P: {{what the person sees}}
```

### X1 {{example name: the situation in a few words}}
- given: {{state, with concrete values}}
- when: {{the action}}
- then: {{what the person observes}}
- verify: {{acceptance <component> | acceptance-check}}

### E1 {{requirement: behavior of the whole, as the user sees it}}
- examples: X1
- covers: {{case-id}}#S1
- verify: {{acceptance <component> | acceptance-check | spec-tests | e2e | procedure <runbook> | none: <what is done instead>}}

<!-- verify: acceptance <component> / acceptance-check = by the examples listed; spec-tests = by the specs' own
     tests, for a requirement no example illustrates (such as kept behavior); e2e = end to end on the
     repository's e2e environments (.kiro/steering/e2e.md), from the examples listed when any — by the spec's
     e2e phase in an epic with one spec, by the acceptance check otherwise; procedure <runbook> = by the
     checks of that runbook's steps when a human carries it out; none: = not by tests. -->

<!-- Requirements that keep current behavior ("must not break") are E# entries too, with `- keeps: <catalog-id>, …`. -->

## To accept

<!-- Everything a human must accept explicitly at the start gate, beyond the use cases. Omit empty subsections. -->

### EA1 {{external assumption: what we rely on that no contract discharges}}
- on: {{external service, provider, clock, …}}
- if-wrong: {{what users would see}}

**Compatibility:** {{only when it differs from operations.md: the value and why}}

**Out of scope:** {{case criteria or ideas left out, each with a reason}}

**Drafted cases:** {{with compatibility `required` and an old form kept for consumers on the previous version: the case that removes it, filed when the epic is done. Leave this out when nothing old is kept, as when the change only widens what is accepted}}

## Decisions

<!-- Every point this epic settled that a human might settle differently, one line each: what it is, what was
     adopted, and how. `card <n>` = put to the start gate as cards/<n>-<slug>.md (open until answered; once answered, the
     line says what was chosen and the epic above follows it). `assumed` = the recommendation, adopted without a
     card: listed so that the start gate can challenge it. What follows from an answer is written in the epic, never only in
     its card. -->
- {{point}} — {{what was adopted}} (card {{n}})
- {{point}} — {{what was adopted}} (assumed)

<!-- precise layer -->

## Contracts

<!-- One entry per contract, grouped by component. Written only in terms of that component's interface.
     a# = what it relies on (assumption); g# = what it promises when the a# hold (guarantee).
     rev is the revision that last changed the entry (1 = as first agreed, 2 = changed by R2, …);
     specs record the rev of each contract they implement. -->

### C1 {{component}} — {{interface name}}
- rev: 1
- a1: {{assumption, precise}}
- g1: {{guarantee, precise: shapes, empty and failure representations visible in the diagrams}}
- g2: {{guarantee}}

## Composition

<!-- One line per fact. `E# <= C#.g#, …`: those guarantees together imply the requirement.
     `C#.a# <= C#.g# | EA# | <catalog-id>`: what discharges each assumption. Every E# and every a# appears once. -->
- E1 <= C1.g1, C2.g1
- C2.a1 <= C1.g2
- C1.a1 <= EA1

## Revisions

<!-- Added by cupola-epic-revise only. One entry per revision; one line per spec affected.
     plan: continue | redesign | follow-up | drop -->

<!--
### R2 {{what changed and why, one line}}
- changed: C1, E2
- {{component}}: redesign
- {{component}}: continue
-->
