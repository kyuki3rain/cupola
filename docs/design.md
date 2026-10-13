# Cupola design

[日本語](design.ja.md)

This document describes what Cupola is, the development method it implements,
and how it is packaged and installed. It is the starting point for the rewrite;
details that are not decided yet are listed under [Open questions](#open-questions).

## 1. What Cupola is

Cupola distributes a development method for AI-native teams, together with the
Claude Code skills that run it. It has four parts.

| Part | Contents |
|------|----------|
| Method | Issue and PR types, human gates, the release policy, and the rules the AI follows when it decides on its own. **This is the product.** The skills are one implementation of it. |
| Skills | `cupola-*` skills that run the method. Spec generation and implementation are delegated to [cc-sdd](https://github.com/gotalab/cc-sdd) (`kiro-*` skills). |
| CLI | `npx @kyuki3rain/cupola`. Installs and updates everything, and performs the deterministic operations the skills need (status tracking, PR lookup, configuration checks). |
| Templates | Issue and PR templates, the guard workflow, ADR scaffolding, and steering templates. |

The method and skills come from a multi-repository product team where they are
in daily use. This rewrite removes everything specific to that team.

## 2. The method

### 2.1 Roles

**Humans do not review code.** They read what the AI reports — summaries,
assumed requirements, and test results — and when something feels off, they
realign the premises with the AI. Humans act only at gates where someone has to
take responsibility:

- agreeing on requirements when work is started (case and epic),
- merging PRs,
- approving the release of work that touches an *unacceptable failure*
  ([2.7](#27-release-policy)).

Everything else is done by skills.

### 2.2 Issue types

| Type | What it is | Lives in |
|------|-----------|----------|
| `case` | A problem worth solving. **Never contains a solution.** Has observable criteria for "solved". | hub |
| `epic` | An approach that solves one or more cases. Holds acceptance criteria, including current behavior that must not break. | hub |
| `spec` | A unit of execution and status tracking. Registered as a sub-issue of its epic. | the implementing repository |

- case ↔ epic is many-to-many. An epic lists its cases in its body.
- epic → spec uses GitHub sub-issues, which can cross repositories.
- **A case is not closed when its epics are done.** Whether the problem is gone
  is a separate judgment, made by a human.
- Only problems with actual impact become cases.

### 2.3 PR types

| Type | Branch | Contents | Diff scope |
|------|--------|----------|-----------|
| `adr` | `adr/<slug>` | A decision record | `adr/` only |
| `design` | `spec/design/<feature>` | `brief.md`, `requirements.md`, `design.md`, `research.md`, `spec.json` | those five files only |
| `impl` | `spec/impl/<feature>` | `tasks.md`, the implementation, and **the spec updated to match the implementation** | not limited |
| `doc` | `doc/<description>` | Developer documentation (`docs/`, `architecture/`, steering, entry documents) | documentation paths only |

`chore/<description>` and `release/<version>` exist for work outside the method
and are not checked beyond the branch name.

A guard workflow rejects PRs whose branch name matches none of these, PRs that
touch files outside their diff scope, `spec/*` branches whose feature name does
not match the spec directory, and `impl` PRs with unchecked tasks.

PR bodies are reports, not logs:

| Section | Contents |
|---------|----------|
| Related issues | `Refs #N`. Never `Closes` — specs are closed by `cupola-complete`. |
| Summary | What and why, in two or three lines |
| Needs confirmation | Decisions made without asking, and points that could not be verified |
| Not done | What was left out, intentionally or not |
| Verification | What needed checking, how it was checked, and the result — mapped to requirement IDs |

### 2.4 Specs follow the implementation

Specs describe what the system actually does. If the AI implemented something
differently from what the design said, the spec is updated to match, **in the
same impl PR**, so the human sees "this is how the spec changed" at the merge
gate. If the result differs from what a human wanted and that slipped through,
it is released, and the fix starts as a new case.

To keep the human gate meaningful when nobody reads code:

- The PR summary is written by a separate agent from the diff and the spec, not
  from the implementer's own report.
- Acceptance tests are derived from requirement IDs by a separate agent, and
  results are reported per requirement ID.

### 2.5 Deciding without asking

After requirements are agreed at the start, the AI fills gaps on its own.
**80% that the AI moves forward automatically is preferred over 100% that waits
for a human.**

- **Assumed requirements.** When the AI decides something a human did not
  specify, it records it in `requirements.md` with an ID (`A1`, `A2`, …), the
  basis, the impact if wrong, and how to override it. The design links to it
  as `(assumption A#)`. Humans review this table instead of the code.
- **Design principles.** YAGNI, KISS, fail-safe, foolproof, least privilege,
  DRY, least surprise — with a fixed priority order for conflicts. Defaults are
  installed into steering and may be changed per project.
- **Review triage.** Each review finding is classified as: (0) already
  answered by the model, (1) derivable from requirements and principles — fix
  it, (2) a gap in requirements — add it as an assumption or decline it based
  on whether failures would be noticed and reversible, (3) important — ask a
  human only in *confirm mode*, otherwise proceed with the default and report.
- **Review termination.** A review loop ends when no finding derivable from
  requirements and principles remains — not when the reviewer stops producing
  comments.

### 2.6 Traceability from case to epic

When an epic is created, each "solved" criterion of its cases is mapped to the
epic's acceptance criteria. Unmapped criteria are reported. Most cases of "the
epic is done but the case is not solved" are visible at this point.

### 2.7 Release policy

**A finished epic is released.** Some loss of quality is accepted in exchange
for speed, as long as failures would be noticed and can be reverted.

The exception is work that touches an **unacceptable failure** declared in the
project's operations profile ([5.1](#51-operations-profile)) — for example data
loss, security, public contracts such as published SDK APIs or data formats,
or removing something users rely on. Those epics wait for a human to check the
case's "solved" criteria before release.

Feature flags are not part of the default flow. They are an option for the
exceptions above when holding a release is not acceptable.

Releasing fast requires being able to roll back quickly, notice failures, and
open a case with little effort. `cupola init` asks how each of these is done.

## 3. Topology

Every project has a **hub** — the repository that holds cases, epics, and
ADRs — and one or more **implementing repositories** that hold specs and code.

- **Single-repository mode**: the hub is the implementing repository.
- **Hub mode**: a separate hub repository, with implementing repositories
  cloned under it (plain clones, not submodules).

Skills do not branch on the mode. They ask "is the hub this repository or
another one?" and resolve paths and repository names from configuration.

## 4. Configuration

`.cupola/config.json`, committed. In hub mode the same file is distributed to
every repository.

```json
{
  "version": 1,
  "language": "ja",
  "hub": "acme/acme-project",
  "repos": [
    { "name": "core", "repo": "acme/acme-core", "role": "API and infrastructure" },
    { "name": "web",  "repo": "acme/acme-web",  "role": "Web UI" }
  ],
  "tracker": {
    "kind": "github-projects",
    "owner": "acme",
    "project_number": 12,
    "spec_status_field": "Spec Status",
    "spec_status_values": {
      "ready": "Ready", "design": "Design", "impl": "Impl", "doc": "Doc", "done": "Done"
    }
  },
  "review": { "reviewer": "copilot", "confirm_mode": false },
  "models": { "subagent": "sonnet" },
  "guard": { "doc_extra_paths": ["mkdocs.yml"] }
}
```

| Key | Meaning |
|-----|---------|
| `language` | Language of generated issues, PRs, specs, and docs. Passed to cc-sdd. |
| `hub` | `owner/name` of the hub. In single-repository mode it is the repository itself. |
| `repos` | Implementing repositories. `name` is the clone directory under the hub and the short name used in messages. `role` is used when deciding where a spec goes. In single-repository mode there is one entry. |
| `tracker` | `github-projects` to keep a `Spec Status` field on a Projects board, or `none`. IDs are never stored; they are looked up by name at run time. |
| `review.reviewer` | `copilot` (GitHub Copilot code review) or `subagent` (a Claude subagent reviews the diff). |
| `review.confirm_mode` | Default for confirm mode ([2.5](#25-deciding-without-asking)). Can be overridden per run. |
| `models.subagent` | Model passed to subagents. Omit to inherit. |
| `guard.doc_extra_paths` | Extra files that `doc` PRs may touch. |

`cupola doctor` validates this file. Skills stop when it is missing; they never
fall back to defaults, to avoid writing to the wrong board or repository.

## 5. Steering

Steering lives in `.kiro/steering/` and **belongs to the project**. Cupola
creates it during `init` and never overwrites it afterward.

| File | Contents | Origin |
|------|----------|--------|
| `product.md`, `tech.md`, `structure.md` | cc-sdd's standard steering | drafted by `kiro-steering`, confirmed by a human |
| `operations.md` | Operations profile, unacceptable failures, release and rollback | **interview with a human during `init`** |
| `principles.md` | Design principles and their priority | Cupola's defaults, editable |

In hub mode, project-wide steering (`operations.md`, `principles.md`) lives in
the hub and repository-specific steering lives in each repository. A spec
inherits the project's operations profile and overrides only what differs.

Skills reference steering instead of restating its content.

### 5.1 Operations profile

Items: lifetime and frequency, who runs it, inputs, expected outputs and side
effects, irreversibility, impact of failure, concurrency, constraints, and
**unacceptable failures**. Each item is marked *confirmed*, *estimated*, or
*unset*. Estimated and unset items are treated conservatively: safe side for
irreversible operations, and "add nothing that is not required" otherwise.

## 6. Skills

| Skill | Role |
|-------|------|
| `cupola-case` | Turns a rough description into a case. Removes solutions. |
| `cupola-epic-create` | Creates one epic and its specs from cases. Decides what to bundle and what to split. Builds the case-to-epic criteria map. |
| `cupola-epic-update` | Adds gaps or regressions found during work to a running epic. |
| `cupola-adr` | Decides whether a decision should be recorded (a human chose among options, gave reasons, and the reasons generalize) and opens an ADR PR if so. |
| `cupola-spec-design` | Runs cc-sdd from brief to design and opens a design PR. |
| `cupola-spec-impl` | Runs cc-sdd tasks and implementation, updates the spec to match, and opens an impl PR. |
| `cupola-review` | Drives the configured reviewer to termination ([2.5](#25-deciding-without-asking)) and confirms CI is green. |
| `cupola-doc` | Decides whether developer docs are affected and opens a doc PR if so. |
| `cupola-complete` | Closes the spec, completes the epic when all its specs are done, and proposes — never performs — closing cases. |
| `cupola-steering` | Maintains `operations.md` and `principles.md`. |
| `cupola-e2e-test` | **Owned by each repository.** `init` installs a stub; only the name is fixed. |

No skill merges. Humans merge.

Changes from the original skills:

- Organization, repository, and board names come from configuration.
- Review triage, termination, and confirm mode follow [2.5](#25-deciding-without-asking).
- Assumed requirements and the operations profile are part of requirements.
- `cupola-epic-create` builds the case-to-epic criteria map.
- The spec catch-up moves from the doc PR into the impl PR.
- PR summaries are written by a separate agent.
- GitHub Copilot is optional.
- Repeated procedures (status sync, PR lookup by `Refs #N`) move into the CLI.

## 7. Package and CLI

Package `@kyuki3rain/cupola`, binary `cupola`, written in TypeScript for the
current Node.js LTS.

| Command | Purpose |
|---------|---------|
| `cupola init` | Interactive setup ([8](#8-init)) |
| `cupola update` | Update Cupola-managed files and re-apply cc-sdd |
| `cupola doctor` | Validate configuration, authentication, GitHub setup, and drift of managed files |
| `cupola workspace setup` | Hub mode: clone repositories and write `additionalDirectories` to each `.claude/settings.local.json` |
| `cupola adr index` | Regenerate the ADR index |
| `cupola spec status <issue> [--sync] [--set <state>]` | Read, reconcile, or set `Spec Status` |
| `cupola spec prs <issue>` | List PRs that reference a spec, classified by type |

The last two are called by skills. Their exact interface is decided while
porting the skills.

### 7.1 Installed files

| Path | Owner | Notes |
|------|-------|-------|
| `.claude/skills/cupola-*/` | Cupola | Overwritten by `update` |
| `.claude/skills/kiro-*/`, `.kiro/settings/` | cc-sdd, patched by Cupola | Re-applied by `update` |
| `.claude/skills/cupola-e2e-test/` | project | Stub created once |
| `.kiro/steering/` | project | Created once |
| `.cupola/config.json` | project | |
| `.cupola/manifest.json` | Cupola | Hashes of managed files, to detect local edits |
| `.github/ISSUE_TEMPLATE/`, `.github/pull_request_template.md`, `.github/workflows/cupola-guard.yml` | Cupola | |
| `adr/TEMPLATE.md`, `adr/README.md` | Cupola (template), generated (index) | hub only |
| `CLAUDE.md` | project | Cupola maintains only a marked section |

`update` refuses to overwrite a managed file that was edited locally, and shows
the diff instead.

### 7.2 cc-sdd integration

cc-sdd is a dependency, not vendored. Cupola pins a cc-sdd version, runs it into
a temporary directory with the configured language, copies `kiro-*` skills and
`.kiro/settings/` into the project, and applies a small set of declarative
patches. Running it into a temporary directory keeps cc-sdd from overwriting
`CLAUDE.md`; Cupola merges the relevant section itself.

The only patch known today sets `disable-model-invocation: false` on
`kiro-impl` and `kiro-discovery`, so that `cupola-*` skills can invoke them.
It will be proposed upstream.

## 8. Init

`cupola init` asks for what it cannot detect, and reports what it changed.

1. **Detect**: git remote, existing cc-sdd or Cupola installation, `gh`
   authentication, language.
2. **Topology**: single-repository or hub mode. In hub mode, the list of
   implementing repositories and their roles.
3. **Tracker and reviewer**: whether to use a Projects board, and which
   reviewer.
4. **Install**: cc-sdd, skills, templates, guard workflow, configuration.
5. **GitHub setup**: labels (`type:case`, `type:epic`, `type:spec`); with a
   board, the `Spec Status` field. Settings that cannot be made through the API
   are printed as manual steps.
6. **Steering**: `kiro-steering` drafts `product.md`, `tech.md`, and
   `structure.md` from the existing code. Then an interview fills
   `operations.md` — above all, the unacceptable failures and how releases are
   rolled back — and `principles.md` is installed with defaults.
7. **Dry run**: validates that a case can be turned into an epic with the
   current configuration, without creating anything.

## 9. Migration of the original project

The original project becomes the first adopter: it replaces its own
distribution scripts with `cupola update` and `cupola workspace setup`, and its
configuration with the schema above. Gaps found there become cases in this
repository.

## Open questions

- Whether a `cupola-release` skill is needed, and what it does beyond checking
  for unacceptable failures.
- Whether Projects automations (adding sub-issues to the board) can be set up
  through the API, or must stay a manual step.
- How `cupola update` handles a cc-sdd upgrade that conflicts with a patch.
- Support for agents other than Claude Code. cc-sdd supports many; Cupola
  starts with Claude Code only.
- How the guard workflow is shared in hub mode: copied into each repository, or
  referenced as a reusable workflow.
