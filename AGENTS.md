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

## Notes

- Do not link local filesystem paths outside this repository in issue bodies or
  permanent docs.
