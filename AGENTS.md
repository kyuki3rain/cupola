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

## Decisions so far

- Distribution: the npm package `@kyuki3rain/cupola` run via `npx` (installer and
  CLI in one package). The unscoped `cupola` name on npm belongs to an
  unrelated project.
- cc-sdd is an upstream dependency, not vendored. Cupola applies only its own
  additions on top.
- English is the source of truth for skills and docs; Japanese is provided
  alongside. Output language is configurable.
- Single-repository and hub (multi-repository) modes are supported from the
  start. A single repository is treated as a hub that is also the
  implementation repository.
- The method is behavior-centric: requirements define intent, tests define and
  verify behavior, AI implements. The behavior catalog and requirement-tagged
  tests are the human's interface to the system.
- No hard dependency on GitHub. Skills reach the code host and tracker only
  through the CLI's adapters, and spec status is derived from the repository
  rather than stored on a board.
- Branch names, diff scopes, and change templates are internal conventions of
  the skills. Cupola installs no CI guard and no `.github/` templates.
- Humans act only at gates (G1–G5 in the design). Execution skills never ask
  questions mid-run; if a run cannot proceed without asking, the gate is in
  the wrong place. Every skill ends its report with where things stand and
  what comes next.
- Epics hold requirements, per-component contracts, and their composition. A
  spec cannot change its contract; that goes back to the epic.
- `main` is deployed and the epic is the release unit. Epics integrate on epic
  branches by default and are released by merging them into `main` (G4).
- Keep the human-facing status small: one "your turn" status per gate; phase
  details live in the progress record, not in the status.

## Notes

- Do not link local filesystem paths outside this repository in issue bodies or
  permanent docs.
