# AGENTS.md

Cupola is being rebuilt as a skill distribution for an AI-native development
workflow on top of cc-sdd. See [README.md](README.md) and the design in
[docs/design.md](docs/design.md) (Japanese: [docs/design.ja.md](docs/design.ja.md)).

## Current state

- The repository was reset; the previous Rust implementation lives at the
  `legacy-v0.1.0` tag and the `legacy` branch. Do not port code from it unless
  asked.
- The skills being generalized originate from a private project. Do not copy
  organization names, repository names, or internal URLs from that source into
  this repository.
- [docs/origin.md](docs/origin.md) ([docs/origin.ja.md](docs/origin.ja.md)) records that project's flow and trial
  operation, anonymized. It describes the past, not Cupola; keep everything
  about Cupola itself in the design, and keep the two from contradicting.

## Decisions so far

- Distribution: the npm package `@kyuki3rain/cupola` run via `npx` (installer and
  CLI in one package). The unscoped `cupola` name on npm belongs to an
  unrelated project.
- cc-sdd is an upstream dependency, not vendored. Cupola applies only its own
  additions on top.
- English is the source of truth for skills and docs; Japanese is provided
  alongside. Output language is configurable.
- The method works in components, not repositories. Epics, specs, contracts,
  and catalogs are per component; configuration maps each component to a
  repository and a path. Skills see only components; the CLI handles a
  single repository, a monorepo, and several repositories. The single
  repository is built first, with the multi-repository fan-out right after
  (the first adopter uses several repositories).
- The method is behavior-centric: requirements define intent, tests define and
  verify behavior, AI implements. The behavior catalog and requirement-tagged
  tests are the human's interface to the system.
- No hard dependency on GitHub. Skills reach the code host and tracker only
  through the CLI's adapters, and the status of every work item is derived
  rather than stored on a board.
- Branch names, diff scopes, and change templates are internal conventions of
  the skills. Cupola installs no CI guard and no `.github/` templates.
- Humans judge only at gates (G1–G5 in the design); otherwise they only start
  work. Execution skills never ask
  questions mid-run; if a run cannot proceed without asking, the gate is in
  the wrong place. Every skill ends its report with where things stand and
  what comes next.
- Epics hold requirements, per-component contracts, and their composition. A
  spec cannot change its contract; that goes back to the epic.
- `main` is deployed and the epic is the release unit. An epic with one spec
  is treated as that spec and released by merging it; an epic with two or
  more specs always integrates on epic branches and is released by merging
  them into `main` (G4).
- Keep the human-facing status small: one "your turn" status per gate; phase
  details live in the progress record, not in the status.

## Notes

- Do not link local filesystem paths outside this repository in issue bodies or
  permanent docs.
