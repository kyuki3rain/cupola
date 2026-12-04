# AGENTS.md

Cupola is being rebuilt as a skill distribution for an AI-native development
workflow on top of cc-sdd. See [README.md](README.md) and the user guide in
[docs/guide.md](docs/guide.md) (Japanese: [docs/guide.ja.md](docs/guide.ja.md)).

## Rules

- Do not add organization names, repository names, internal URLs, or other
  details of any project Cupola is used in. Lessons from using it come back
  generalized.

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
  single repository, a monorepo, and several repositories.
- The first version runs the whole flow — every gate, all three spec modes,
  one repository or several.
  It is built in steps that each work end to end; conveniences such as
  `cupola-next` and the board display come later.
- The method is behavior-centric: requirements define intent, tests define and
  verify behavior, AI implements. The behavior catalog and requirement-tagged
  tests are the human's interface to the system.
- No hard dependency on GitHub. Skills reach the code host and tracker only
  through the CLI's adapters, and the status of every work item is derived
  rather than stored on a board.
- Branch names, diff scopes, and change templates are internal conventions of
  the skills. Cupola installs no CI guard and no `.github/` templates.
- Humans judge only at gates (start, acceptance, release, resolution in the
  guide) and when the AI raises a decision; otherwise they only start
  work. Execution skills never ask
  questions mid-run; if a run cannot proceed without asking, the gate is in
  the wrong place. Every skill ends its report with where things stand and
  what comes next.
- Epics hold requirements, per-component contracts, and their composition. A
  spec cannot change its contract; that goes back to the epic.
- `main` is deployed and the epic is the release unit. An epic with one spec
  is treated as that spec and released by merging it; an epic with two or
  more specs always integrates on epic branches and is released by merging
  them into `main` (the release gate).
- Keep the human-facing status small: one "your turn" status per gate; phase
  details live in the progress record, not in the status.
- Every status has exactly one thing to do next, and every skill is either an
  instruction a human gives or a phase a run executes. Agreed
  work needs no further decision to start. `cupola-next` is only a
  convenience that looks the instruction up.
- Runs happen in a human's local session (unattended runs are out of scope
  for the first version). They have two levels: the session manages specs
  and sees only their states; a spec runner per spec runs its phases, each
  as a fresh agent, in the order the CLI gives. No level keeps state of its
  own, so work survives context compaction and can be picked up by anyone.
- An ADR is recorded only when a human chooses against the AI's
  recommendation; the dialogue asks why once, and later recommendations are
  written after reading the ADRs. Choosing the recommendation leaves no ADR.
- A spec runs in one of three modes: full (in an epic), fix (restores
  cataloged behavior), or catalog (records the existing behavior of an area).
- Document formats are given by the templates under `templates/`. Documents the
  AI reads are small, precise, and self-contained: stable IDs, one fact per
  entry, no narrative. Documents humans judge are told through use cases (who,
  how, what they get), without corner cases; corners belong to tests and the
  catalog. A document read by both keeps a short human layer first and the
  precise layer after it. The CLI parses only front matter, ID-led entries,
  and marker comments, never headings or prose.
- Every Cupola document records one integer, `method`. Work in flight keeps
  its method until done; documents that describe the present are moved
  forward by migrations written as code; the CLI reads the current and the
  previous method and serves each skill the template for the method it
  writes.

## Notes

- Do not link local filesystem paths outside this repository in issue bodies or
  permanent docs.

## Releasing

1. A pull request sets `version` in `package.json` (and `npm-shrinkwrap.json`) and gives the version its
   section in `CHANGELOG.md`.
2. Once it is merged, a maintainer pushes the tag `v<version>` on that commit of `main`.
3. The Release workflow checks and tests it, waits for approval in the `npm` environment, publishes to
   npm with provenance, and makes the GitHub release from the CHANGELOG section. A version with a
   prerelease part (`0.2.0-beta.1`) is published under the dist-tag `next`.
