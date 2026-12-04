---
kind: card
method: 1
card: {{n}}                     # 1, 2, … within this work item (or epic); never reused; the file is <n>-<slug>.md
type: decision                 # decision | direction | stop-fix | looks-wrong
about: [{{E2 | X3 | C1 | U1 | EA1 | <catalog-id> | operations.<item> | A4}}]
because: {{requirement-meaning | unacceptable-failure | one-way-door | operations | contract | pointless | not-a-fix | looks-wrong}}
recommended: A
options:                       # id → what the CLI does when it is chosen
  A: continue                  # continue | revise-epic | abort | to-case | keep-as-is | known-issue | leave-out
  B: continue
ask: []                        # optional: who should answer — logins (without @) or roles, free text; empty when nobody is named
answer:                        # written by cupola-decide: an option id, or `other`
explainer:                     # optional: URL of the explainer page
adr:                           # written by cupola-decide when the answer is not `recommended` and a reason was given
---

<!--
HUMAN layer: a person answers this without opening anything else.
- The question is one real question ending in "?", in terms of what users do and see.
- Context first: who is affected and how it shows up for them. At most five lines. No code, no corner cases.
- 2–4 options, mutually exclusive. Each says what users will experience and what it costs. Exactly one is recommended.
- cupola-decide writes `answer` and the "Answer" section; the author of that commit is who answered. Answers
  are recorded only through cupola-decide, never read from comments on the change.
- `ask` names who should answer, when the configuration, the steering, or the epic names someone responsible
  for the component or topic the card is about (an owner, a team, a role); otherwise it stays empty. It only
  addresses the card: anyone may answer it.
- The PRECISE content (exact semantics adopted) is written by the next run into requirements.md as a D# entry,
  not here.
- An EPIC's card (in <epic>/cards/, for the start gate) is read on its own by people who have not read the epic: the context
  says what the epic is about. It is a `decision` whose options all `continue` (the answer is reflected in the
  epic), and it adds a line on what the answer changes (the U#, X#, E#, C#, diagrams).
-->

# {{Question, ending in "?"}}

{{Context: who is affected, what they are doing, and why the AI cannot decide this on its own (one line, from `because`).}}

## A {{option, short}} — recommended

{{What users experience. What it costs or rules out later.}}

## B {{option, short}}

{{What users experience. What it costs or rules out later.}}

## Answer

<!-- Written by cupola-decide. The human's own words are quoted, not paraphrased. -->
