<!--
The common skill report. Printed at the end of every skill, in the configured language.
HUMAN-facing: told in terms of the work items and what the human does next. Real IDs always; no placeholders.
Section 3 is omitted when empty, and so is any line that does not apply (the epic line for a work item outside an epic). Section 4 has exactly one of its three forms.
The headings below are fixed (translated with the configured language); `cupola status --json` supplies
sections 2 and 4, so every skill reports the same thing for the same state.
-->
## Done in this run
- {{phase}} — {{one line result}}

## Where things stand
- {{work item}}: **{{status}}** — {{whose turn: the AI's (running / stopped) | yours, at a gate or a decision}}
- epic {{epic-id}}: {{status}}

## For you to look at
- open questions: {{n}} on {{spec}} — {{question, one line each}}{{ — recommendation taken, when non-blocking}}
- needs confirmation: {{where to read the change, as `cupola status` names it}} ({{n}} items){{; explainers: <url>, … when any}}
- case drafts filed: {{case-id — one line}}
- provisional fixes: {{entry — case}}
- unverified requirements: {{IDs}}
- Cupola issue draft: {{title}} — shown below; file it yourself after reading

## Next
{{exactly one of:}}
- **Your turn ({{G1 | G2 | G3 | resolution — a gate; or a question}}):** {{what to judge}}, at {{where to read the change | the open question}}. Then: `{{command with real IDs}}`
- **Run:** `{{command with real IDs}}`
- **Nothing to push.**{{ Available when you choose: `command with real IDs` — one line each; …, when the skill lists any}}
