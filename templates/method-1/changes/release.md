<!-- cupola:change {"kind":"release","work":"{{epic-id}}","repo":"{{owner/repo}}","order":{{1}},"of":{{3}},"method":1} -->
## Release

<!-- Release reads only this. -->
- Merge order: **{{1}} of {{3}}** — {{repo A}} → {{repo B}} → {{repo C}}. Merge this after {{previous}} is deployed.
- Between merges: {{compatibility required: nothing breaks; old form marked deprecated | not-required: <what is broken, for how long>}}
- {{for unacceptable failures: the cases' "solved" criteria to confirm, one line each}}
- If this release fails midway: {{bring it to cupola-intake | roll back per operations.md `rollback`}}

## Related

Refs: epic `{{epic-id}}` · cases {{case-id}}

## What ships

- specs: {{feature (component)}}, …
- requirements: {{E1, E2}} → system catalog {{area.name}}, …
- acceptance check: {{passed on <env>, <date>}} — {{n}} examples across components

## Left for later

- split-off cases: {{n}} · provisional fixes: {{n}} ({{entries}})
- removal cases filed when the epic is done: {{case draft titles}}
