---
kind: e2e
method: 1
components: [{{component}}]       # components of this repository that have entries below
---

<!--
E2E profile of this repository. Built and kept by `cupola-e2e-setup` (dialogue); read by `cupola-e2e-test`
and by the CLI, which manages locks for shared environments. Project-owned.
- HUMAN layer: one line per component — how it is verified, on which environments, what stays manual.
- PRECISE layer (after `<!-- precise layer -->`): one ENTRY per environment, ID `<component>.<environment>`.
  The CLI reads `kind` and `pool`; everything else is read by agents. Never write secrets here — only where
  they live.
-->

# E2E profile

## How each component is verified

- **{{component}}** — {{how it is verified end to end, on which environments, and what stays manual}}

<!-- precise layer -->

## Environments

### {{component}}.{{environment}}
{{What the environment is, in one line.}}
- kind: {{emulator | isolated | shared}}
- covers: {{other components whose code this environment runs, e.g. the libraries a service bundles; omit when none}}
- pool: {{pool name — shared environments of the same kind that a check may take interchangeably; omit otherwise}}
- target: {{how a command selects this target explicitly, e.g. `--target staging`}}
- check-target: {{command that verifies the selected target before anything runs; stop when it does not match}}
- run: {{command that runs the checks on this target — all of them, or the script files given — e.g. `e2e/run.sh [script…]`}}
- auth: {{how to authenticate, and where the secrets live (never the secrets)}}
- deploy: {{command, or "not needed"}}
- teardown: {{command, or "nothing to remove"}}
- cleanup: {{rules for what checks create, e.g. prefix `e2e-<spec>-`, removed by …}}
- cannot-verify: {{what this environment does not reproduce faithfully, one per item; `;`-separated}}
- limits: {{cost, quotas, shared-resource rules}}
- proven: {{YYYY-MM-DD — the check that passed end to end, including cleanup}}

## Forbidden

- {{component}}: {{environment or account that must never be targeted}} — {{why}}

## Scripts

- {{component}}: {{path to committed e2e scripts}} — tag `@req <id>` in a comment on each check — CI covers: {{what CI already verifies, so e2e does not repeat it; `no CI` when there is none}}
