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
  additions on top. Cupola depends on git and cc-sdd and on nothing else.
- English is the source of truth for skills and docs; Japanese is provided
  alongside. Output language is configurable.
- [docs/model.md](docs/model.md) is the source of truth for the design; the guide
  teaches it, and this list keeps only the decisions that govern changes to it.
- The method works in components, not repositories. Epics, specs, contracts,
  runbooks, and catalogs are per component; configuration maps each component to a
  repository and a path. Skills see only components; the CLI handles a
  single repository, a monorepo, and several repositories.
- The method is behavior-centric: requirements define intent, tests define and
  verify behavior, AI implements. The behavior catalog and requirement-tagged
  tests are the human's interface to the system.
- There are three kinds of work: an epic (changes what the system does), a
  catalog (records what one component does today), and an operation (follows a
  released runbook). A case, a need with how to tell it is met, is the optional
  layer above them: any work can serve several cases, and a case can be met by
  several works. A case is backlog until a person marks it ready (on GitHub, the
  `ready` label); anyone, the AI included, may add to the backlog, and the AI
  drafts epics only for ready cases.
- A catalog records everything a component does, as the code does it, and pins
  it with tests. What looks wrong is not left out: it becomes a case candidate,
  filed in the backlog for a person to make ready or withdraw. A catalog never
  creates an epic.
- An epic is made of specs. A spec has a mode (full through cc-sdd, or light) and a
  delivery (deploy, or operation, which writes a runbook). The AI proposes the
  mode and a person sees it at G1; light moves to full when it is not enough.
- Humans judge only at three gates and when the AI raises a decision. G1 (start)
  is passed by every epic, however small (a trial, settled: never skipped). G2
  (acceptance) is passed by each spec and each catalog. G3 (release) is passed by
  an epic with two or more specs. A catalog passes only G2; an operation passes
  no gate. Only the merge answers a gate; approving a pull request does not.
- `main` is deployed and the epic is the release unit. With one spec, its G2 is
  the release. With two or more, specs merge into the epic's branches and G3
  merges them into `main`. The release has one fixed order, deploy then
  runbooks, and an epic is released once; a change that needs another order is
  two epics.
- Everything people and the AI say to each other is one concept, the message.
  Hold is the only way a person stops a work, and it takes effect only when the
  person confirms how it was read: words never move a work, only fixed choices
  do. AI to person messages are non-blocking by default and block only when a
  wrong guess would be expensive; a blocking message no one planned for means a
  gate is in the wrong place. Execution skills never ask questions mid-run.
- An ADR is recorded only when a human chooses against the AI's
  recommendation; the choice carries its reason, and later recommendations are
  written after reading the ADRs. Choosing the recommendation leaves no ADR.
- The only state is an append-only event log on a branch of the hub repository.
  Everything else is derived, never stored: statuses, open messages, whose turn
  it is, gates passed, who holds what. Agreements (epics, specs, runbooks,
  catalogs, ADRs) stay in the repositories as documents.
- Code hosts and trackers are reached only through adapters, in abstract terms
  (presentations out; choices in). From a host Cupola reads only its fixed
  actions (merges, reviews that request changes, labels, closes), never comments
  or reactions; words, and answers to questions with options, are given in a
  session. The log and the merges read from
  git are enough for the gates, so a plain git server works with `cupola status`
  as its window. There is no server; unattended runs are out of scope.
- Exclusive use (shared e2e environments, a component's catalog, the right to
  run a work) is requests in the log, granted in commit order, waited for with
  `wait`. Nothing is released automatically; a person frees a holder.
- Runs happen in a human's local session. They have two levels: the session
  manages specs and sees only their states; a spec runner per spec runs its
  phases, each as a fresh agent, in the order the CLI gives. No level keeps
  state of its own, so work survives context compaction and can be picked up by
  anyone.
- Every skill is either an instruction a human gives or a phase a run executes
  (`cupola-phase-*`). `cupola` is the front door that routes anything to the
  skills: `cupola-case`, `cupola-epic`, `cupola-catalog`, `cupola-operate`,
  `cupola-talk`, `cupola-run`, `cupola-resolve`, `cupola-adr`, `cupola-init`,
  `cupola-e2e-setup`. Every skill ends its report with where things stand and
  what comes next.
- Document formats are given by the templates under `templates/`. Documents the
  AI reads are small, precise, and self-contained: stable IDs, one fact per
  entry, no narrative. Documents humans judge are told through use cases (who,
  how, what they get), without corner cases; corners belong to tests and the
  catalog. A document read by both keeps a short human layer first and the
  precise layer after it. The CLI parses only front matter, ID-led entries,
  and marker comments, never headings or prose.
- Hotfixes are out of scope: Cupola has no fast path, and an urgent fix is done
  outside it. Branch names, diff scopes, and change templates are internal
  conventions of the skills; Cupola installs no CI guard and no `.github/`
  templates.
- Every Cupola document and event records one integer, `method`, so that a
  second method can be told from the first. No migration exists, because none is
  needed until a real second method does; when it does, work in flight keeps its
  method until done and documents that describe the present are moved forward.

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
