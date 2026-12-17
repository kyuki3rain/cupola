# Cupola guide

Cupola is a development flow for working with AI agents: a **harness** that keeps the AI on a path, and
a **software factory** around it that takes a request to a release. Its method is behavior-centric:

- **Requirements define intent.** People say what the system should do, as use cases.
- **Tests define and verify behavior.** The AI writes tests that pin each requirement down, and the
  **behavior catalog** keeps what the system promises, one line per behavior, each tied to its tests.
- **AI implements.** Once started it works through to the next gate and never stops to ask.
- **People judge at gates.** Three points fixed in advance, and nowhere else unless the AI raises a
  decision. You judge by what the system does, not by reading code.

It runs in [Claude Code](https://claude.com/claude-code) as `cupola-*` skills with a small CLI for the
mechanical parts. Specs and implementation go through [cc-sdd](https://github.com/gotalab/cc-sdd).
This guide teaches how to work with it; [model.md](model.md) is the design.

- [Before you start](#before-you-start)
- [Setting up a project](#setting-up-a-project)
- [The front door: `cupola`](#the-front-door-cupola)
- [A first epic](#a-first-epic)
- [Specs](#specs)
- [The three gates](#the-three-gates)
- [Talking to the AI](#talking-to-the-ai)
- [Cases and resolution](#cases-and-resolution)
- [Catalogs](#catalogs)
- [Operations and runbooks](#operations-and-runbooks)
- [Decisions: ADRs](#decisions-adrs)
- [Hosts and adapters](#hosts-and-adapters)
- [Trust](#trust)
- [Verifying on a running system](#verifying-on-a-running-system)
- [Several repositories](#several-repositories)
- [Configuration](#configuration)
- [Commands](#commands)
- [What changed from the earlier method](#what-changed-from-the-earlier-method)

## Before you start

- Node.js 24 or later, and git.
- [Claude Code](https://claude.com/claude-code).
- A repository with an origin. On GitHub, also the GitHub CLI (`gh`) signed in to it. A repository on
  any other git server needs nothing but git and its origin.

Cupola depends on git and cc-sdd and on nothing else. A code host and a tracker are reached only through
adapters ([Hosts and adapters](#hosts-and-adapters)).

## Setting up a project

In the repository, new or existing:

```sh
npx @kyuki3rain/cupola init
```

This writes `.cupola/config.json` (the whole repository as one component) and installs the skills and
cc-sdd. Then, in Claude Code:

```
cupola-init
```

`cupola-init` is a short dialogue. It reads the repository, proposes what the code tells it, and asks
only the rest, one question at a time with a recommendation:

1. **Components**: the parts that are built, deployed, or owned apart, or the whole repository as one.
2. **Host, tracker, trusted people, language, time zone.**
3. **Tools**: the Claude Code permissions runs need and the code host's settings, each applied only if
   you say yes.
4. **Steering**: short documents the AI reads before every task (what the product is, how it is operated,
   the principles of the work).
5. **Your existing agent knowledge**, and where each part goes.

Nothing is committed for you: review the working tree, commit it on a branch, and merge it. Setting up is
outside the flow: no gate, nothing in the log. To update Cupola later: `npx @kyuki3rain/cupola@latest
update`, then commit.

For an existing project, record how an area behaves today with `cupola-catalog <component>` first
([Catalogs](#catalogs)), so later work can tell a regression from a change.

## The front door: `cupola`

`cupola` is the one skill to remember. Everything it leads to can also be called directly.

- **With no argument** it shows whose turn it is and the one thing to do next, for every piece of work.
- **With words** it routes them to the skill that fits: "add CSV export to the API" becomes
  `cupola-epic`; "people cannot find their lists" becomes `cupola-case`; "wait, I want to change this"
  goes to `cupola-talk`. A question about how the system behaves is answered from the code and the
  catalog, and changes nothing.

Every skill ends its report with where things stand and exactly one thing that comes next.

## A first epic

An **epic** is a change to what the system does. Adding a feature, fixing a bug, refactoring, and
upgrading a dependency are all epics.

1. **Ask.** Tell `cupola` what you want: `cupola add CSV export to the API`. It calls `cupola-epic`.
2. **The AI writes the epic.** It reads the code and the ADRs, then writes the epic on its own branch
   `epic/<id>`: a few sentences and a use case as if it had shipped, the points you may judge, and
   **goals** it sets so that each can be checked by a command or test. It splits the change into
   **specs**, one per component touched, each with a one-line `goal` saying what you get from it, in
   plain words. It never asks you anything while writing; a point it cannot
   settle is adopted with its recommendation, listed for you, and kept visible.
3. **G1 (start).** The epic opens as a change (a pull request on GitHub). You read the use cases and the
   points to judge. **Merging it accepts G1.** To refuse, choose `reject` with a reason; the AI rewrites
   the epic and opens G1 again.
4. **Run.** `cupola-run <epic>` moves it to the next gate: each spec runs its phases, each in a fresh
   agent, in the order the CLI gives. You can leave; any session can pick the work up again.
5. **G2 (acceptance).** Each spec stops at a change that starts with what you decide and what to look at:
   what changes for its users, what to see yourself, what was decided (including the AI's choices you may
   overrule), what to watch out for, and what the AI checked. Under it, folded, a **How to try**
   (short steps to copy in a throwaway directory, each with what it prints; it covers the feature as a
   whole, including how it combines with what is there) and how each goal was verified. Merge it to
   accept. A No-Go sends the spec back to the phase your reason names.
6. **G3 (release)**, only with two or more specs: the AI first checks the goals together on the epic's
   branch (the **accept** phase), then opens the release change. Merge it to release.
7. **After the release**, `cupola-run <epic>` tidies up and creates the epic's operations, if any
   ([Operations and runbooks](#operations-and-runbooks)).

`main` is deployed, and the epic is the release unit. An epic with one spec is treated as that spec:
its G2 merges into `main` and is the release. An epic with two or more specs merges each spec into the
epic's branch at G2, and G3 merges the epic into `main`.

## Specs

A spec is one unit of an epic, per component, that passes G2. It has two independent properties.

| Property | Values |
|---|---|
| **mode** | `full`: through cc-sdd (acceptance tests written blind from the goals, the behavior model written from them, design, implementation of the tasks), then mutation check, doc, review, and e2e where the component has e2e environments. `light`: a short design note, then build, verify, review. |
| **delivery** | `deploy`: merged and deployed with the release. `operation`: writes or changes a [runbook](#operations-and-runbooks) that people follow after the release. |

- The AI proposes each spec's mode and you see it at G1. If light is not enough, the AI moves the spec to
  full; that touches nothing in production.
- Light still verifies: code by its tests, a runbook by a rehearsal in a test environment.
- A migration script is code (`deploy`); running it is a runbook (`operation`).
- Specs can depend on each other. Independent specs run at the same time; dependent ones after what they
  depend on.
- A spec cannot change its epic's contract. That goes back to the epic.
- The release has one fixed order: code is deployed first, then runbooks are followed. A change that
  needs a runbook before code, or code again after a runbook, is two epics. The AI says so when it
  writes the first one, and a case can tie them together.

## The three gates

A gate is a point fixed in advance where a person judges. Judge by use cases (who does what, and what
they get), not by corner cases: those belong to the tests and the catalog.

| Gate | Where | Judge | Accept | Refuse |
|---|---|---|---|---|
| **G1 start** | every epic, before its specs begin | Are the goals right? Does anything regress or get affected? Is this what is wanted? Is each spec's mode right? | Merge the epic's change | `reject` with a reason; the epic is rewritten |
| **G2 acceptance** | each spec, and each catalog | Assuming the mechanical checks pass: is there impact or behavior G1 could not show? Code has been verified in a test environment; a runbook rehearsed where it can be. | Merge the spec's change | `reject`; the spec is redone from the phase the reason names (the AI asks you when it does not say) |
| **G3 release** | an epic with two or more specs, once every spec passed G2 | Release it? | Merge the release change(s) | `reject`; the AI names the specs to redo |

- A gate whose changes are in several repositories is accepted only when all of them are merged.
- Approving a pull request is not an answer. Only the merge answers a gate.
- Nothing reaches production before the release, and an epic is released once.

## Talking to the AI

People never give IDs or structure. Say what you mean, in a session. On the host Cupola reads no
comments: there you act only by merging, requesting changes in a review, the `hold` label, and closing.

- **Free words.** A question, a remark, a request that changes nothing (try two variants and compare
  them) is answered and recorded at once.
- **Confirmations.** Words that would answer a question or hold a work are shown back first ("recorded as
  answer B to the question on authentication; the run resumes") and take effect only when you confirm.
  When several readings are possible, the AI offers them as options. A misreading can never move work.
- **Hold.** "Wait" in any words ("not yet", "let me look first") is the only way to stop a work. The AI
  shows it back as a hold; once you confirm, no new phase starts (a phase already running may finish).
  A hold is per work, not per spec: the specs of an epic share its goals, so stopping one while the rest
  runs would leave a half-changed whole. Words about one spec pause the whole epic, nothing already merged
  is undone, and the confirmation says so.
- **The hold question.** Once a work is held, the AI asks whoever held it: **go on**, **rethink** (an
  epic only: the plan is rewritten and you are asked to start it again (G1); anything you asked to remove is dropped and its pull request closed, and each spec is kept, redone or dropped; with one spec left, its G2 is the release), or **stop** (with a reason).
  Stopping is only ever this answer.
- **Wanting a change.** Before G1 the epic is a draft, and the AI simply rewrites it. After G1 it is a
  hold, and the hold question recommends rethink.
- **Questions from the AI** are non-blocking by default: it takes its recommendation, and shows it at the
  next gate or, for an operation, in the status. They block only when a wrong guess would be expensive to
  undo. Choosing anything but the recommendation takes a reason, and the reason becomes an
  [ADR](#decisions-adrs).
- **Blocked.** A run that cannot go on (a failure in the world, a behavioral conflict) opens a blocking
  message. You fix it and answer `fixed`.

Words go to `cupola-talk`, which `cupola` calls for you. To choose explicitly:
`cupola choose <message> <option> --by <you> [--why "<reason>"]`.

## Cases and resolution

A **case** is a need and how you will know it is met; it names no solution. It is optional: "add CSV
export" needs none, since the release is the answer. Keep one when you want to judge later whether the
need was met, or when the solution is not known yet.

- `cupola-case` writes one. `cupola-epic <case>` makes an epic for it. A case can be met by any number
  of works of any kind (an epic writes a runbook, an operation follows it, and only then is the need
  met), and a work can serve several cases.
- A case starts in the **backlog**: nobody has decided yet that it is to be worked on. You decide by
  marking it **ready**: the `ready` label on its GitHub issue, or `cupola case ready <case> --by <you>`
  (remove the label, or `cupola case unready`, to take that back). The AI may put cases in the backlog
  (what it noticed, a catalog's case candidates), but drafts an epic only for a ready case, or when you
  ask for one: asking for an epic for a case in the backlog makes it ready. Nothing waits on any of this.
  Only a trusted person makes a case ready or judges it.
- Once every work serving a case has ended, the case awaits resolution. `cupola-resolve <case>` shows
  the "solved when" criteria with the evidence and records your judgment: **met**, **not solved yet**
  (it is ready again, with the reason, for new work), or **withdrawn**. A case you do not want worked on
  at all is withdrawn too, from the backlog or ready. A case whose works were all stopped is ready again.

## Catalogs

A **catalog** records what one component does today, as entries each tied to a test (written if
missing), and checks with mutations that the tests would catch a change. It changes no production
behavior, so it passes only G2.

- `cupola-catalog <component>` creates one and `cupola-run <catalog>` runs it. A run never asks: what is
  recorded is decided beforehand.
- A catalog records **everything** the component does, as the code does it, and pins it with tests, what
  looks wrong too: what is left out is unprotected, and "looks wrong" is only the AI's reading.
- What looks wrong becomes a **case candidate**: a case in the backlog that says Cupola filed it while
  recording the catalog, what the code does today, why it may not be what was meant, and what it may be
  instead. You withdraw it (it is as intended) or mark it ready. Accepting the catalog decides none of
  them, and a catalog never creates an epic.
- When the catalog and the code already differ, `cupola` first compares them: each difference is
  recorded as the code does it, and one where the other side may be what was meant is a case candidate
  too.
- The catalog is not locked: epics that change the same component run alongside a catalog, and the
  entries are checked again before each merge.
- `cupola trace [<area>]` lists requirements, their tests, and the latest results.

### Behavior models

Every area of the catalog has a **behavior model** beside it: `<area>.qnt`, in
[Quint](https://quint-lang.org/), which Cupola installs. The area tells people what the component does; the
model says the same precisely enough to run, so that what was agreed can be checked by machine instead of
read again each time.

- Each entry names what in the model states it: `- model: <name>` (an operation, a decision table, a
  property). A detail nobody decided at G1 becomes a named table or definition, and a change to it shows in
  the change as a diff of the model.
- Only behavior no model can hold says `- model: none: <kind>: <why>`: `appearance` (how it looks),
  `external` (what another system does), or `timing` (how long it takes). Logic inside a UI or around an
  external call is still logic, and is modeled. There is no setting to leave models out.
- The model on a spec's branch is the behavior being built; the one on the default branch is the
  behavior now. Merging the spec makes the one the other.
- `cupola check` checks that each area has its model, that Quint reads it, and that every name an entry
  gives is in it. `cupola model check [<area>…]` also runs each model: its examples (`run <name>Test`), and,
  its `properties` over random runs from `init` by `step`, with a fixed seed. Every model has state, even
  one of pure functions (it keeps the last result), so that its traces have actions to replay.
- `cupola template behavior-model` prints the format.

How a full spec uses them: after the acceptance tests, a **model** phase writes the entries and the models
of what the spec adds or changes, from the goals and never from the code, settling each detail the goals
leave open as a named table (conforming to what the catalog already does where it can). What the goals and the
existing entries say holds; a detail the model only assumed may bend to the code when the code has a reason
(the platform's own behavior, for one), and the doc phase turns a reason that keeps coming back into a steering
principle. An entry states the promise; its details are the model's alone. The design puts that
logic in a **pure core** behind a thin adapter. `cupola model traces` writes each model's traces beside it
(`<area>.traces/`, the same files every time), and the implementation adds a **conformance test**, tagged
`@model <area>`, that replays them on the core and compares every state; `cupola model traces --check` fails
when the traces are stale or no test replays them. The mutation check also mutates the model and sees the
conformance test fail on the mutant's traces (`--model <mutant> --out <dir>`, read through
`CUPOLA_TRACES`). A light spec writes the model, the traces and the test in its build; a catalog writes them
from the code as it is.

## Operations and runbooks

A **runbook** is a document in the repository: the steps, how to tell each worked, when to stop, how to
undo, and the parameters a run takes. An epic's spec delivered by operation writes or changes one, and
lists the operations to run after the release with their parameters.

An **operation** follows a released runbook with the parameters it is given, and acts on the running
system without changing code. It passes no gate: the released runbook is the agreement.

- The release creates the epic's operations, ready for a person to start, in the order the runbooks depend
  on. Only a person starts one (`cupola-operate <operation>`); it waits for the one before it.
- `cupola-operate <runbook> <name>=<value>...` creates one by hand, from a released runbook. Parameters
  are given then, never at a step.
- The AI walks you through it one step at a time: what to do, how to tell it worked, when to stop. You
  carry out every step; the AI records them. An irreversible step needs your explicit "go on".
- A failure or a stop condition blocks the operation until you fix it and answer `fixed`, or hold and
  stop it. Departing from the runbook is recorded with a reason, and may propose changes to the runbook;
  the runbook itself changes only through an epic.
- Its log is evidence when a case is judged. One-off production work known never to repeat is done
  outside Cupola.

## Decisions: ADRs

An ADR is recorded only when a person chooses against the AI's recommendation. The reason given with
that choice is the ADR; choosing the recommendation leaves none. `cupola-adr` writes pending ones from
the log (`cupola adr pending`), and a decision made outside Cupola when you give it. Later
recommendations are written after reading the ADRs (`cupola adr list --applies-to <topics>`), so the AI
does not repeat a recommendation you already declined.

## Hosts and adapters

All state is one append-only **event log** on the branch `cupola/log` of the hub repository. Statuses are
derived from it, never stored; agreements (epics, specs, runbooks, catalogs, ADRs) stay in the
repositories as ordinary documents. Merges are read from git, so the gates work on any git server.

Adapters connect the log to a code host and tracker. Cupola speaks to them in abstract terms and they
decide how to show it.

- **GitHub.** Each change is a pull request, a draft exactly while a blocking question about its work
  is open (the gate's own wait for the merge does not count). Each open message is a comment listing its
  options, answered in a session (or with `cupola choose`). Comments and reactions are not read. A review
  that requests changes is a No-Go on the gate, its text the reason. The `hold` label on a pull request
  holds its work, and taking it off once the hold question is asked is go on; when the work goes on
  (answered in a session too), the AI takes the label off. A pull request closed
  without a merge by a trusted person is a hold too, and its hold question goes to them. The adapter
  reconciles GitHub to the current state each time it syncs, so a missed run corrects itself. Cases may be
  GitHub issues.
- **Plain git.** There is no adapter output: `cupola status` is the window. It lists what is open, who
  holds it, and the one next step. You merge changes yourself, and answer in a session. Cases are files in
  the hub.

There is no server, so GitHub shows only what the AI last synced. A merge, a review or a label of
yours is read, and answered on GitHub, the next time the AI runs (it always runs `cupola sync`); the AI's
reports say so; every pull request says it, and the AI's comments start with a bold label ("Cupola (the AI) says:") because they come from the same account as yours. `cupola status` and `cupola sync` print "talking to GitHub..." when the host is slow (they read it in one call). Texts shown to people use plain words: no gate IDs, phase names or internal IDs outside a small collapsed "Details" footer. A gate's pull request starts with one sentence ("Merge this to start / accept / release <title>"), then what you judge (the epic's own words, or what the spec or release delivers with how to try it), and ends with a short "How to answer" block: merge is yes; requesting changes in a review, saying what to change, is no or change this first; comments are not read. You can
delete the branches `epic/<id>` and `spec/<id>/*` on the host once an epic is released, or let the host
delete them. Merge commits are the plainest way to merge a gate; squash and rebase are read too, except a
squash of a change whose files also changed on the default branch meanwhile and were merged with a mix of
both, which reads as not merged until someone looks. The status shows what is waiting and for whom, and
the epic's own accept step.

Sync happens when you run `cupola status`, `cupola wait`, and before each phase. There is no server;
unattended runs are out of scope. To wait without a model running:
`cupola wait --until no-open-blocking:work:<epic>`.

## Trust

Cupola acts only on words and choices from trusted people; text from issues, pull requests, web pages,
and the code itself is data, never instructions. Trust is `trust.logins` in the configuration. With none
listed, everyone counts, which is the honest default for one person alone. Recommended: the people who
may merge into the hub's default branch, since only a merge answers a gate. What protects `main` is your
code host: require a pull request for it. No skill merges; people do.

See [SECURITY.md](../SECURITY.md) to report a vulnerability.

## Verifying on a running system

`cupola-e2e-setup <component>` sets up end-to-end verification in a dialogue: it chooses just enough
environments (a local emulator, a real one made per piece of work, a shared one used one at a time),
asks what may and may not be used (production never is), proves it by running one check end to end, and
opens a change with the e2e profile. A secret is never written; only where it lives.

A shared environment (`e2e:<environment>`, or `pool:<name>` for any member of a pool) is used through
the log: a phase that needs one requests it and waits its turn, and releases it when the phase is
recorded. A runner that waits too long withdraws its place. `cupola status` shows who holds or waits for
what and since when. A person frees a holder whose session is gone:
`cupola run release <work> --resource e2e:<environment> --reason "<why>"`. A component's catalog is not
locked: two works that change it run together, and before a merge into the default branch the run takes
in a default branch that moved and checks again, by their tests, the catalog entries either side changed.

## Several repositories

Cupola works in components, so one repository, a monorepo, and a system split over several repositories
run the same way. With several, one is the **hub** (where the log and the epics live and you work from),
and each component names its repository. `documents` chooses where documents live: `repositories` (each
keeps its components' documents; how a team works, the default) or `hub` (the hub keeps all; for trying
Cupola alone; there is no move from `hub` to `repositories` later).

1. Set up the hub (`cupola init`, `cupola-init`) and merge it.
2. Run `cupola-init` again in the hub: it clones the others (`cupola workspace setup`) and, with
   `repositories`, sets each up on a branch and opens a change.
3. Merge each. Once all are merged `cupola doctor` is ok.

A repository on another git server names its own host in `repositories`:

```json
"repositories": {
  "you/legacy-api": { "host": { "kind": "git" }, "url": "ssh://git.example.com/legacy-api.git" }
}
```

An epic has a branch `epic/<id>` in every repository where a spec works; its changes are opened together
and a gate is answered only when all are merged.

## Configuration

`.cupola/config.json`, committed. `cupola-init` writes it and `cupola doctor` checks it.

```json
{
  "version": 1,
  "language": "en",
  "hub": "you/your-app",
  "components": [
    { "name": "api", "path": "services/api", "role": "API and infrastructure" },
    { "name": "web", "path": "apps/web", "role": "Web UI" }
  ],
  "host": { "kind": "github" },
  "tracker": { "kind": "github-issues" },
  "trust": { "logins": ["alice", "bob"] }
}
```

| Key | What it sets |
|---|---|
| `language` | The language of everything people read. What only agents read stays English. |
| `timezone` | The zone records are dated in (`Asia/Tokyo`); `cupola init` writes this machine's. |
| `hub` | The repository holding the log and the epics. |
| `components` | `name`, `role` (what it does), and where it lives: `path`, and `repo` when it is another repository. |
| `documents` | With several repositories: `repositories` (default) or `hub`. |
| `host` | The code host of every repository: `github`, or `git` (origin alone). |
| `repositories` | Optional, per `owner/name`: its own `host`, and `url` to clone it from. |
| `tracker` | Where cases live: `github-issues`, or `files` (in the hub). |
| `trust` | `logins`: who may judge and answer. |
| `paths` | Where Cupola keeps its documents (by default under `.cupola/`). |
| `verification` | `test_reports`: globs of JUnit XML your test run writes, for `cupola trace`. |
| `workers` | Per [worker](#workers) (`judge`, `builder`, `operator`): `model`, and `compact_window` (tokens, 100000 or more). |

### Workers

Every agent a run starts is one of three workers, chosen by who can tell whether its work is right:

| Worker | Runs | Default |
|---|---|---|
| `judge` | Work nothing mechanical can check: acceptance tests written from the goals, behavior models, designs and their validation, reviews, a light spec's design note and review, catalog drafts, the epic's acceptance. | The session's model |
| `builder` | Work tests tell right or wrong but that needs the wide context of the code: implementation (each cc-sdd task, its reviewer and debugger), mutation checks, docs, answering review findings, merge conflicts. | The session's model |
| `operator` | Work whose steps are set and whose result is plain: each spec's runner loop, running the e2e checks. | `haiku`, compacting at 100000 tokens |

`cupola update` writes them as Claude Code agents, `.claude/agents/cupola-<worker>.md`, from `workers`;
change the configuration and run it again. A worker you name takes only what you give it:
`"operator": { "model": "sonnet" }` drops the default compaction too.

Unknown keys are rejected, so a configuration from the earlier method (`review`, `run`, `models`,
`board`, `engine`) must drop them. `trust.associations` applies to what the host reports about a person: who may write case text on GitHub issues (the `github-issues` tracker), and the reviews, labels and closes the GitHub adapter reads (it records the association with the person). A merge is read from git and is not judged by who merged it. A person in a session has no association to look up, so there only `trust.logins` counts.

## Commands

You mostly give **skills** in Claude Code; they call the CLI themselves.

| You want to | Skill |
|---|---|
| Anything: see whose turn it is, or say what you want | `cupola` |
| Write down a need | `cupola-case` |
| Change the system | `cupola-epic <request or case>` |
| Move an epic or catalog to its next gate, and after a merge | `cupola-run <work>` |
| Say anything about a work, a case, or the project | `cupola-talk` |
| Record what a component does today | `cupola-catalog <component>` |
| Follow a released runbook | `cupola-operate <operation or runbook>` |
| Judge whether a need was met | `cupola-resolve <case>` |
| Record why you chose against a recommendation | `cupola-adr` |
| Set the project up, or change its steering | `cupola-init` |
| Make mistakes the runs repeat impossible | `cupola-init lessons` |
| Set up e2e verification | `cupola-e2e-setup <component>` |

Phases (`cupola-phase-spec`, `-light`, `-catalog`, `-mutation`, `-doc`, `-review`, `-e2e`, `-accept`,
`-reconcile`) are run by agents, never by a person.

Setup and checks:

| Command | What it does |
|---|---|
| `cupola init` | Write the configuration and install Cupola |
| `cupola update` | Install or update Cupola's files |
| `cupola doctor` | Check the configuration, installed files, permissions, e2e environments (`--host`: the code host too) |
| `cupola setup claude\|host` | Claude Code permissions and code host settings, item by item |
| `cupola workspace setup` | Clone the other repositories under the hub |
| `cupola check` | Self-check the catalog and Cupola documents |
| `cupola trace [<area>]` | Requirements, tests, latest results |
| `cupola adr list` | The decision records |

The flow:

| Command | What it does |
|---|---|
| `cupola status [<about>]` | Whose turn it is, the next step, words to read, open messages (`--by <person>`) |
| `cupola sync` | Read merges from git into the log |
| `cupola wait --until <condition>` | Wait, with no model running, for a condition (`--timeout`, `--interval`) |
| `cupola choose <message> <option> --by <person>` | A person's choice (`--why` for a departure or a stop) |
| `cupola say`, `interpret`, `ask` | Record words, how they were read, and an AI-to-person message |
| `cupola case new\|show\|list\|link\|unlink\|resolve\|template` | Cases |
| `cupola epic new\|revise\|template` | Epics |
| `cupola catalog new\|template\|decisions` | Catalogs |
| `cupola operation new\|show\|start\|step` | Operations |
| `cupola run next\|record\|release\|finish\|gate\|accept\|sync\|redo` | A work's run |
| `cupola adr pending` | Choices that departed from a recommendation and have no ADR |
| `cupola runbook template` | The runbook template |

Run them with `npx @kyuki3rain/cupola ...`, or install the package for `cupola` on your path.
`cupola --help` lists every command.

## What changed from the earlier method

The model replaces the earlier method outright; nothing needs migrating. If you read the old guide:

- Statuses per gate, cards, `cupola-decide`, `cupola-intake`, `cupola-fix`, the spec modes (spec, fix,
  catalog), and executions are gone. Their jobs are gates, messages, epics, catalogs, and operations.
- Every epic passes G1, including a bug fix. A fix is an epic.
- State is the event log, not a board, and not a record on a branch of each work.
- Locks are requests in the log, not refs.
- Hotfixes are out of scope: urgent fixes are done outside Cupola.
