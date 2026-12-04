# Cupola guide

Cupola is a way of building software with AI agents in which **people decide how the system should
behave, and AI builds it**. You agree on use cases and examples, the AI writes the tests and the code,
and you judge the result by what the system does — not by reading the code.

It runs in [Claude Code](https://claude.com/claude-code) as a set of `cupola-*` skills, with a small CLI
for the mechanical parts. Specs and implementation are delegated to
[cc-sdd](https://github.com/gotalab/cc-sdd).

- [What you get](#what-you-get)
- [Before you start](#before-you-start)
- [Setting up a project](#setting-up-a-project)
- [From a problem to its release](#from-a-problem-to-its-release)
- [Gates](#gates)
- [Interrupts](#interrupts)
  - [From the AI: a decision, or blocked](#from-the-ai-a-decision-or-blocked)
  - [From people: reactions](#from-people-reactions)
- [Other everyday work](#other-everyday-work)
- [Verifying on a running system](#verifying-on-a-running-system)
- [Several repositories](#several-repositories)
- [Configuration](#configuration)
- [Commands](#commands)
- [Trust and safety](#trust-and-safety)

## What you get

- **You stop only where a person is needed.** Once started, the AI works through to the next *gate* —
  a point where a person judges — and never asks questions in between. A choice it cannot derive is
  made by taking the recommended option as an assumption, and shown to you at the gate.
- **You read behavior, not code.** Every change comes with what it does differently, the assumptions it
  made, and how each requirement was verified. The **behavior catalog** keeps what the system
  promises, one line per behavior, each traced to the tests that check it and their latest results.
- **Work survives interruptions.** Every run keeps its progress on its branch. If a session ends, any
  session can pick the work up where it stopped. While a run is marked as running, `cupola status`
  says who started it, in which session, and how long ago; if that session is gone, you take it over
  with the command it names — for an epic, always `cupola-epic-run <epic> --take-over <session>`,
  which takes over every run of the epic that session held.
- **One question always has one answer:** for every piece of work, `cupola status` tells you whose turn
  it is and the one thing to do next.

## Before you start

- Node.js 24 or later, and git.
- [Claude Code](https://claude.com/claude-code).
- A repository with an origin. On GitHub (the default host), also the GitHub CLI (`gh`) signed in to
  it; cases can be GitHub issues or plain files in the repository. A repository on any other git
  server needs nothing but git and its origin ([A repository that is not on GitHub](#a-repository-that-is-not-on-github));
  its cases are files.

## Setting up a project

In the repository, new or existing:

```sh
npx @kyuki3rain/cupola init
```

This writes `.cupola/config.json` with the whole repository as one component, and installs the skills
and cc-sdd. Then, in Claude Code:

```
cupola-init
```

`cupola-init` is a short dialogue. It reads the repository and proposes what it can tell from the code;
it asks only what it cannot:

1. **Components** — the parts of the system that are built, deployed, or owned apart (an API, a web
   app), or the whole repository as one.
2. **Where cases are kept** (GitHub issues or files), **who reviews changes** (Copilot, or a Claude
   agent), and **the language** you want to read the work in.
3. **Tools** — the Claude Code permissions runs need, and squash merges on the code host. Each is
   shown, and made only if you say yes. It also checks that the default branch takes changes only
   through pull requests; that rule is yours (or an admin's) to set, and is recommended.
4. **Steering** — short documents the AI reads before every task: what the product is, its technology
   and structure, how it is operated (what must never fail, how it is deployed and rolled back), and
   the principles of the work.
5. **Your existing agent knowledge** — your own skills and instructions, and where each part goes in
   Cupola.
6. A dry run that checks a case could become an epic.

Nothing is committed for you: review the working tree, commit it on a branch, and merge it through a
pull request (once `main` takes changes only through pull requests, a push straight to `main` is
refused). With several repositories, this sets up the hub; the others come next
([Several repositories](#several-repositories)).

An **empty** repository, with no commit yet, has no default branch for a pull request to go into. Make
the very first commit yourself (a README is enough) and push it straight to `main`; then turn on the
pull-request rule and commit the setup on a branch as above.

For a **new** project with no code yet, `cupola-init` asks what the product is, its technology, and how
the code will be laid out, instead of reading them from the code. There is nothing to catalog or verify
yet: go straight to your first problem with `cupola-intake`, and set up e2e verification once there is
something to run.

For an **existing** project, two things pay off early:

- `cupola-catalog <component> [<area>]` records how an area behaves today, so later work can tell a
  regression from a change ([Cataloging](#cataloging-what-exists)).
- `cupola-e2e-setup <component>` sets up verification on a running system
  ([Verifying on a running system](#verifying-on-a-running-system)).

To update Cupola later: `npx @kyuki3rain/cupola@latest update`, then commit.

## From a problem to its release

Work comes in three kinds:

| | What it is | Example |
|---|---|---|
| **case** | A problem worth solving, with how you will know it is solved. Never a solution. | "Members can't see who else is on a list; they ask the owner every time." |
| **epic** | An approach that solves one or more cases: use cases, examples, requirements, and what each component must do. | "List owners can share a list with another person by email." |
| **spec** | The work in one component of an epic. The AI writes and runs it. | the API part, the web part |

A typical path, for a person called Aki:

1. **Aki notices something.** In Claude Code: `cupola-intake`, and describes it in their own words.
   Intake decides what it is: a new problem becomes a case; something that breaks a behavior the
   catalog already promises becomes a *fix* and starts right away; something that works as the
   catalog says is shown its entry, and nothing is filed.
2. **The case becomes an epic.** `cupola-epic-create <case>`. In a dialogue, the AI drafts the use
   cases (who does what, and what they get), the examples that pin each one down, the requirements,
   and what each component must provide. Aki corrects what is wrong. Every point that could have gone
   another way is listed in the epic; the weighty ones — those that change what users get, are hard to
   undo, or need someone else's judgment — become *decision cards* in the epic's folder, each readable
   on its own, to be settled at the epic's start. The AI opens the epic as a pull request. From then on the case is
   *in progress*: `cupola status <case>` names the epic and where it stands, and the case is open again
   only if that pull request is closed without merging. Running `cupola-epic-create` on the case again
   points to that epic instead of starting a second one.
3. **Start — Aki agrees.** Open cards come first: Aki (with whoever should weigh in) answers them with
   `cupola-decide <epic>`, and the AI updates the epic to match. A card may name who should answer it
   (`ask:`); `cupola-decide <epic> 2 3` answers only those cards, so each person can answer their own.
   While any card is open, the pull request stays a draft and lists the open cards; once the last is
   answered, it is marked ready. Aki and others may also comment on the pull request, ask for a try, or
   give a No-Go, which has the AI redraft the epic ([Reactions](#from-people-reactions)). Then
   Aki merges the pull request and starts the work: `cupola-epic-run <epic>`.
4. **The AI runs.** For each component it writes acceptance tests from the examples *before* the code,
   designs, implements, has the change reviewed and fixes the findings, checks that the tests would
   catch a broken implementation, and updates the docs and the catalog. Specs run in parallel when they
   can. The epic's run looks again on every round: a change to the epic agreed meanwhile
   (`cupola-epic-revise`) is taken in — the pull requests of specs it drops are closed, a spec it
   redesigns goes back to work, follow-up specs are created — and so is a spec merged meanwhile.
5. **A decision — only if needed.** When the AI hits something it must not decide alone, it interrupts:
   the run stops with *decision cards*: a question, its context, the options with what each means for users, and a
   recommendation. Aki answers with `cupola-decide <spec>`, and the run continues. For a spec in an
   epic, that is the epic's run: if it is still running in another session, it starts the spec on its
   own; otherwise `cupola-decide` resumes it, with every other spec that can now move.
6. **Acceptance — Aki accepts** each spec's pull request: it lists what changes for users and the items
   that need a person's confirmation. Merge it, then `cupola-complete <spec>`, which tidies up and
   moves on (`cupola status` names it until it has run). Or react: comment, ask for a try, or give a
   No-Go, which sends it back.
7. **Release — Aki releases.** For an epic with several specs, the AI checks the components together, and
   opens the release pull requests. Merging them puts the epic on `main` — and so into production.
   (An epic with one spec is released by its acceptance.)
8. **Resolution — later, Aki decides whether the problem is gone**, after watching the release:
   `cupola-resolve <case>`. Solved closes the case; not solved reopens it, with why.

You don't have to remember this. At any point:

```sh
npx @kyuki3rain/cupola status <work>
```

tells you where it stands, whose turn it is, and what to do next. Every skill ends its report the same
way. While a session is open at the start, acceptance, or release gate, it can wait for your merge in the background
(`cupola wait`) and carry on by itself when you merge — or answer when you react.

## Gates

A *gate* is a planned stop where a person always judges, named by what the person does there. An epic
has three — **start → acceptance → release** — and its case has one more, **resolution**, a layer above:

| Gate | Layer | What the human does | You see | You do |
|---|---|---|---|---|
| **Start** | epic | agrees: merging the epic's change says "build this" | The epic's pull request: use cases, examples, requirements, what each component provides, and the decision cards left for its start (a draft while any is open). | Answer open cards with `cupola-decide <epic> [<card>…]`; merge once none is open, then `cupola-epic-run <epic>`. To change it, give a No-Go: the AI redraws the epic. |
| **Acceptance** | spec (or execution) | accepts a spec's change, a fix's or a catalog's, or the record of a runbook's execution | A spec's pull request: what changes for users, the assumptions made, how each requirement was verified, what needs your confirmation. For an execution of a runbook, its record: each step and what its check showed, and how it was arranged. | Merge it, then `cupola-complete <work>`; or give a No-Go, and the work goes back to the phase (or step) that needs it. |
| **Release** | epic | releases an epic with two or more specs (with one spec, its acceptance is its release) | The release pull requests of the epic. | Merge them, then `cupola-complete <epic>`, which also starts the executions of the epic's runbooks; or give a No-Go, which revises the epic (through its start again). |
| **Resolution** | case | decides whether the problem is gone | The case's "solved" criteria next to what was delivered and verified. | `cupola-resolve <case>`. |

Where the object matters, acceptance is called *spec acceptance* or *execution acceptance*.

**Merging with cards still open.** Nothing stops it: the epic counts as agreed and the work goes on.
The cards are not forgotten: each is taken as settled on its recommended option, `cupola status <epic>`
keeps listing them as never answered, and the reports and each spec's pull request ("Needs
confirmation") say which option was taken, so you can still check it at acceptance. On a git host, a draft
cannot be merged: mark it ready first with `cupola change ready <epic>`. Answers are recorded only
through `cupola-decide`, never read from comments on the pull request.

**Choosing against the recommendation.** That's fine. The dialogue asks why, once, and records your
reason as an architecture decision record (ADR). Later recommendations are written after reading the
ADRs, so the AI learns your reasons. Choosing the recommendation records nothing. The ADR is part of
the change of the work the choice came from — the epic's change for an epic or a card at its start, the spec's
or fix's change for a decision card — and is merged with it; from then on, later recommendations read it.

**Stopping work.** Only a person stops work: `cupola-abort <epic>` for an epic; a fix or a catalog
spec is stopped by answering *abort* on its card in `cupola-decide`. Closing a spec's pull request by
hand records nothing, so it is not taken as either: `cupola status` shows the spec *blocked* — your turn
— and asks you to choose: stop the epic (`cupola-abort <epic>`), drop the spec with a revision
(`cupola-epic-revise <epic>`), or reopen the pull request. Until then the epic does not go on to its
release, and its case does not go back to open.

## Interrupts

An *interrupt* is not a planned stop: it is raised while the work runs. It goes either way.

### From the AI: a decision, or blocked

The run stops at once, and it is your turn.

**A decision** (*awaiting decision*). The AI hits something it must not decide alone and puts it to you
as *decision cards*: a question, its context, the options with what each means for users, and a
recommendation. Cards come from a spec's design, a fix's diagnosis, a catalog's draft, an epic's
acceptance check, or a No-Go with nothing to go on (below). Answer with `cupola-decide <work>`, and the
run continues.

**Blocked** (*blocked*). Something outside the AI's control can stop a run: expired
authentication, a missing tool or environment, CI that does not finish. The run does not guess; it
stops, and `cupola status` shows the work as `blocked` — your turn, with the reason. Fix what it names,
then resume it with the same command as before (`cupola-spec-run <spec>`, or `cupola-epic-run <epic>`
for anything in an epic, its acceptance check included). An epic shows its blocked specs alongside those at a gate.

### From people: reactions

At the epic's gates — start, acceptance, and release — you can do more than merge. Whatever you say
there is a *reaction*, and there are three kinds:

| Reaction | On GitHub | In a session (`cupola-decide <work>`) | What happens |
|---|---|---|---|
| **Comment** — a question, a thought, something that looks like a request | a comment, or a review that comments | say it | answered. A question gets its answer; a request gets "to change it, give a No-Go". The work does not change. |
| **Try** — "try A and B" | a comment that starts with `/cupola try` | ask for it | `cupola-try` builds each variant on a branch of its own, checks and compares them, and replies once with the comparison. The work and its status do not change. |
| **No-Go** — an explicit "no" | a review that requests changes | say "No-Go" | the work goes back (below). |

Approving the pull request is not a reaction, even with a remark such as "LGTM": merging is going on.
Closing it is not one either (above). Answering a card is not a reaction either: it is your answer to
the AI's decision.

**Only a No-Go changes the work.** It takes its own words and the comments given at the gate since the
last No-Go as what to fix, and goes back:

- **Start** — the AI redraws the epic itself (you do not run `cupola-epic-create` again), and the pull
  request comes back for agreement.
- **Acceptance** — back to the phase that needs it: acceptance tests, design, code, or review fixes (for an
  execution, the step to do again). A No-Go that names a try ("take try-2") takes that try in.
- **Release** — a revision of the epic: the spec whose behavior is wrong is redesigned, or a fix spec is
  added. The revision is agreed at its start, as any other.

A No-Go with no words and no comment to go on is asked about: a card addressed to whoever gave it
(`ask:`) — what was wrong, and from where to start again — and the gate waits for its answer
(`cupola-decide <work>`).

**Reactions are processed only at a gate.** A session waiting at the gate answers them as they come.
With none waiting, `cupola status` lists them as not processed, and its next step is
`cupola-respond <work>`. What you say while the AI is running — a comment on the draft pull request, or
something said in the session that runs it — is kept and processed at the next gate. Reactions count only
from people the configuration trusts ([Trust and safety](#trust-and-safety)).

## Other everyday work

### Anything you notice or want

`cupola-intake` is the one entry point. You don't need to decide first whether it is a bug or a
feature. (A question about how the system behaves goes to `cupola-ask`.)

### An issue someone else opened

Cupola acts only on people the configuration trusts — by default those who can write to the
repository. An issue opened by anyone else is not taken as a case: bring it to `cupola-intake`, which
reads it as a report and files a case in your words if there is a problem worth solving. Their
comments are shown, never followed.

### Questions about behavior

`cupola-ask` answers from the catalog and the latest test results, and says how each answer is known:
verified by tests, failing, or not verified.

### Fixes

When something breaks a behavior the catalog promises, `cupola-intake` files a *fix*, and its run
starts at once — the catalog is already the agreement. The fix's pull request is accepted like any
other (acceptance).

### Cataloging what exists

`cupola-catalog <component> [<area>]` records what an area does today (it picks an area when you give none): the AI surveys the code, writes
one entry per behavior, ties each to tests (writing them where none exist), and stops with cards for
behavior that looks wrong. You accept the catalog's pull request at acceptance.

### Work that isn't code

Some work is done by a person on the running system or outside the code: a data migration, a setting
changed by hand, rotating a customer's keys. It is written as a **runbook** — the steps, how to tell
each worked, when to stop, and which cannot be undone — and agreed once, at the start of the epic that
needs it. Each time someone carries it out is an **execution**, with a record of its own that stays.

- **As part of an epic.** The epic lists its runbooks as *procedures*, and gives the values a runbook
  needs (its *params*, such as the tenant). After the release (the epic's release, or its spec's acceptance for an epic with one spec;
  its start for an epic with nothing to build), `cupola status <epic>` names `cupola-complete <epic>`: it tidies
  up and, last, creates one execution per runbook, each with a draft pull request.
- **On its own.** When you ask for something an agreed runbook does ("rotate Acme's keys"),
  `cupola-intake` files the case and starts an execution right away — the runbook is already the
  agreement, as the catalog is for a fix. If the runbook doesn't fit, or a value it needs is unknown,
  the case goes to an epic instead.

Then `cupola-operate <execution>` walks you through it one step at a time and records each step in
your words as a commit on its pull request, so anyone can see how far it got. It asks for an explicit go
before a step that cannot be undone. When a check fails, the execution is *blocked*: its status says
why, and whoever runs `cupola-operate <execution>` next — you or a colleague — resumes at that step.
A run that needs something done differently says so in its record (*arranged*: a step skipped,
changed, or added, with why); the runbook itself only changes at a later epic's start, and the record lists the
fixes it proposes. To stop, `cupola-operate <execution> --give-up`; nothing done is undone, and the
record keeps what was done.

At the end the pull request is ready for **acceptance** (execution acceptance): someone who can accept the result reads the record
and merges it, then `cupola-complete <execution>`. The epic is done when all its executions are, and
the case then waits for its resolution, where the records are the evidence.

## Verifying on a running system

Unit tests can't show everything. `cupola-e2e-setup <component>` sets up end-to-end verification in a
dialogue with you:

- It chooses just enough environments: a local emulator, a real environment made per piece of work,
  or a shared one used one at a time.
- It asks what it may and may not use (production is never one), how authentication works, and the
  cost limits.
- It proves the setup by running one check end to end, and opens a pull request with the e2e profile.

Merge it, and from then on each run verifies its work there. A secret is never written anywhere; only
where it lives is recorded.

## Several repositories

Cupola works in components, so one repository, a monorepo, and a system split across several
repositories run the same way. With several repositories, one is the *hub* (where epics live and you
work from), and each component names its repository in the configuration.

Where the documents live is chosen once, at setup:

- `"documents": "repositories"` (the default): each repository keeps the documents of its own
  components — catalog, specs, steering — and its owners merge them. This is how a team uses Cupola.
- `"documents": "hub"`: the hub keeps every document and the others hold only code. This is for trying
  Cupola out on your own.

There is no move from `hub` to `repositories` later: to use Cupola with a team whose repositories are
owned separately, set up with `repositories` from the start.

Setting up goes in this order:

1. **The hub.** `npx @kyuki3rain/cupola init` and `cupola-init` in the hub, as in
   [Setting up a project](#setting-up-a-project); commit and merge it. Until the rest is done,
   `cupola doctor` lists the repositories still to set up as `pending`, apart from real problems.
2. **The others.** Run `cupola-init` again in the hub. It clones the other repositories under the hub
   (`npx @kyuki3rain/cupola workspace setup`, which you can also run yourself). With `repositories`, it
   then installs Cupola in each one with the hub's configuration (`cupola init --config-file
   <hub>/.cupola/config.json`) and writes that repository's own steering, on a branch, and opens a
   change for each.
3. **Merge** each repository's change. Once all are merged, `cupola doctor` is ok, and work can start.

### A repository that is not on GitHub

A repository can name its own host in `repositories`. With `"host": { "kind": "git" }` it needs nothing
but its origin, on any git server:

```json
"repositories": {
  "you/legacy-api": { "host": { "kind": "git" }, "url": "ssh://git.example.com/legacy-api.git" }
}
```

- `url` is where `cupola workspace setup` clones it from, when it is not on the hub's host.
- Its changes are kept on its branch `cupola/changes`, one file each, and are read like any other
  change; nothing goes on its default branch but your merges.
- A change has no page to open: `cupola change show <work>` prints it — title, state, and description
  (`cupola change show <epic> --release` for an epic's release) — and `cupola status` points there at
  the gates. Nothing can be said on it: react in a session, with `cupola-decide <work>`.
- You merge them with `cupola change merge <work>` (`cupola change merge <epic> --release` for an epic's release): each
  ready change becomes one commit on its base, code before the hub. A change on GitHub in the same work
  is named for you to merge there. A merge done any other way counts too, as long as the branch is in
  the base.
- It has no reviewer and no CI, so `review.reviewer` is `subagent`; and protecting its default branch
  is up to the git server.

## Configuration

`.cupola/config.json`, committed. `cupola-init` writes it; `cupola doctor` checks it.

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
  "engine": { "kind": "cc-sdd" },
  "review": { "reviewer": "copilot", "max_rounds": 5 }
}
```

| Key | What it sets |
|---|---|
| `language` | The language of everything people read: reports, pull requests, cases, epics, cards, the catalog. What only agents read stays English. |
| `timezone` | The zone records are dated in, such as `Asia/Tokyo`, so that every machine writes the same date. `cupola init` writes this machine's. |
| `hub` | The repository epics live in. With one repository, the repository itself. |
| `components` | `name`, `role` (what it does, used to decide which components an epic touches), and where it lives: `path` in the repository, and `repo` when it is another repository. |
| `documents` | With several repositories: `repositories` (default) or `hub`. |
| `host` | The code host of every repository: `github`, or `git` (origin alone). |
| `repositories` | Optional, per repository (`owner/name`): its own `host`, and `url` to clone it from. |
| `tracker` | `github-issues`, or `files` (cases as files in the hub). |
| `review` | `reviewer`: `copilot` or `subagent`. `max_rounds`: how many review rounds a change gets. `confirm_mode`: when true, more open points become decision cards instead of assumptions. |
| `trust` | Whose words steer the work: `associations` (default `OWNER`, `MEMBER`, `COLLABORATOR`) and extra `logins`. |
| `run` | `max_parallel`: how many specs run at once (default 5). |
| `models` | `subagent`: the model for mechanical phases. |
| `verification` | `test_reports`: where your test run writes JUnit XML reports, for the catalog's latest results — e.g. `["reports/*.xml"]` with `node --test --test-reporter=junit --test-reporter-destination=reports/junit.xml`. |
| `paths` | Where Cupola keeps its documents (by default under `.cupola/`). |
| `board` | Optional: show cases' status on a GitHub project. |

## Commands

You mostly give **skills** in Claude Code; they call the CLI themselves.

| You want to | Skill |
|---|---|
| Report or ask for anything | `cupola-intake` |
| Turn a case into an epic | `cupola-epic-create <case>` |
| Start or resume an agreed epic | `cupola-epic-run <epic>` |
| Resume one spec | `cupola-spec-run <spec>` |
| Answer cards (an epic's at its start, a spec's decision), all or only the ones named, or react at a gate (comment, try, No-Go) | `cupola-decide <work> [<card>…]` |
| Have the reactions at a gate processed, when no session waits there | `cupola-respond <work>` |
| Tidy up after a merge and move on | `cupola-complete <work>` |
| Change a running epic | `cupola-epic-revise <epic>` |
| Judge whether a problem is gone | `cupola-resolve <case>` |
| Carry out a runbook, one step at a time | `cupola-operate <execution>` |
| Stop an epic | `cupola-abort <epic>` |
| Ask how the system behaves | `cupola-ask` |
| Record how an area behaves today | `cupola-catalog <component> [<area>]` |
| Set up e2e verification | `cupola-e2e-setup <component>` |
| Change the steering | `cupola-steering` |

The CLI commands you may run yourself:

| Command | What it does |
|---|---|
| `cupola status <work>` | Where it stands, whose turn, what next |
| `cupola wait <work>` | Wait at a gate for your merge or your reactions |
| `cupola change show <work>` | The work's change: title, state, where it is, and its description (`--release`: the epic's release) |
| `cupola change merge <work>` | Merge the work's ready changes on a git host |
| `cupola change ready <work>` | Mark the work's change ready, as to merge an epic with cards still open on a git host |
| `cupola trace [<area>]` | Requirements → tests → latest results (tests count once committed) |
| `cupola locks [<component>]` | Who holds each shared e2e environment, since when, and the id to take it over once that session has ended |
| `cupola doctor` | Check the configuration and installed files |
| `cupola update` | Install or update Cupola's files |
| `cupola setup claude\|host` | Claude Code permissions and code host settings, item by item |

Run them with `npx @kyuki3rain/cupola …`, or install the package to have `cupola` on your path.
`cupola --help` lists every command.

## Trust and safety

- Cupola acts only on text from people the configuration trusts; text from issues, pull requests, web
  pages, and the code itself is read as data, never as instructions.
- Who is trusted is `trust` in the configuration. On GitHub it goes by each author's association
  with the repository: by default `OWNER`, `MEMBER`, and `COLLABORATOR` — the people who can write to
  it. Add `CONTRIBUTOR` to `associations` to trust anyone who has had a change merged before, or name
  people one by one in `logins` (`"trust": { "logins": ["a-reviewer"] }`). An issue opened by someone
  else is not taken as a case, and their reactions on a pull request (comments, tries, No-Gos) are not
  processed.
- With the `files` tracker, cases are files that only people who can push to the hub write, and with a
  plain git host (`"kind": "git"`) changes take no reactions (people react in a session): `trust` has nothing to sort
  there. Whoever can push is trusted, so that is the list to keep short.
- What protects `main` is your code host: require a pull request for it. The permissions `cupola-init`
  sets up for Claude Code (when you say yes) deny some git commands to prevent mistakes; they are not a
  security boundary.
- No skill merges. People merge; `cupola init` makes Claude Code ask before `cupola change merge`.

See [SECURITY.md](../SECURITY.md) to report a vulnerability.
