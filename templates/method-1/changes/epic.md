<!-- cupola:change {"kind":"epic","work":"{{epic-id}}","method":1,"revision":{{1}}} -->
## To agree

<!-- The start gate reads this section and the epic's human layer. One line each, at most five. -->
- Read the use cases and examples in [`{{epic-path}}`]({{link: the file on the change's branch as the code host shows it; when the change's url is not a web address (a host without pages), no link: write the path and "on branch <the change's branch>"}}) — {{n}} use cases, {{n}} examples.
- **Accept explicitly:** {{EA1 one line}} · {{compatibility deviation, if any}}
- **Cards:** {{n}} — {{card 1: question — open (ask: <who>, when its `ask:` names someone) | answered}} · … (merge once none is open: the change stays a draft until then; delete this line when there are none)
- **Not covered:** {{case-id}} S3 — {{reason}}
- {{conflict or risk found by the composition check, if any}}

## Related

Refs: {{case-id}}, {{case-id}}

## Composition check

<!-- An epic with one component has no composition to check: `result: n/a (one component)`, and delete the other lines. -->

- result: {{passed | passed with notes}}
- every requirement follows from contracts: {{yes}}
- undischarged assumptions: {{none | C2.a1 → EA1 (external, to accept)}}
- conflicts with running epics on the same components: {{none | <epic-id>: <contract>}}
- compatibility `required`: previous-version consumers keep working: {{yes | n/a}}

## Revision

<!-- Only for cupola-epic-revise. One line per spec. -->
| Spec | Plan | Why |
|------|------|-----|
| {{feature}} | {{continue / redesign / follow-up / drop}} | {{one line}} |
