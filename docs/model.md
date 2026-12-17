# Cupola model

> **Status: implemented.** The [guide](guide.md) teaches this model and the code follows it. Nothing
> needs migrating: no work was in flight, so it replaced the earlier method outright.

Japanese: [model.ja.md](model.ja.md)

This document describes what Cupola manages, where people judge, how people and the AI talk to each
other, where state is kept, and which skills a person uses. It does not describe file formats or CLI
options.

- [Overview](#overview)
- [Case](#case)
- [Work](#work)
- [Spec](#spec)
- [Gates](#gates)
- [Messages](#messages)
- [State](#state)
- [Skills](#skills)
- [Outside the flow](#outside-the-flow)
- [Open points](#open-points)

## Overview

```mermaid
erDiagram
  CASE }o--o{ EPIC : "met by"
  CASE }o--o{ CATALOG : "met by"
  CASE }o--o{ OPERATION : "met by"
  EPIC ||--|{ SPEC : "has"
  SPEC ||--o| RUNBOOK : "delivered by operation: writes or changes"
  OPERATION }o--|| RUNBOOK : "follows"
```

- A **case** is a person's need, kept when someone wants to judge later whether it was met.
- **Work** changes the system or acts on it. There are three kinds: **epic**, **catalog**, **operation**.
- An epic is made of **specs**. A spec runs in a **full** or **light** mode and reaches production by
  **deploy** or by **operation** (then it writes or changes a **runbook**).
- People judge at three **gates** (G1, G2, G3), and elsewhere only when a **message** asks them to.
- All state is one append-only **event log**. Statuses are derived from it, never stored.
- Cupola depends on **git** and **cc-sdd** and on nothing else. Code hosts and trackers are reached
  only through **adapters**, in abstract terms.

The development flow is everything the `cupola` skill can lead to: cases, and the work that meets them.

## Case

A case is a need a person brings, with how they will know it is met. It names no solution.

- A case is optional for every kind of work. It exists when someone wants to judge, after the work is
  released or done, whether the need was met. A clear request ("add CSV export") needs none: the
  release is the answer.
- A case can exist on its own (the need is known, the solution is not), and it can be met by any number
  of works of any kind; a work can serve several cases. For example, an epic writes a runbook, an
  operation follows it, and only then is the case met.
- A case is **backlog** until a trusted person marks it **ready**: that is the decision that it is to be
  worked on. Anyone may put a case in the backlog, the AI included (what it noticed, a catalog's case
  candidates); only a person makes it ready, and a person may take that back (it is backlog again).
  Nothing waits on either. On GitHub issues a person marks it with the `ready` label (removing the label
  takes it back); elsewhere with `cupola case ready` in a session. Cupola never sets the label itself.
- The AI drafts an epic only for a ready case. A person who asks for an epic for a backlog case decides
  by asking: the case is made ready first, then the epic is linked.
- A case's text (the need, how to tell it is met) lives in the tracker; its history and state live in
  the [log](#state). The tracker is reached through an [adapter](#adapters): GitHub issues, or files in
  the hub.
- Its states, all derived from the log:

  ```mermaid
  stateDiagram-v2
    Backlog --> Ready: a person marks it ready
    Ready --> Backlog: a person takes that back
    Ready --> InProgress: a work is linked
    InProgress --> Review: every linked work has ended, one of them done
    InProgress --> Ready: every linked work was stopped, or unlinked
    Review --> Done: judged met
    Review --> Ready: judged not met (its works are not judged again)
    Backlog --> Withdrawn: withdrawn
    Ready --> Withdrawn: withdrawn
    Review --> Withdrawn: withdrawn
  ```

  Only a trusted person records a judgment (met, not met, withdrawn). **Met** and **withdrawn** end the
  case and close it in the tracker; **not met** keeps it ready, with the reason, so that new work can
  be linked.

A case is not a work; it is the layer above the works.

## Work

Every work is placed by what it changes: the behavior catalog (what the system promises), the
implementation (what it does), or neither. Tests are not the implementation here: a catalog adds them
without changing what the system does.

| | implementation unchanged | implementation changed |
|---|---|---|
| **catalog unchanged** | **operation**: follows a released runbook | **epic** |
| **catalog changed** | **catalog**: records the implementation as it is | **epic** |

| Work | Holds | Gates |
|---|---|---|
| **epic** | one or more specs | G1 → G2 → G3 (G3 only with two or more specs) |
| **catalog** | no spec; one catalog covers one component | G2 |
| **operation** | nothing; it follows a released runbook | none |

Every work moves through the same few states, and only through the events listed in
[Messages](#messages); free text never moves it.

### epic

An epic changes what the system does, and usually what it promises. It holds requirements,
per-component contracts, and their composition; the AI sets its goals so that they can be checked
mechanically.

- Every epic passes G1, however small. Restoring behavior the catalog already promises (a bug fix),
  refactoring, upgrading a dependency, and adding a feature are all epics. (This is a trial: G1 is
  never skipped until practice shows it should be.)
- A spec cannot change its epic's contract; that goes back to the epic.
- An epic with two or more specs has one more phase of its own, **accept**, run once every spec has
  passed G2 and before G3 opens: it checks the goals mechanically on the epic's branch, with every
  spec merged and the default branch taken in. A failing goal sends the spec at fault back (the refused-G3
  path), or, when no spec is at fault, blocks. An epic with one spec has none.
- An epic ends at its release (see [Gates](#gates)).
  Running operations afterwards is not part of the epic.
- Goals that depend on operations having run (for example, every tenant migrated) are not epic goals;
  they belong to a case.

### catalog

A catalog writes down what one component does today as catalog entries, ties each to a test (written
if missing), and checks with mutations that the tests would catch a change. It changes no production
behavior, so it passes only G2.

- A catalog records **everything** the component does, as the code does it, and pins it with tests: what
  looks wrong too. Leaving behavior out would leave it unprotected (a later refactoring could change it
  unnoticed), and "looks wrong" is only the AI's reading.
- What looks wrong, and code too tangled to check from outside, becomes a **case candidate**: a case the
  AI files in the backlog, saying that Cupola filed it while recording a catalog, what the code does
  today (and the entries that record it), why it may not be what was meant, and what it may be instead.
  A person reads it and either withdraws it (it is as intended) or marks it ready. A catalog never
  creates an epic, and never decides what is wrong.
- Differences between the catalog and the code found before the catalog starts are decided the same
  way: each is recorded as the code does it, and one where the other side (an agreed entry, the docs) may
  be what was meant is also a case candidate. A catalog run never asks.
- One catalog covers one component; several components are several catalogs.
- While pinning, the AI may find its own draft wrong about the code. Nobody has agreed to the draft yet,
  so it corrects the draft to the code.
- A component's catalog is not used exclusively. A catalog and any number of epics can change the same
  component at once; what keeps an entry from being recorded over newer behavior is the re-check before
  the merge (see [Gates](#gates), "A catalog entry is checked again before it is merged").

### operation

An operation acts on the running system or the world around it without changing the design or code: it
follows a released runbook with the parameters it is given.

- An operation passes no gate. A person starts it; the released runbook is the agreement.
- An epic's runbook spec declares the operations to run after the release, with their parameters. The
  release creates them, ready for a person to start, in the order the runbooks depend on. An
  operation started by hand is given its parameters when it is created, never at a gate.
- The release authorizes every step. An explicit "go on" before an irreversible step is a step of the
  runbook, not a gate.
- If a step fails or a stop condition is met, the operation is blocked (a [message](#messages)) until a
  person fixes it, or holds the operation and stops it.
- Departing from the runbook is recorded with reasons, and may propose changes to it. The runbook itself
  changes only through an epic.
- An operation ends when its last step is recorded, or when it is stopped.
- Its log is evidence when a case is judged. There is no gate after an operation.

### Who may create work

The AI may create anything whose effect stops at a later gate or waits for a person, without asking:
cases in the backlog (they wait to be made ready), epics for ready cases or at a person's request (they
stop at G1), catalogs (they stop at G2). Examples: the case that removes a form kept for compatibility, a
difference found while comparing the catalog with the code, a problem a spec ran into. Each records
where it came from. Starting an operation is the one thing only a person does, since nothing stands
between it and production.

## Spec

A spec is one unit of an epic that passes G2. Specs are per component; skills see only components, and
the CLI maps components to repositories and paths. Every spec has two independent properties:

| Property | Values |
|---|---|
| **mode** | **full**: through cc-sdd (requirements, design, tasks, implementation). **light**: a short design note, then build, verify, review. |
| **delivery** | **deploy**: merged into the repository and reaches production with the release. **operation**: writes or changes a runbook, which operations follow after the release. |

- The AI proposes each spec's mode when it writes the epic, and a person sees it at G1. If light turns
  out not to be enough, the AI moves the spec to full; that touches nothing in production.
- A full spec runs the cc-sdd route (acceptance tests written blind from the goals, the behavior model, design, implementation
  of the tasks), then the shared phases: mutation check, doc, review, and e2e where the project has e2e
  environments for the component (the design phase says when it has not, and the phase is skipped).
  Review sends findings back to implementation for up to three rounds; the last round's findings are
  fixed too, and the work goes on without another review. Only what a person must decide goes to one. A phase is
  given `redoReason` whenever it runs again (the review's findings, what a later phase sent back, a No-Go's
  reason, a base that moved), a review is given `review.round` and `review.maxRounds`, and every phase after a base
  was taken in at G2 is given `baseMoved`: notes that cite test counts or other figures from before are
  refreshed.
- Light still verifies: code by its tests, a runbook by a rehearsal in a test environment. G2 gets the
  same kind of evidence in either mode.
- A **runbook** is a document kept in the repository: the steps, how to tell each worked, when to stop,
  how to undo, and the parameters a run takes. A spec delivered by operation writes or changes one;
  such a spec is usually light, but a complex script can be full. What is merged and deployed goes by
  deploy; what people or scripts do to the running system goes by operation. A migration script is code
  (deploy); running it is a runbook (operation).
- Specs can depend on each other, runbooks included (a data migration can be rehearsed only once the new
  code is in the test environment); the run takes them in dependency order.
- How many changes (pull requests) an epic produces, and who merges them, follows from where the
  components' code and documents live, not from the model.
- **A goal line.** Each spec in the epic's front matter may carry `goal:`, one line saying what the user
  gets from the spec in plain words, as a user would say it. Gate texts show it to the people who judge,
  so it holds no ID, mode or phase.
- **How to try.** A spec's human-facing note (light: the design note; full: the implementation note)
  has a section `## How to try`: short steps to copy, each followed by what it prints, in a throwaway
  directory or home, with no internal IDs and no shell tricks to see a result (an exit code is said in
  words), covering the feature as a whole including how it combines with what exists. The gate inlines
  the section (capped) with a link to the file on the code host. The review phase checks that it exists
  and a stranger can run it, and sends the spec back otherwise.
- **For the person judging.** The same note starts with a part for the person who judges it, in the
  configured language, ended by a line `<!-- precise layer -->`: what changes for its users (before and
  after), what is worth seeing with their own eyes, what was decided (by people, and each point the AI
  settled that a person might settle differently), what to watch out for (left for later, problems found
  outside the spec), and what the AI checked (a line per phase: tests, mutation, review, end to end). The
  gate's change leads with what the person decides and this part; the steps of "How to try" are folded
  under it, since the AI has run each one. The review phase checks the part against the diff.
- **Checks on recorded work.** A rule a run can check is checked by the CLI, not only stated to the agent.
  `run record` takes a phase's `done` or `redo` only once its work is committed and pushed, and a `done` only
  when, from the phase that writes the note for people on, its `## How to try` has a command to copy (in
  backticks), reads no exit code with `$?`, and names no goal ID (`E<n>`) or hyphenated epic or spec ID outside code,
  and its part for the person judging is there, not empty, and names no such ID either; and, after
  a full spec's acceptance phase, when every line the acceptance tests were written with is still in its file (as a formatter may
  rewrite it: wrapped, quoted, with commas; imports are not compared),
  or the file is listed under `## Acceptance tests changed` in the implementation note (with why). Tests
  added around them change nothing. A refusal says what to fix; the runner gives it back to the same agent
  once. The log keeps the commit each phase started and finished at, which is how the CLI knows what the
  acceptance phase wrote.
- **Texts shown to people use plain words.** No gate IDs, phase names, spec or epic IDs, or light/full
  outside the start gate, where a person judges the mode. A gate is named by what it asks.

## Gates

A gate is a point fixed in advance where a person must judge.

| Gate | Name | Where | What the person judges |
|---|---|---|---|
| **G1** | start | every epic, before its specs begin | Whether the goals the AI set are right, whether anything regresses or is affected, whether this is what is wanted, and each spec's mode. |
| **G2** | acceptance | each spec; each catalog | Assuming the mechanical checks pass, whether there is impact or behavior G1 could not show. Code has been verified in a test environment; a runbook has been rehearsed where it can be. |
| **G3** | release | an epic with two or more specs, of any delivery, once every spec has passed G2 | Releasing it: everything is merged into `main`, code is deployed, and runbooks may be followed. |

- **Where a spec merges.** With one spec, it merges into `main` at its G2, and that G2 is the release.
  With two or more, specs merge into the epic's branches at G2, and G3 merges them into `main`. This
  holds whatever the specs deliver: runbooks can depend on each other, so an epic with several of them
  is released as one, even when it deploys nothing.
- **A base that moves while a spec waits at G2.** Another spec's G2 merged into the epic's branch can
  leave a waiting spec's change behind or conflicting. `run next` on a spec waiting at its G2 therefore
  takes the base in like before a phase: a clean merge is pushed, a textual conflict is the AI's to
  resolve and finish with `run sync`, a behavioral one a blocking message. A base taken in at the gate
  sends the spec back to its tests (light: verify; full: the mutation check, and the phases after it)
  as a redo noting that the base moved and what came in, which closes the gate's message; the same
  change stays, and the gate opens again, as a new round, once the phases are done. `status` shows
  "the base moved" for such a spec from the branches as last fetched (`sync` fetches them); a base that
  is not ahead changes nothing.
- **A catalog entry is checked again before it is merged.** The catalog is not locked, so two works can
  change behavior and its entries at once, and git merges what they wrote without a conflict even when
  one records behavior the other changed. Each entry is tied to tests that a mutation showed would catch
  a change, so a stale entry is found by running them on what will be merged. Before a gate that merges
  into the default branch (the G2 of a one-spec epic, the G2 of a catalog, G3), and before each phase,
  the run compares the branch with the default branch: when the default branch moved and either side
  changed catalog entries since they parted, it takes the default branch in, and a branch already past
  its tests (or waiting at its gate) goes back to them as a redo, like a base that moved (a spec:
  verify or the mutation check; a catalog: the mutation check; an epic: its accept phase). The redo's
  reason lists the entries each side changed, with how each is verified. The phase runs the tests of
  every entry listed (an entry checked by hand is checked again; one with no test is read against the
  code), and of any entry whose behavior the other side's code may change. An entry that no longer
  holds is resolved as behavior, never as text: a catalog corrects its own draft to the code; an epic
  whose change supersedes the entry retires it and adds the new one; when both sides are right and
  differ, the phase is blocked and a person decides. A branch whose default branch moved without
  touching any entry, on either side, is not sent back for it. A person who merges a gate before the
  run has looked again merges without this check; a stale entry left that way shows as failing in
  `cupola trace`.
- **What the gate says.** Each spec of an epic has a one-line `goal` in the epic's front matter: what
  the user gets from it, in a user's words (optional for older epics, which fall back to the epic's
  title; `cupola check` and `epic new` warn when it is missing). A G2 says "This spec delivers: <goal>",
  where to read "How to try" and on which branch, and, when other specs of the epic are not accepted
  yet, that if one of them is merged first this one may show a conflict, which the AI resolves. A G2
  that is the release (one spec) says that merging it releases the epic. G3 lists the epic's specs in
  plain words (`<spec> (<component>): <goal>. How to try it: <note> (on the branch <epic branch>)`),
  and ends with "after you merge: the epic is released". The mode and the delivery are not repeated at
  G2 or G3: a person judged them at G1.
- **What status says.** A running spec or epic says what it waits for, derived from the open gate
  messages and the accept phase: `waiting at G2`, `waiting at G3`, `being checked as a whole before G3`
  (the epic's accept phase: after the last G2 and before G3 opens, with nothing for a person to do),
  `ready for G3` (the AI opens it next). Where the host adapter gives the address of the change that
  presents a gate, `status`, `sync`, `epic new` and the runs that open a gate print it. `status` and
  `epic new` warn when the checkout of the default branch is behind origin's.
- **A gate that needs several merges** (its changes are in several repositories) is answered only when
  all of them are merged.
- **The release has one fixed order.** Code is deployed first; runbooks are followed after it, in the
  order they depend on. An epic is released once. A change that needs a runbook before code (migrate
  data, then deploy what relies on it), or code again after a runbook (remove the old form once the
  data is moved), is two epics: the later one starts once the earlier one's operations are done, and a
  case ties them together when someone wants to judge the whole.
- **Nothing reaches production before the release.** A runbook is followed only after its epic is
  released.

## Messages

Everything people and the AI say to each other, in either direction, at any time, is one concept: a
**message**. A message belongs to the project (nothing exists yet), a case, or a work (or one of its
specs), and has:

- **direction**: AI → person, or person → AI
- **effect** on the work: **none** or **hold**
- **blocking**: whether the work waits for an answer
- **addressee**: who is asked (anyone trusted, if no one is named)
- **options and a recommendation**: for AI → person
- **answer**: the option chosen, and why when it departs from the recommendation

**Work proceeds when no blocking message is open.**

### States and the events that move them

A work's state changes only through these events. Each is a fixed choice, never a reading of free text.
A catalog or an operation starts in Running.

```mermaid
stateDiagram-v2
  BeforeG1: before G1 (epic)
  BeforeG1 --> Running: G1 accepted (merge)
  Running --> Running: a gate accepted (merge) / No-Go (redo)
  Running --> Done: the last gate is passed (an operation: its last step recorded)
  BeforeG1 --> Held: hold confirmed
  Running --> Held: hold confirmed
  Held --> Running: go on (back to where it was held from)
  Held --> BeforeG1: rethink (epic only)
  Held --> Stopped: stop, with a reason
```

- **Gates**: accept is the merge; No-Go sends the spec or catalog back to the phase its reason names
  (the AI asks its author when the reason does not say). On GitHub a No-Go is a review that requests
  changes, its text the reason.
- **Hold** is the only way a person stops a work. In a session a person says "wait" in any words; the AI
  shows it back as a hold, and the hold is recorded only when the person confirms. On GitHub the `hold`
  label on the work's pull request is the hold, confirmed by being a fixed choice; removing it answers the
  hold question with go on, and once the work is not held any more (answered in a session too) the
  adapter takes the label off. Until then, and once it is
  held, no new phase starts: a phase already running may finish and be recorded, and `run next` waits
  (with a reason that says so). A pause is per work: words about one spec pause the whole epic, which
  the confirmation says in plain words, together with what stops, what stays (nothing already merged is
  undone, open pull requests stay as they are) and what each choice does.
- **Where it goes back to.** "Go on" returns the work to the state it was held from: a draft held
  before G1 returns to before G1, not to running.
- **The hold question.** A hold opens a blocking AI → person message to the person who held: **go on**,
  **rethink** (epics only: a revision that goes back through G1, deciding for each spec whether it is
  kept, redone, or dropped), or **stop**. Stopping a work is only ever this answer, given explicitly,
  with a reason. The question says what stops and what stays, what each option does, and either what
  the AI recommends or that it has no recommendation.
- Blocked runs and decisions during a run open blocking messages too, but they never move the state;
  the work simply waits.

### Whose turn

Whose turn it is follows from the log:

- **A person's**, for every open blocking message addressed to them (or to anyone trusted, if no one is
  named). Status lists them all. The next step it gives a person is the oldest of them that is not a
  gate (a confirmation, a hold question, a stale-lock question, a follow-up), and a gate only when
  nothing else blocks: what stands in the way comes before the merge a person may think of first.
- **The AI's**, when no blocking message is open, or when someone's words have not been interpreted yet
  (the next step is then `cupola-talk`).

### How people talk

People never give IDs or structure. In a session they say what they mean, and the AI interprets it
against the open messages and the state of the work: which message it answers (if any; otherwise it
starts a new one), and whether it is a hold or an answer.

On a code host or tracker Cupola reads no words: no comments and no reactions. Free text there needs
reading, confirming and deciding whose it is, and the host already has fixed actions that its own
permissions guard. So a person acts there only through them: the merge (accept a gate), a review that
requests changes (No-Go, its text the reason), a label (`hold` on a work's pull request, `ready` on a
case), and a close (of a pull request: a hold; of a case: withdrawn). Anything else, answering a question
with options included, is said in a session; the host shows the question and says so.

- Input with no effect (a question, a remark, a request that changes nothing, such as trying two
  variants and comparing them) is answered and recorded at once.
- Input that would answer a message or hold a work is shown back as an interpretation ("recorded as
  answer B to the question on authentication; the run resumes") and recorded only once the person
  confirms it. When several readings are possible, the AI offers them as options. A misreading can
  never move the work.
- Wanting something changed after G1 is a hold, and the hold question recommends rethink. Before G1 the
  epic is still a draft, and the AI simply rewrites it.
- Plain words are read as a hold in any wording ("not yet", "let me look first"), and the person is
  never asked to say "hold".
- **A hold is per work, not per spec**: the specs of an epic share its goals and depend on each other, so
  stopping one while the rest runs would leave a half-changed whole. The confirmation says so.
- The hold question recommends rethink when something was to change, go on when the person wanted only
  time, and **nothing when the person is undecided**, with a clause saying why.
- While a hold or its question is pending, phases already running finish and are recorded, the next one
  does not start, and the AI never answers the question for the person.

AI → person messages are non-blocking by default: the AI takes its recommendation and shows it at the
next gate, or, where no gate follows (an operation), in the status and the log. They block only when a
wrong guess would be expensive to undo. A blocking message no one planned for is a sign that a gate is
in the wrong place.

### What the current mechanisms become

| Mechanism | As a message |
|---|---|
| Gate (G1, G2, G3) | A blocking AI → person message fixed in advance. The answers are accept (the merge) and No-Go. |
| No-Go, or a review that requests changes | The reject answer to a gate: the spec or catalog is redone from where the reason says. |
| No-Go with no reason | Answered by a blocking AI → person message to its author: what was wrong, and where to restart. |
| Decision card before G1 | A non-blocking AI → person message: unanswered, its recommendation is taken, and it stays visible. Unlike now, it no longer keeps the change a draft. |
| Decision card during a run | A blocking AI → person message. |
| Blocked run | A blocking AI → person message whose answer is a fix in the world, not a choice. |
| Change closed by hand | Taken as a hold by whoever closed it: the hold question goes to them. |
| Comment, question | In a session, a person → AI message with no effect; the AI replies. Comments on the host are not read. |
| Try | A person → AI message with no effect; the reply is the comparison. Taking a variant in is a No-Go that says so. |
| Revising an epic | Before G1, rewriting the draft. After G1, a hold answered with rethink. |
| Abort | A hold answered with stop. |
| Hold ("wait, let me rethink") | New: nothing does this now. |
| `ask:` | The addressee. |
| ADR | The reason recorded with an answer that departs from the recommendation. |
| Trusted people | Which authors' messages count. |
| Approving a pull request | Not a message. Only the merge answers a gate. |

### Rules fixed while building

- **Who may answer.** The addressee decides whose turn it is, not who may answer: any trusted person's
  choice counts.
- **Departing from the recommendation needs a reason.** An option other than the recommended one
  needs a `why`; nothing else does, except that **stop** always does and **rethink** is refused outside
  an epic. A gate's No-Go needs none: gates have no recommendation.
- **A confirmation is blocking**, so a person's "wait" pauses the work at once, before any hold is
  confirmed. It is applied together with what it carries out: a confirmation that could not be carried
  out is refused and stays open. It may offer alternative readings, each carrying its own proposal.
- **A reply is recorded and never open.** A No-Go with no reason opens a follow-up to its author (what
  was wrong, where to restart); the spec cannot start redoing until it is answered.
- **A change closed by hand** by a trusted person is a hold, by that person, and the gate's message
  becomes moot (resuming opens a new round). Cupola's own closing of a round is not a hold. Plain git
  cannot tell a change was closed, so this needs an adapter or `cupola change closed`.
- **Rethink** keeps `rethinking` until G1 passes again; the AI then decides, per spec, keep (its phases
  stay), redo (its phases restart with the reason) or drop (`spec.dropped`: the spec ends, and the revised epic must not list it). A rethought epic's branch takes in the
  default branch first, so its revision can be merged again after a squash merge.
- **What a drop does, and which gate applies after it.** A dropped spec is derived as `dropped`: it is no
  longer one of the epic's specs (not in the counts of accepted specs, the steps, G3's list or the notes
  the adapter writes), its open gate message is moot, its change is closed (the adapter closes the pull
  request with a plain note), its run lock is released, and `run finish` removes its worktree and local
  branch. Only a spec that is not yet accepted can be dropped: an accepted spec's work is already in the
  epic's branch, so it is kept or redone. A dropped id is not reused. **The gates follow the revised
  document**: if one spec is left, its G2 is the release (into the default branch, no G3); if several
  are left, G3 applies. When a revision changes which of the two applies (two specs to one, or one to
  several), a kept spec that was waiting at G2 has its change closed and goes back to verify, so that
  its change is opened again against the right base; a kept spec that was already accepted into the
  epic's branch cannot be left alone there (no G3 would release it), so it must be redone.
- **A rethought G1 is not a refusal.** The G1 that opens after a rethink says "This replaces the earlier
  plan after your pause" with the `--note` of `epic revise`, states the plan in one line (title and each
  spec's goal), and never claims an earlier attempt was refused unless the round right before it was.
- **What the host shows after a rethink or a redo.** The adapter closes the pull request of any change the
  AI closed (a dropped spec, a kept spec sent back, a spec redone after a refused release) when no open
  change of the log still uses its branch, with a plain "Replaced" note that points to the new start
  request, and gives it a one-line title and description in place of the old gate text. A change a person
  closed is theirs: it holds the work and nothing is closed for them. A pull request kept for a later
  round on the same branch is moved to the base its change goes to, so that merging it cannot land
  elsewhere. While a work is held, every open pull request of it is a draft with the pause notice and a
  pointer to where the question is.
- **What people decided travels with the work.** A phase is given the answers people made to the epic's
  questions (and whether each departed from the recommendation, with the reason) and the reasons of the
  No-Gos the work was sent back with. They override the epic's "adopted" lines and stand through redos;
  the redo reason is only the latest. A phase never redoes work to undo a decision: if one cannot be met
  without changing a goal, the phase is blocked; a review that finds a conflict with a decision, or needs
  a person to change the epic, is blocked too, never a redo. The first phase to notice that a decision
  contradicts a line of the epic's text (an "adopted" line, anything but a goal) amends that line, saying
  "decided by <person>: <choice>", so that the epic read at G2 is true. (Found in a trial: a departure answered after G1 was
  recorded and became an ADR, but the build still followed the epic's text, and a review's redo replaced
  the person's reason.)
- **A finished work shows no step once it is tidied up.** A released or stopped work has a tidy-up
  step only while a worktree, a local branch or a lock of it is left (derived from them, so no event
  records the tidy-up); after `run finish` only its one-line state remains in the status.
- **Language.** Text the AI writes to people (questions, confirmations, readings, hold questions) is in
  the configured `language`, whatever language the person wrote in; people may write in any language
  and the AI reads it.
- **Stop** cleans up: worktrees and local branches go, and the work's locks are released.
- **Epic branches are per repository.** `epic/<id>` exists in every repository where a spec works; with
  two or more specs, a spec's G2 change targets it, and G3 opens one change per repository whose epic
  branch is ahead. A spec's branch and the epic branch take in their base before each phase and before
  a gate; textual conflicts are the AI's to resolve, behavioral ones become a blocking message.
- **A refused G3** has no phase to restart from: the AI names the specs to redo and from where, and the
  epic waits for them like for any spec.
- **The epic document carries the dependencies and operations.** Each spec has `depends_on`; an
  operation spec lists the operations to run after the release (`runbook`, `params`). The release
  creates them in dependency order. An operation is *ready* while it has no step and no phase.
- **An operation is started by a person, and waits for the one before it.** The start is a person's
  `phase.started` (the first recorded step counts as one too). An operation the release created waits, with
  no step, until the one before it in the release's order is done. One created by hand needs a runbook that
  some epic declares among its operations and that epic has been released; it is given its parameters then,
  and they must match the runbook's declared ones. A step is recorded against the runbook's steps: out of order,
  added (`X1`, …), or ending early is a departure and needs its reason; a failure or a stop condition opens a
  blocking `blocked` message, and an operation can propose a runbook change (a non-blocking message).
- **A catalog's decisions travel with the work.** The decisions made beforehand are written into
  `work.created` as the decisions file. The run reads them and never asks. Behavior it meets that was not
  decided and looks wrong is left out, and a minimal epic (one spec, one goal) is created for it, from the
  finding, and stops at G1; it is linked to the same cases.
- **The catalog is not locked.** Two works that change one component's catalog run together. A git
  merge catches a textual conflict but not a semantic one (an entry recorded for behavior the other side
  changed, in lines git merges cleanly); the tests tied to the entries catch it instead, at the re-check
  before the merge (see [Gates](#gates)). `changes_catalog` in an epic is still read, and does nothing.
  A `catalog:<component>` request left in the log by an earlier version is freed by `run finish` or by a
  person, as before.
- **A waiter gives up its place when its wait times out**: all its lock requests are withdrawn (reason
  "gave up waiting"), and it asks again later at the back. Needs are requested one at a time in name
  order, so two phases that each need several cannot deadlock. A pool gives its free member, else the
  one with the shortest queue.
- **A case judged not met stays open**; with no new work linked it returns to "no work". Works that
  were stopped count as ended. Only a trusted person judges; the AI may open cases but never judges.
- **A failed epic accept** redoes the specs it names or opens a blocking message about the epic.
- **An ADR names its message** (`from: message <id>`); whether one exists is read from the ADR files,
  not from the log.
- A catalog finding becomes a thin epic (one check spec, one goal whose verification the agent
  supplies) that stops at G1.
- **Trust** is a list of logins in the configuration; with none, or with no adapter that can judge host
  accounts, everyone counts.

## State

All state lives in one place: an **append-only event log** on a dedicated branch of the hub
repository.

```mermaid
flowchart LR
  subgraph core[Cupola, which knows no host]
    LOG[(event log)] --> DER[derived: open messages, whose turn, next step, who holds what]
  end
  S[sessions and skills] -->|append through the CLI| LOG
  AD[adapters] -->|choices| LOG
  DER -->|presentations, derived state| AD
  AD <-->|host-specific| H[GitHub, tracker, ...]
  DER --> ST[cupola status]
```

- **Events are facts**: a phase started or finished, a message opened, an answer given, a change merged,
  a lock requested or released. An event is never rewritten; an answer is a new event that refers to
  the message it answers.
- **Everything else is derived**: open messages, whose turn it is, the next step, who holds what, and
  every status.
- **Agreements stay in the repositories.** Epics, specs, runbooks, catalogs, and ADRs are documents that
  pass through gates. The log holds only where the work stands, so a pull request's diff is agreements
  and code, nothing else.
- **One file per event.** Every write is a commit on the branch, pushed at once and retried on top of
  whatever was pushed first, until it is pushed (today's branch store gives up after three tries).
  Writers never touch the same file, and the branch's commit order is one total order of events. Anyone
  can pick the work up. The AI needs to be online anyway.
- **Nothing is deleted when a work ends.** Cases outlive works and need their history as evidence, and
  "done" is itself derived from the log.

### Events

Every event has the same envelope: its place in the order (one file, ordered by commit), `at`, `by`
(a person, or an AI session and its CLI version), `via` (a session, or an adapter and the host's ID),
`about` (the project, a case, a work, or a spec), and `method`.

| Group | Event | What it records |
|---|---|---|
| Things and links | `case.opened` | Where its text lives in the tracker, and where it came from. |
| | `case.readied`, `case.unreadied` | A person marked a case ready to be worked on, or took that back. |
| | `case.linked`, `case.unlinked` | A case tied to a work, or untied. |
| | `case.resolved` | Met, not met, or withdrawn, with the reason. |
| | `work.created` | Kind, component, where it came from, its cases; for an operation, its runbook and parameters. Operations the release creates are this event too. |
| | `spec.mode-raised` | A spec moved from light to full, with the reason. |
| | `spec.dropped` | A rethink ended a spec that was not yet accepted, with the reason. |
| Progress | `phase.started` | The work or spec, the phase, the session running it, and the commit its worktree stood at. |
| | `phase.finished` | The outcome (done, redo from a named phase, blocked, needs a resource, later phases skipped), a note, and, for a spec's phase done, the commit it ended at. |
| | `outside.created`, `outside.cleaned` | Something made outside the repositories (a cloud resource, say), and its cleanup. |
| | `step.recorded` | One runbook step of an operation: its result, its checks, any stop or undo, any departure with the reason, and whether it was the last step. |
| Talk | `words.received` | A person's words as written in a session: author, text, target. |
| | `words.interpreted` | How the AI read them: a reply only, a proposed answer to a message, or a proposed hold. |
| | `message.opened` | An AI → person message: its kind (gate, question, blocked, hold question, confirmation of a reading, follow-up to a No-Go, reply), blocking, addressee, options, recommendation. |
| | `choice.made` | The option chosen on a message, by whom, and why. |
| Host facts | `change.opened` | A change (pull request): its repository, host reference, the commit it was at when opened, and the gate it is for. |
| | `change.merged`, `change.closed` | A change merged, or closed unmerged. |
| | `work.held` | A person held a work with a fixed act on the host (on GitHub, the `hold` label): nothing to confirm. |
| Exclusive use | `lock.requested`, `lock.released` | A request for a resource (with the machine and session process it was made from, when known), and its release, with a reason when someone releases or withdraws another's: a person, or a waiter that proved the holder gone. Taking over is a release followed by a request. |

- **Derived, not recorded**: statuses, open messages, whose turn it is, held / running / stopped (from
  the choices on the confirmation and the hold question), gates passed and the release (from merges),
  and review rounds (from the review phase's redos). One path checks every choice, so "only fixed
  choices move a work" is the code itself.
- **Merges are read from git** by the CLI, not reported by an adapter, so the gates work on a plain git
  server. Only closing a change unmerged comes from an adapter.
- **Ids**: a message, a piece of words, a lock request and an outside resource carry an id their writer
  chooses; answers, releases and changes refer to them by it.
- **A confirmation applies what it confirms**: choosing `confirm` on a message that proposes a reading
  (an answer to another message, or a hold) records that proposal as the confirming person's own
  choice, through the same validation.
- **A rejected gate is opened again as a new round.** Cupola closes the previous round's changes
  (`change.closed`) and opens a new message and change; the reject answer's reason travels with the
  redo. A No-Go at G1 means the AI rewrites the epic and opens G1 again.
- **A blocked message has one option**, `fixed`: the answer is a fix in the world, recorded through the
  same validating path as any choice.
- **Merge detection** needs only git: a change counts as merged when its tip is in the default branch,
  or when the files it changed match its tip there (squash, rebase). The recorded head stands in for a
  deleted branch. A merge commit is the plainest for gate changes; a squash of a change whose files also
  changed on the default branch meanwhile and were merged with a mix of both is not recognized until
  someone looks. The remote branches `epic/<id>` and `spec/<id>/*` may be deleted on the host once
  released (or by its auto-delete setting).
- **A gate's changes are opened together**, so that its answer is not complete early.
- **Words keep their text**: they are evidence when a case is judged, and can be read again.
- **No ingest cursor**: host input is deduplicated by its host ID, and where to read from is derived.
- **The list of specs** is not an event: it is read from the epic's document as merged at G1.
- What today's progress record keeps and the log does not: the active marker (a `phase.started` and
  the lock on the right to run), the serial and lineage (commit order), the card a work started from
  (`work.created` says where it came from), and case drafts (the AI opens cases directly).

### Waiting and exclusive use

`wait` waits until a condition derived from the log holds. Exclusive use is built on it:

1. Append a request for the resource: a shared e2e environment, or the right to run a work.
2. Wait until your request is the earliest unreleased request for it in commit order. You hold it.
3. Append a release when done; the next waiter sees its turn.

Two simultaneous requests are always ordered by the branch, so a resource is never held twice unless a
person takes it over; waiting can be slow, never wrong. The same `wait` covers a gate waiting for a
merge or an answer, and an operation waiting for the one before it. The status shows who holds or
waits for what and since when, and a person releases a holder or withdraws a waiter whose session is
gone, or takes the resource over, with a message. `cupola run release` is that person's command; the AI
never runs it.

A holder whose session is gone is told from one that is only quiet, by the CLI and never by the AI's
judgment. Every request records the machine (`host`) and the process that owns the requester's session
(`process`: the topmost ancestor of the CLI that is not pid 1, so that if it is dead, everything under it
is). Both are optional, so older events still validate.

- **Provably gone.** A waiter that finds its holder on the same machine with that process gone releases
  the holder itself, and the release records why. Anything short of proof (another machine, no record, a
  process that is alive or cannot be checked) proves nothing.
- **Stale, not proven.** When no event of the holder has been logged for a long time (four hours), the
  waiter opens one blocking question to anyone trusted, with the holder's session, since when, its last
  event, and its machine, and the options `release` (recommended) and `wait`. A person's `release` frees
  the holder, with the person and the reason recorded. `wait` closes the question; it may be asked again,
  but not before another such interval, and never on every poll.
- Only resources held within a phase are judged this way (the right to run, shared e2e environments).

Locks move into the log: today they are refs in each component's repository.

Shared e2e environments are such resources, named `e2e:<environment>`. A phase whose plan names
environments (an id, or `pool:<name>` for any one member) ends with the outcome "needs a resource"; the
next run requests each (a pool's free member, else the shortest queue), one at a time in name order so that
two phases never wait on each other, and gives the phase again once all are held. The requests are released
when the phase is recorded, whatever its outcome. A run that waits longer than it was told to withdraws its
requests, so that a runner that went away holds nobody up; a holder that is gone is freed as above.

The status shows the waiting states too: a spec waiting at its gate, for the specs it depends on, for
an environment (and for whom), for a hold's answer, and the epic's own accept phase
once every spec is accepted, so that a person is never left guessing what is going on.

### Adapters

There is no server, so a code host shows only what the CLI last synced. A person's merge, review, label
or close is read, and answered on the host, at the AI's next run, which always runs `cupola sync`; the
skills' reports say so after any person's action. Comments and reactions are not read (see
[How people talk](#how-people-talk)).

Cupola depends on git and cc-sdd, and on nothing else. Cupola keeps the events; adapters connect them
to the code host and the tracker. The coupling is loose: Cupola speaks only in abstract terms, and how a host shows and captures them is the adapter's
own business.

- **Out, from Cupola**: *presentations* (a message and its options as abstract keys, such as `confirm`
  and `cancel`) and the *derived state* of each work (whether a blocking message is open, whose turn
  it is, what is open). Cupola never says how to render them.
- **In, to Cupola**: from a host, *choices* only (author, message, option key, and a reason where the
  option takes one), read from its fixed actions: merges, reviews that request changes, labels, closes.
  *Words* (author, target, text) come only from a session, through the CLI. Host input is ingested once,
  deduplicated by host ID, with where it came from; after that its origin makes no difference.
- **Inside the adapter**: everything host-specific. For example, the GitHub adapter turns a review that
  requests changes into the choice `reject` with the review's text as the reason, and keeps a change a
  draft exactly while a blocking message is open (the change's own gate message, which waits for the
  merge, does not count) or while the AI is redoing the work behind it (its gate message is closed, the
  base moved or a No-Go sent it back, and no new one is open yet: the pull request says "The AI is
  updating this ... Nothing to do now", and is ready again with a note when the gate opens again). It
  keeps the description of an open gate's pull request equal to what a new pull request would get: a new
  round, or a changed "How to try" note, rewrites the title and description, once (only when the text
  differs). The pull request of a dropped spec is closed with a plain note. It reconciles the host to the current state instead
  of reacting to single events, so a missed or repeated run corrects itself.
- **For a person who only sees GitHub.** From derived state alone (and the host), the GitHub adapter also
  shows, so that nobody is left guessing:
  (1) *Comments are said to be unread.* Every message comment says that comments are not read and how to
  act instead (the merge, a review, a label, or a session). (2) *Moves are said.* A short
  comment, once per occurrence (its own marker): a hold took effect ("Paused at your request; the pull
  request is a draft until you answer below"); a go-on made the pull request ready again ("Resumed ...");
  the last spec of an epic with two or more specs was accepted and the release gate is not open yet ("Both
  specs are accepted. Next the AI checks the epic as a whole and then opens the release pull request.
  Nothing for you to do yet"), on the change merged last; a No-Go was read ("Refused: <reason>. The AI will
  redo it and this pull request will be ready again"), unless the new attempt's own text already says why.
  (3) *A release says what was released.* Once the last gate's change is merged and the epic is `done`, one
  comment on that merged change names the epic (by its title when its document is at hand, else its id) and
  its specs, then what comes next (the operations its release created, or "No further steps."),
  deduplicated by a marker comment. (4) *A gate that opens again after a No-Go* says it is the second (third,
  ...) attempt and quotes what the last one was refused for, in the gate message itself (built in core, so
  `cupola status` shows it too), the change's title and its description, and says what changed since
  ("Changed since the refusal: ..."): the note given to `epic revise --note`, or, for G2 and G3, the notes
  of the phases recorded after the refusal. The reason appears there once, and once in the closed gate comment
  of the earlier attempt; the one-line "Refused" notice on the pull request does not repeat it and is closed
  when the next attempt is shown. The pull request title of G1 carries the epic's title, so it follows a
  revision of it. After a No-Go `cupola status` says what to do about it ("Rewrite the plan to answer the
  refusal: ..." for G1, "Redo what was refused: ..." for G2 and G3). (5) *Plain wording.* The reason
  line ("Add a reason after the option ...") appears only on a message that has a recommendation or a stop
  option; the hold
  question says what each option does to the pull request and that it is answered in a session (removing
  the `hold` label is go on); a question a person raised says what it waits for ("Waiting for you: ...")
  rather than a bare "The work waits for an answer"; whom a
  message is asked of is left out when it is the pull request's author or the only person who has taken part. The description of
  every gate's pull request carries, once, a short glossary (what the gate is for: "G1: do we start
  this?", "G2: is this piece good?", "G3: release everything"; "No-Go = refuse") and what to do about
  conflicts; it mentions being a draft only when it is one. It says, in the same words at all three gates
  except the gate's noun, that a review that requests changes, saying what to change, is also how to ask for
  a change before the start, acceptance or release: it is not a hard stop, the AI revises and asks again. G1 says in plain words
  how each spec is planned ("Planned as: api: quick path; ui: full design path"), built in core from the
  epic's specs, never the names of the modes. (6) *No silence.* An open change that still has no pull request after
  reconcile, or whose host call failed, is a warning that names the change; "a pull request already exists
  for that branch" from the host's create call is success (the existing one is used). (7) *Language.* All of
  this is written in the configured language (English and Japanese are provided; any other falls back to
  English). The hidden markers (`<!-- cupola:... -->`) of Cupola's comments sit at the end of the body, since
  some views of GitHub show the start of a comment as it is. None of this adds an event kind.
  (8) *The description carries the whole gate, once.* The gate's text is in the pull request description
  together with the `## How to try` section of each note the gate text points to (read from the head
  branch with git, cut at a sensible length with "…see the file", and a link to the file on the host); a
  missing file or section adds nothing. The gate's comment is only a short line ("Waiting for your answer:
  merge to accept, or request changes in a review, saying what was wrong and where to restart"). (9) *Conflicts are
  explained.* When the host says a G2 or G3 pull request conflicts, one notice per state of its branch says
  why (the base moved, e.g. another part of the epic was merged first) and that the AI takes it in the next
  time it runs; a G2 description says in advance that this may happen while other specs of the epic are
  unmerged. (10) *Merges and drafts are answered.* The first sync that sees a gate merged says what it
  answered and what happens next ("Started"; "Accepted, N of M specs"; the last G2 as above, and on the G3
  pull request once it opens); each merged spec pull request of a released epic says "Released with epic
  ..." and the release note adds that the branches `epic/<id>` and `spec/<id>/*` can be deleted on the host
  when they still exist (nothing is deleted). A notice whose reason is over is edited to "Closed" with its
  old text quoted (the pause, the "all accepted" note, a conflict, a draft). Whenever a pull request is made a
  draft for a question, a notice names it and says how to answer. (11) *A No-Go without a reason gets a
  reply*, once: a review that requests changes with no text is asked about in a session, and the pull
  request says so.
- **Cupola still judges.** It checks every choice (the message is open, the key is one of its options,
  the author may answer) and counts only trusted authors, decided at derivation so that changing the
  trust settings needs no re-ingesting. Adapters declare what they can do; where none can capture a
  choice, Cupola asks for it in a session.
- **When**: at sync points (`cupola status`, `wait`, and before each phase): ingest, derive, reconcile.
  Each sync reads only what is newer than the last event ingested. There is no server; unattended runs
  are out of scope. A host with no adapter output (a plain git server) has `cupola status` as its only
  window.

## Skills

`cupola` is a convenience: say anything to it, and it calls the skill below that fits. With no
argument it shows whose turn it is and the next step. Every skill it calls can also be called directly.

| Skill | What it does |
|---|---|
| `cupola` | Front door: routes anything to the skills below, and answers questions about how the system behaves. When it is unclear which side is the truth, it first compares the catalog with the code (an internal skill) and proposes, for each difference, a catalog, an epic, or nothing. |
| `cupola-case` | Writes a case: the need, and how to tell it is met. |
| `cupola-epic` | Writes an epic, or rewrites one (before G1, or after a rethink), and opens it for G1. |
| `cupola-catalog` | Creates a catalog for a component and starts its run. Called directly, it first compares the catalog with the code, as `cupola` does. |
| `cupola-operate` | Creates an operation from a released runbook and its parameters, and walks a person through it. |
| `cupola-talk` | Everything said about the project, a case, or a work: answers to open messages, No-Go, hold and the hold question, remarks, requests. |
| `cupola-run` | Moves an epic or a catalog to its next gate, and does what follows a merge (tidying up, following `main`, creating what comes next). |
| `cupola-resolve` | Judges whether a case is met. |
| `cupola-adr` | Records why a choice departed from the recommendation; also for a decision made outside Cupola. |
| `cupola-init` | Sets the project up, and keeps its steering (operations profile, design principles) current. |
| `cupola-e2e-setup` | Sets up a component's end-to-end environments. |

Phases are internal and run by agents, never by a person, each as a skill named `cupola-phase-<name>`: the
spec phases (full: acceptance tests, behavior model, design, implementation; light: note, build, verify), the catalog
phases, runbook writing and rehearsal, and the shared mutation, doc, review, e2e, and epic accept phases.

## Outside the flow

- **Setting a project up**: `cupola-init` and `cupola-e2e-setup`. Their results are ordinary changes a
  person reviews and merges, with no gate and no state in the log.
- **One-off production work** known never to repeat is done outside Cupola. An operation follows a
  runbook; work worth a runbook goes through an epic.
- **Hotfixes** are out of scope on purpose. Cupola has no fast path; an urgent fix is done outside it.

## Open points

- **What the behavior models do not cover.** A model's `properties` are checked on the model's own random
  runs, and the conformance test replays the model's traces on the pure core. So the core is known to hold
  a property only on the states those traces reach; nothing runs the core itself against the properties
  (property-based tests on the core would). And a model is one component's area, stepped one action at a
  time: ordering and concurrency across components (two components acting at once, a retry after a partial
  failure, messages arriving out of order) are not modeled anywhere. Until one of these is taken up, that
  behavior rests on the e2e checks and the review.
