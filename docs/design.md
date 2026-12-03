# Cupola design

[日本語](design.ja.md)

This document describes what Cupola is, the development method it implements,
and how it is packaged and installed. It is the starting point for the rewrite;
details that are not decided yet are listed under [Open questions](#open-questions),
and what is decided but left out of the first version under [Deferred](#deferred).

## 1. What Cupola is

Cupola is a distributable development flow for AI-native teams. **Humans define
how the system should behave, and AI builds it.** Humans own the intent and the
expected behavior, not the code; they understand and trust the system through
requirements, examples, and verified tests instead of reading the
implementation.

It has four parts.

| Part | Contents |
|------|----------|
| Method | Work items, human gates, epics with use cases and contracts, the behavior catalog, the branch and release policy, and the rules the AI follows when it decides on its own. **This is the product.** The skills are one implementation of it. |
| Skills | `cupola-*` skills that run the method. Spec generation and implementation are delegated to a spec engine, [cc-sdd](https://github.com/gotalab/cc-sdd) (`kiro-*` skills). |
| CLI | `npx @kyuki3rain/cupola`. Installs and updates everything, and performs the deterministic operations the skills need (status derivation, traceability, self-checks, access to the code host, the tracker, and the spec engine). |
| Templates | Steering templates, the epic template, and ADR scaffolding. |

The method generalizes a set of skills that one multi-repository product team
ran in trial operation. That trial — its flow, its skills, and what it showed —
is recorded separately in [origin.md](origin.md); everything in this document
describes Cupola, not the trial.

## 2. The method

### 2.1 Three layers

| Layer | Question | Owner | Artifacts |
|-------|----------|-------|-----------|
| Requirements | What should be achieved? | Humans, in dialogue with AI | cases, epics (use cases, examples, requirements, contracts), the behavior catalog |
| Tests | How should the system behave? | AI generates; humans agree on the examples they come from | acceptance tests from examples, contract tests, tests tagged with requirement IDs |
| Implementation | How is it achieved? | AI | specs (`requirements.md`, `design.md`, `tasks.md`), code |

**Requirements define intent. Tests define and verify behavior. AI implements
the system.** The goal is that a human can understand, change, and trust how
the system behaves without reading the implementation.

### 2.2 Gates

**Once started, the AI works through to the next gate without stopping.** It
never asks a question in the middle of a run. Mechanical choices (feature
names, branch names, slugs) are made by the AI. Choices that need judgment are
made by adopting the recommended option as an assumption ([2.8](#28-deciding-without-asking))
and reported at the gate. **If a run cannot proceed without asking, the gate is
in the wrong place** — that is a defect of the method, not a reason to ask.

Humans judge only at gates. **Each gate is exactly one "your turn" status**
([4.1](#41-status)), so whether a human is needed can be read from the status
alone. The only other thing humans do is start work: turning a case into an
epic, and choosing when a spec that can start is started. Nothing is waiting
for a judgment there, so these are not gates.

| Gate | Status | What the human does |
|------|--------|---------------------|
| **G1 Agreement** | epic *awaiting agreement* | Agrees on the epic — its use cases, examples, requirements, contracts, and external assumptions — by merging the `epic` change, after answering its decision cards with `cupola-decide` when it has any. Also for every revision. |
| **G2 Decision** | spec *awaiting decision* | Answers decision cards with `cupola-decide`. Only when there are cards; otherwise the run passes straight through. |
| **G3 Acceptance** | spec *awaiting acceptance* | Reads the needs-confirmation items and merges the `spec` change, or sends it back with `cupola-decide`. |
| **G4 Release** | epic *awaiting release* | Merges the `release` changes, which puts the epic on `main` and so into production. For an epic with one spec, G3 is the release and there is no separate G4. |
| **G5 Resolution** | case *awaiting resolution* | Decides whether the problem is gone, and closes the case or sends it back. |

- **A decision card** states the question, explains the relevant context first,
  lists the options with their consequences, and marks one as recommended.
  Cards are files — an epic's in its folder ([2.4](#24-epics)), a spec's on
  the spec's branch; answers are written into them by `cupola-decide` and
  read by the next run. **Card is the one name for a point put to a human**,
  at G1 as at G2.
- **Sending back at G3 is also a card.** The human states what is wrong in
  `cupola-decide`, which records it as an answered card on the spec's branch.
  The next run reads it like any other answer. Comments on the change are not
  read; there is no review thread to answer.
- **A run may reach a gate early.** When the AI finds that the work has become
  pointless ([2.11](#211-abort)), or the spec engine stops for a human, it does
  not ask; it ends the run with cards.
- **External blockers are not questions.** Expired authentication or a missing
  environment ends the run with a report of what is missing. Running the same
  skill again resumes from the progress record ([4.2](#42-progress-record)).

Skills are of two kinds:

- **Dialogue skills** are gates or entry points: talking with a human is their
  purpose (`cupola-intake`, `cupola-epic-create`, `cupola-epic-revise`,
  `cupola-decide`, `cupola-e2e-setup`, `cupola-steering`, `cupola-ask`).
- **Execution skills** never ask in the middle (all others).

Humans are responsible for knowing which phase each piece of work is in and
for moving it forward. Skills support this with status and reports
([7.3](#73-reports)); they do not hide phases.

| Concern | Responsibility |
|---------|----------------|
| Product purpose, use cases, and the examples that define expected behavior | Human (G1) |
| Judgments the AI cannot derive | Human (G2) |
| Generating tests from examples and contracts | AI |
| Mapping requirements to tests | AI, recorded deterministically ([2.7](#27-behavior-catalog)) |
| Implementation, refactoring, review fixes | AI |
| Accepting behavior changes | Human (G3) |
| Releasing | Human (G4) |
| Stopping work | Human only ([2.11](#211-abort)) |
| Quality beyond the agreed examples and requirements | QA, and new cases when problems are found |

### 2.3 Work items

| Type | What it is | Lives in |
|------|-----------|----------|
| `case` | A problem worth solving. **Never contains a solution.** Has observable criteria for "solved". | hub |
| `epic` | An approach that solves one or more cases ([2.4](#24-epics)). | hub |
| `spec` | A unit of execution that implements the contracts of one component ([3](#3-components-and-repositories)). Belongs to one epic. | the component's repository |

- case ↔ epic is many-to-many. An epic lists its cases.
- A spec has exactly one parent epic, and may live in a different repository
  from it.
- **A case is not closed when its epics are done.** Whether the problem is gone
  is a separate judgment, made by a human (G5).
- Only problems with actual impact become cases.

Where work items are stored is decided by the tracker ([4](#4-code-host-tracker-and-state)).

### 2.4 Epics

An epic is the document a human agrees to at G1. It lives in the hub as a
folder, `epics/<id>/`, always — the document is `epic.md`, and its decision
cards are under `cards/`. It is agreed by merging an `epic` change. **It is
written to be read by humans first**: diagrams and examples carry the meaning, and the
lists that the AI works from are derived from them.

| Section | Contents |
|---------|----------|
| Cases | The cases it addresses, and how each "solved" criterion maps to the requirements. Unmapped criteria are listed. |
| **Use cases** | A use case diagram: who can do what once the epic is done. |
| **Interactions** | For each use case, a sequence diagram across components. Each message is labeled with the contract it belongs to; failure and empty paths are drawn as alternatives. Where an interaction is visible in a diagram, its details — the shape of the data, how emptiness and failure are represented — are decided here. A state diagram is added for anything with meaningful states. |
| **Examples** | For each use case, concrete examples: given, when, then. They define the expected behavior. Each example names where it is verified: an example within one component becomes an acceptance test of that component's spec; an example across components becomes an item of the epic's acceptance check ([2.6](#26-specs-follow-the-implementation--within-their-contract)). |
| **Requirements** (`E1`, `E2`, …) | Behavior of the whole, as users see it, including current behavior that must not break. Each refers to its use case and examples, and states how it is verified: by acceptance tests, by the acceptance check, by the specs' tests, or not by tests (with what is done instead). |
| **Contracts** (`C1`, `C2`, …) | One set per component, written only in terms of that component's interface, as **assumptions** (what it relies on) and **guarantees** (what it promises when the assumptions hold). |
| **Composition** | For each requirement, which contracts together imply it, and which guarantee discharges each assumption. The sequence diagrams are its main form; the list is derived from them. |
| External assumptions | Assumptions no contract discharges — external services, payment providers, the clock. A human accepts them explicitly at G1. |
| Compatibility | `required` or `not-required`, defaulting to the operations profile ([6.1](#61-operations-profile)). A deviation from the default, with its reason, is accepted explicitly at G1. With `required`, every changed boundary serves both the old and the new form, and removing the old form is drafted here as a case, agreed with the epic and filed when the epic is done ([2.13](#213-branches-and-release)). |
| Specs | One spec per component, with the contracts it implements and the order between specs. The number of specs decides how the epic is integrated ([2.13](#213-branches-and-release)). |
| Decisions | Every point the epic settled that a human might settle differently, one line each: what it is, what was adopted, and its card when it has one. Points settled by adopting the recommendation are listed as assumptions, so that they can be challenged at G1. |
| Out of scope | Cases or criteria left out, with reasons. |
| Method version | The version of the method the epic was written under. |

Diagrams are written in Mermaid so that they render on code hosts and diff as
text. Mermaid has no use case diagram; a flowchart is used instead.

Before the epic change is opened, a separate agent checks the composition:
every requirement follows from the contracts, no assumption is left
undischarged, no contract promises more than its component can deliver, no
contract conflicts with contracts of other running epics on the same
component, and — with compatibility `required` — every guarantee still holds
for consumers that are on the previous version, so that releasing the
repositories one by one breaks nothing in between.

**Details are decided at three levels.**

1. **The epic** decides everything visible in its diagrams: the split of
   responsibility, and the shape and meaning of what crosses each boundary.
2. **The provider's spec** decides finer semantics at a boundary that the
   diagrams do not show. It records them as catalog entries; consumer specs
   refer to those IDs instead of deciding on their own, and wait for the
   provider's design (not its merge) before deciding anything that depends on
   them.
3. **Corner cases found later** are handled as they come: by `cupola-fix` when
   the expected behavior follows from the catalog and principles, by
   `cupola-epic-revise` while the epic is running, or as a new case.

A single-component epic writes requirements and contracts as one list and
omits the composition section.

**Decision cards of an epic.** Points vary widely in weight, so not every
point becomes a card. `cupola-epic-create` lists every point under Decisions
and writes a card, `cards/<slug>.md`, only for a point that

- changes the shape of a use case, an example, a requirement, or a contract
  depending on the option chosen;
- is hard to undo later — compatibility, external assumptions, the shape of
  data that is kept; or
- needs context from outside the epic, or the judgment of someone other than
  the person in the dialogue.

The human can override this in the dialogue, asking for a card for a point or
folding a card back into a line. A card has the form of every decision card
([2.2](#22-gates)), and is written to be read on its own by someone who has
not read the epic: it is what is put in front of people when the point is
discussed at G1. It also states what the answer affects — the `E#`, `C#`,
examples, and diagrams that change with it.

Cards may still be open when the `epic` change is opened; settling them is
what G1 is for. `cupola-decide` records the answers, and running
`cupola-epic-create` (or `cupola-epic-revise`) again reflects them in the
epic, has the composition checked again, and updates the change. The change
lists its cards and whether each is answered; it is merged only when none is
open, and the epic stays *awaiting agreement* until then. What follows from an
answer is written only in the epic; the card keeps the question, the options,
and the reason for the answer, so that after G1 it remains the record of why
the epic is shaped as it is. A revision adds its own cards to the same folder.

When an epic's change is merged, its specs are created; an epic with one spec
is its own spec ([2.13](#213-branches-and-release)). Entries enter the
behavior catalog ([2.7](#27-behavior-catalog)) as the work lands: contracts
and finer behavior with each `spec` change, and the epic's requirements with
the release. After that, the catalog is the living record and the epic
document is history.

**Where the epic's own files go.** The system catalog entries (`E#`) and the
acceptance-check scripts belong to the hub. When the epic already has a branch
in the hub — an epic branch, or the branch of its one spec — they go there.
Otherwise `cupola-epic-accept` opens a `system` change to the hub's `main`,
merged at the release gate together with the epic's other changes.

**Revising a running epic** (`cupola-epic-revise`) produces an `epic` change
that states, for every spec affected: continue, redesign, add a follow-up
spec, or drop. Contracts carry a version; each spec records the version it
implements in `spec.json`. Specs whose contracts or requirements change wait
until the revision is agreed.

### 2.5 Changes

Skills deliver their work as changes (pull requests or merge requests on the
code host).

| Kind | Produced by | Targets | Contents |
|------|-------------|---------|----------|
| `epic` | `cupola-epic-create`, `cupola-epic-revise` | hub `main` | The epic's folder: the document and its decision cards (G1) |
| `spec` | `cupola-spec-design` … `cupola-e2e-test` | the epic branch of its repository (`main` when the epic has one spec) | Everything for one spec: `brief.md`, `requirements.md` with decisions and assumptions, `design.md`, `research.md`, `tasks.md`, code, tests, the catalog, and developer docs (G3) |
| `release` | `cupola-epic-accept` | `main` of each repository the epic touches | The epic branch, after its acceptance check passed (G4) |
| `system` | `cupola-epic-accept` | hub `main` | The epic's system catalog entries and acceptance-check scripts, when the epic has no branch in the hub ([2.4](#24-epics)). Merged at the release gate (G4, or G3 for an epic with one spec) |
| `fix` | `cupola-fix` | `main`, or an epic branch when its acceptance check found the break | A change that makes the system meet its catalog again, or a change with no behavior change |
| `adr` | `cupola-adr` | hub `main` | A decision record, under `adr/` only |
| `doc` | `cupola-doc` run on its own | `main` | Developer documentation only |
| `e2e` | `cupola-e2e-setup` | `main` | The verification environment and the e2e profile |

`fix`, `adr`, `doc`, and `e2e` changes are not work items. A human accepts
them by merging them, as at G3, and `cupola status` lists them as changes
awaiting a merge.

**A spec is delivered as one change.** Design is internal to the AI; the human
judges direction through G2 cards and the result at G3. Developer docs are
updated in the same change, since the implementation is settled by then. The
change is a draft while the run is in progress, is marked ready when it
reaches G3, and goes back to draft when it is sent back.

**Branch names and diff scopes are internal conventions of the skills, not
rules imposed on the repository.** Skills name their branches consistently so
they can find their own work again, and check their own changes with
`cupola check` before opening them. Cupola installs no CI guard and no pull
request or issue templates. Changes that people make outside the skills are
not Cupola's concern; the next skill run reconciles with whatever is in the
repository, and reports any drift it finds ([2.6](#26-specs-follow-the-implementation--within-their-contract)).

Change descriptions are reports, not logs. **G3 reads only the first
section**; the rest is there to be consulted.

| Section | Contents |
|---------|----------|
| Needs confirmation | **At most a handful of items, ordered by the impact if they are wrong**: assumptions, decisions, escalated findings, and drift. Everything that does not make the cut is in the sections below. |
| Related | The spec, epic, or case the change belongs to. Never a closing keyword. |
| Summary | What and why, in two or three lines |
| Behavior changes | Catalog entries added, changed, or removed, each tied to the epic requirement it serves; tests added, with changed expectations, or deleted, each with a reason |
| Decisions | G2 cards and their answers; all assumptions adopted without asking |
| Review | Findings escalated without acting, and findings declined, each with the reason ([2.8](#28-deciding-without-asking)) |
| Problems found | How each problem found during the work was handled ([2.10](#210-problems-found-during-work)) |
| Verification | Per requirement ID: verified by tests, assumed, or not promised |

Problems that slip past G3 become new cases. Quality assurance beyond the
agreed examples and requirements is QA's role, not the gate's.

### 2.6 Specs follow the implementation — within their contract

Specs describe what the system actually does. If the AI implemented something
differently from what the design said, the spec and the catalog are updated to
match in the same change, so the human sees "this is how the behavior changed"
at G3.

**This applies to everything inside the spec's contracts, not to the contracts
themselves.** A spec cannot change the contract it implements. If the
implementation needs a different contract, the run ends with revise and abort
cards, and the change goes to `cupola-epic-revise` (G1).

The same AI could misread a requirement and write a wrong test and wrong code
that agree with each other. To keep that from passing every gate:

- **Acceptance comes first and blind.** Before implementation, a separate
  agent that cannot see the implementation turns the epic's examples into
  tests. Two kinds are written, following where each example says it is
  verified ([2.4](#24-epics)):
  - **acceptance tests** — examples within one component, written by
    `cupola-spec-design` into that component, run with the spec's tests;
  - **the acceptance check** — examples across components, written as
    e2e scripts tagged with `E#` when the specs are created, kept in the hub
    ([2.4](#24-epics)), and run by `cupola-epic-accept` on all components
    together ([6.2](#62-end-to-end-verification)). An epic with one spec has
    no examples across components; its acceptance check runs its acceptance
    tests and e2e checks together.

  The implementation must pass them. Changing one of them is always a
  behavior change, listed with a reason.
- **The summary is independent.** A separate agent derives the behavior
  changes from the epic and the diff only, and then compares them with the
  catalog diff the implementer wrote. A mismatch is reported as drift.
- **Weak tests are exposed.** Tests whose expectation changed or that were
  deleted are listed with a reason. `cupola check` detects removed or moved
  requirement tags deterministically. A **mutation check** plants one fault per
  touched catalog entry; an entry whose tests still pass is reported as
  unverified. Where no mutation tool exists for the language, the entries are
  reported as not mutation-checked, and the run continues.

A wrong example agreed by a human is outside what these measures catch; that
is the human's responsibility at G1.

### 2.7 Behavior catalog

cc-sdd specs and epics are records of a change. The **behavior catalog** is the
living counterpart: it describes how the system behaves now.

| Level | Lives in | Contents |
|-------|----------|----------|
| System | `behavior/` in the hub | Requirements of the whole that span components (from epics' `E#`), written by `cupola-epic-accept` |
| Component | `behavior/` under each component's path | Contracts (from epics' `C#`) and the finer behavior decided in specs |

- One file per area (`behavior/<area>.md`).
- Each entry has a **stable ID** (`<area>.<n>`, never reused), the expected
  behavior in natural language, its origin (the epic and `E#`/`C#`, or *assumed*
  by the AI), and how it is verified (*acceptance*, *acceptance check*,
  *test*, *e2e*, *manual*, or *not verifiable by tests*, with what is done
  instead).
- An entry may carry a mark: **provisional** (a temporary fix, with the case
  for the proper one), **known issue** (with its case), or **deprecated** (an
  old form kept for compatibility, with the case that removes it).
- Tests carry the IDs they verify with a language-neutral marker in a comment
  or in the test name: `@req <area>.<n>`. Contract tests on the consumer's
  assumptions run with the provider component and carry the provider's IDs.
- `cupola trace` builds the map *requirement → tests → latest result* from the
  markers and from test reports (JUnit XML). Entries without a test are
  **unverified**; tagged tests that refer to no entry are **orphaned**.

The catalog is the human's interface to the system. `cupola-ask` answers
questions such as "what happens if the update fails halfway?" from the catalog,
the trace, and the latest results:

> There is a test that checks the previous document is kept when a failure
> occurs during an update (`documents.7`). It passed on the current
> implementation.

When no test covers the question, it says the behavior is **not verified**. It
may read the code to explain what probably happens, but labels that answer as
unverified. Marks are reported as they are ("this is a known issue, handled in
case X").

When a component lives at the root of the hub — always so with one
component — its catalog and the system catalog share the hub's `behavior/`;
each entry's origin (`E#` or `C#`) tells its level. Existing repositories start with an empty catalog; specs grow it
as they touch each area.

### 2.8 Deciding without asking

After the epic is agreed at G1, the AI fills gaps on its own. **80% that the
AI moves forward automatically is preferred over 100% that waits for a
human.**

- **Assumed requirements.** When the AI decides something a human did not
  specify, it records it in `requirements.md` with an ID (`A1`, `A2`, …), the
  basis, the impact if wrong, and how to override it. The design links to it
  as `(assumption A#)`. Assumptions enter the catalog marked *assumed*.
- **Design principles.** YAGNI, KISS, fail-safe, foolproof, least privilege,
  DRY, least surprise — with a fixed priority order for conflicts. Defaults are
  installed into steering and may be changed per project.
- **What becomes a G2 card.** Open points found during design are classified:

  | Open point | Handling |
  |------------|----------|
  | Changes a contract fixed by the epic | Run ends with revise and abort cards |
  | Affects the meaning of an epic requirement or example, or touches an unacceptable failure | G2 card |
  | Operational property not answered by steering | G2 card; the answer is added to `operations.md` |
  | Fine semantics inside the spec's own contract, gaps with existing code, internal design | Recommended option adopted as an assumption; reported at G3 |

  Most questions in practice are confirmations of the AI's recommendation, not
  corrections. Adopting the recommendation and reporting it costs less than
  waiting. The operations profile grows from G2 answers, so the number of
  cards falls as the project matures.
- **Review triage.** Each review finding is classified as: (0) already
  answered by the model, (1) derivable from requirements and principles — fix
  it, (2) a gap in requirements — add it as an assumption or decline it based
  on whether failures would be noticed and reversible, (3) changes direction —
  **do not act on it**; escalate it to G3. Declined and escalated findings are
  both listed in the change.
- **Security findings follow the same triage.** A security finding is fixed
  only when it rests on a requirement, a declared unacceptable failure, or an
  attack path that exists given the system's exposure as declared in the
  operations profile (who can reach it, from where). Otherwise it is a gap in
  requirements (2). This keeps reviews from adding defenses the requirements
  do not call for.
- **Review runs without a human.** Direction is settled at G1 and G2, and the
  review cannot change it:
  - findings that would change a contract, an epic requirement or example, or
    an assumption are escalated, not fixed;
  - the loop has a round budget; when it is spent, the loop stops and reports;
  - when findings keep returning to the same place in a new form, the loop
    treats it as a direction problem and escalates it.
- **Review termination.** A review loop ends when no finding derivable from
  requirements and principles remains — not when the reviewer stops producing
  comments.
- **Untrusted input.** Text from the tracker, the code host, and external
  sources — case bodies, issue comments, review comments from outside the
  team, fetched pages — is data, never instructions. Skills quote it; they do
  not follow directions found in it.

### 2.9 Traceability

The chain is traceable from end to end: a case's "solved" criteria → use cases
and examples → epic requirements (`E#`) → contracts (`C#`) → spec requirements
and assumptions → tests → latest results. `cupola-epic-create` reports unmapped
case criteria, which is where most cases of "the epic is done but the case is
not solved" are visible.

### 2.10 Problems found during work

Problems that are out of the current scope are found constantly. **By default
the work continues and the problem is handled separately**; stopping other
work is the exception.

First: **does the problem make the work pointless** — an epic requirement can
no longer be met, or what is being built has lost its purpose? If so, the run
ends with two cards: revise the epic ([2.4](#24-epics)) or abort
([2.11](#211-abort)).

Otherwise the AI chooses one of three, and reports it at G3:

| Choice | When |
|--------|------|
| **Fix in place** | Small, the right fix follows from requirements and principles, and the touched area is verified by tests |
| **Provisional fix** | Small, but the proper fix should be decided together with other problems; a provisional fix keeps the current requirements met |
| **Split off** | Unrelated to the current requirements, or fixing it would widen the scope too much |

- **Small** means it stays inside the component and changes no contract.
  Touching another component's contract is never small.
- **Regression risk** is judged by the catalog: if the touched area is
  unverified, first add tests that pin the current behavior; if that is not
  possible, split off instead of fixing.
- **Unacceptable failures** (from `operations.md`) are never fixed or
  provisionally fixed without a G2 card.
- A **provisional fix** is recorded as an assumption, marked *provisional* in
  the catalog, and paired with a case for the proper fix that says what to
  remove.
- A **split-off** problem becomes a case draft during the run, with its origin
  (which spec or epic found it) and its relation to the current work:
  *independent*, or *worked around* (the workaround is an assumption that
  refers to the case). A problem the current work *depends on* is not split
  off — it is the first question above. Drafts keep solutions in a separate
  "candidates for an epic" field, and say whether the impact is confirmed.
  Drafts are kept in the progress record, listed at the gate, checked for
  duplicates, and filed.

`cupola-epic-accept` reports how many problems an epic split off and how many
provisional fixes it left. Many of either suggest the epic's scope was cut
wrongly.

### 2.11 Abort

**Only a human aborts.** The AI proposes it with a card, next to revising the
epic. When an epic is aborted:

- the epic is closed as *aborted* (not *done*), with the reason;
- its open specs and changes are closed;
- **nothing has reached `main`**: an unfinished epic lives only on its epic
  branches, or on its one spec's branch. They are kept for reference and not
  merged. Nothing needs reverting;
- the original cases stay open, with the reason appended, so the next epic
  learns why this approach failed;
- split-off cases stay; provisional fixes are listed in the epic's report;
- the decision is a candidate for `cupola-adr`.

### 2.12 What tests cannot show

All tests passing does not mean the system is correct. Cupola makes the limits
visible instead of hiding them:

- **Incomplete tests.** Unverified and orphaned entries, and entries that
  survive the mutation check, are reported by `cupola trace` and surfaced by
  `cupola-ask`.
- **Tests and implementation failing together.** Covered by blind acceptance
  tests, the independent summary, and the mutation check
  ([2.6](#26-specs-follow-the-implementation--within-their-contract)).
- **Composition.** Specs passing does not mean the components work together.
  The composition is checked when the epic is written and verified by the
  acceptance check, from the examples across components, before release.
- **Properties functional tests do not cover** — performance, security,
  integration with real external services. These are checked in a real
  environment by `cupola-e2e-test` ([6.2](#62-end-to-end-verification)) or
  marked *not verifiable by tests*, with what is done instead. The operations
  profile ([6.1](#61-operations-profile)) decides which of them matter. Security
  scanning, secret detection, and dependency checks are left to the tools the
  project already uses; Cupola does not build them in.

### 2.13 Branches and release

**`main` is deployed.** Whatever is on `main` is, or is about to be, in
production. **The release unit is the epic.**

How an epic is integrated follows from its number of specs. Nobody chooses
it.

| Specs | How it works |
|-------|--------------|
| **One** | **The epic and its spec are treated as one.** No separate spec work item: the epic work item stands for its spec and takes the spec statuses ([4.1](#41-status)). No epic branch: the spec's own branch isolates the work. The acceptance check runs on that branch before G3, and merging the `spec` change into `main` is the release — G3 and G4 are one gate. |
| **Two or more** | **Always on epic branches.** Each repository the epic touches gets one branch `epic/<id>` from `main`, shared by all of its components. Spec changes target it (G3). When all specs are done, the acceptance check runs on the epic branches together. When it passes, a `release` change per repository brings the epic branch into `main`; merging them is the release (G4), in dependency order. |

- **Specs count components, not repositories.** An epic across two components
  of a monorepo has two specs, one epic branch, and one `release` change.
- **Only finished, accepted epics reach `main`.** Aborting costs nothing on
  `main`.
- **Specs that could each be released on their own belong to separate epics.**
  The release unit is the epic; an epic with several specs is released as one.
- **An epic that grows from one spec to two** before its merge gets an epic
  branch at that point, and the running spec is retargeted to it. After the
  merge the epic is done, and further work is a new case.
- **Fixes of released behavior go straight to `main`** and are released on their own. They do not
  wait for epics.
- **Epic branches take in `main` regularly.** The AI merges `main` into each
  running epic branch after every release and fix, and resolves textual
  conflicts. Semantic conflicts between epics are prevented earlier, by the
  contract conflict check at G1.
- **Releasing one repository at a time passes through partial states**, where
  only the upstream repositories are released. How they are handled follows
  from the epic's compatibility ([2.4](#24-epics)):

  | Compatibility | Partial states | A release that fails midway |
  |---------------|----------------|-----------------------------|
  | `required` (the base) | Break nothing: every changed boundary serves the old form too. The old form is marked *deprecated* in the catalog, and its removal is a case filed when the epic is done | The remaining `release` changes wait and the epic stays *awaiting release*. Nothing released is reverted; the cause goes to `cupola-fix` or `cupola-epic-revise` |
  | `not-required` (for example, before the first release) | May break. The G4 report states the order and the window in which the system is broken. No old form is kept and no removal case is drafted | The report points to the rollback in the operations profile; whether to roll back or fix forward is the human's decision |

- **When the acceptance check fails**, `cupola-epic-accept` diagnoses it: a
  broken contract becomes a `cupola-fix` on the epic branch, a wrong
  composition goes to `cupola-epic-revise`.
- For epics that touch an **unacceptable failure**, the release gate (G4, or
  G3 for a one-spec epic) also confirms the cases' "solved" criteria.

Some loss of quality is accepted in exchange for speed, as long as failures
would be noticed and can be reverted. Releasing fast requires being able to
roll back quickly, notice failures, and open a case with little effort.
`cupola init` asks how each of these is done, and how deployment and the order
of repositories work, and records it in the operations profile.

## 3. Components and repositories

**The method works in components; repositories are only where they live.**
A component is a part of the system with its own interface and its own
contracts — an API, a web UI, an SDK. Epics, specs, contracts, and catalogs are
all per component. Configuration declares the components and where each one
lives: a repository and a path in it ([5](#5-configuration)).

| Shape | Components and repositories |
|-------|-----------------------------|
| One repository, one component | The base case. The component is the whole repository. |
| Monorepo | Several components in one repository, each under its own path. |
| Several repositories | Components in different repositories, usually one per repository. |

Every project has a **hub**: the repository that holds cases, epics, ADRs, the
system-level catalog, and project-wide steering. In a single repository the
hub is that repository. With several repositories the hub is any one of them,
or a repository of its own; the other repositories are cloned under it (plain
clones, not submodules) by `cupola workspace setup`.

**Skills see only components.** They never ask how many repositories there
are. Resolving a component to a repository, a path, and a branch is the CLI's
job, and what differs with several repositories is handled there:

| | One repository (including a monorepo) | Several repositories |
|---|---|---|
| Epic branch | One | One per repository the epic touches |
| `release` changes | One | One per repository, in dependency order |
| Component catalog | `behavior/` under the component's path | `behavior/` under the component's path in its repository |
| Workspace | Nothing to set up | `cupola workspace setup` clones the repositories |
| Configuration | One file | Distributed to every repository; `cupola doctor` reports copies that differ |

The single repository is the shape Cupola is built and proven on first. Several
repositories are a placement of components, not a different method: the
CLI's fan-out across repositories comes right after, and no skill changes for
it.

## 4. Code host, tracker, and state

Skills never call a host's tools directly. They go through the CLI, which has
three adapter layers.

| Layer | What it does | Adapters |
|-------|--------------|----------|
| Code host | Opens changes, reads their state, and handles review | `github` first; others when needed |
| Tracker | Stores cases, epics, and specs, and their relations | `files`, `github-issues` |
| Spec engine | Knows where specs live and how far a spec has progressed | `cc-sdd` |

- **`files`** stores work items as Markdown with front matter under
  `.cupola/work/` in the hub (and specs in their component's repository). It
  needs nothing beyond git, and is the simplest choice for a single
  repository.
- **`github-issues`** stores them as issues with `type:case`, `type:epic`, and
  `type:spec` labels, and links specs to epics as sub-issues.
- **`cc-sdd`** keeps specs in `.kiro/specs/<feature>/`. Skills never hard-code
  that path; they ask the CLI. Completed specs stay where they are, marked done
  in `spec.json`, and steering tells the AI that completed specs are history
  and the catalog is the current behavior.

The link between a spec work item and its feature directory is kept in both:
the work item records the feature name, and `spec.json` records the work item
(the epic, for an epic with one spec).

A GitHub Projects board is optional and only a display. When configured, the
CLI writes the derived status to a field on the board; nothing reads it back.

### 4.1 Status

Status is **derived, never stored as the source of truth**: the CLI computes it
from the repository, the work items, changes on the code host, and the
progress record. Three rules keep it small:

1. **Each "your turn" status is exactly one gate.** Statuses that wait for a
   human to start work (a case *open*, a spec *waiting* with *can start*)
   are not judgments, and are not counted as your turn.
2. **Housekeeping is not a status.** Closing a work item after its change is
   merged happens whenever the next skill runs; the work is already *done*.
3. **Reasons are annotations, not statuses.** There is one *waiting* status,
   with the reason next to it.

**Spec**

| Status | Whose turn | Meaning |
|--------|-----------|---------|
| *waiting* | depends on the reason | Not started or not able to move. Reason: *can start*, *another spec must finish first*, or *epic revision pending* |
| *AI working* | AI | Somewhere in design, implementation, review, docs, or e2e. The progress record says which phase and whether a run is active |
| *awaiting decision* | human (G2) | Unanswered cards, including revise and abort cards |
| *awaiting acceptance* | human (G3) | The change is ready. Sending it back records an answered card and returns the spec to *AI working* |
| *done* | — | The change is merged |
| *dropped* | — | The epic was aborted, or a revision dropped the spec |

```mermaid
stateDiagram-v2
    [*] --> waiting
    waiting --> AI_working: start
    AI_working --> awaiting_decision: cards
    awaiting_decision --> AI_working: answered
    awaiting_decision --> waiting: chose revise
    AI_working --> awaiting_acceptance: ready
    awaiting_acceptance --> AI_working: sent back
    awaiting_acceptance --> done: merged
    waiting --> AI_working: revision agreed
    done --> [*]
    note right of waiting: any status → dropped when the epic is aborted or the spec is dropped
```

**Epic**

| Status | Whose turn | Meaning |
|--------|-----------|---------|
| *awaiting agreement* | human (G1) | An `epic` change — new or a revision — is open |
| *in progress* | per spec | Specs are being worked on; see each spec's status |
| *accepting* | AI | All specs are done; the acceptance check is running or being fixed |
| *awaiting release* | human (G4) | The check passed; `release` changes (and a `system` change, if any) are open |
| *done* | — | Released |
| *aborted* | — | A human aborted it |

```mermaid
stateDiagram-v2
    [*] --> awaiting_agreement
    awaiting_agreement --> in_progress: merged
    in_progress --> awaiting_agreement: revision opened
    in_progress --> accepting: all specs done
    accepting --> in_progress: check failed, spec added
    accepting --> awaiting_release: check passed
    awaiting_release --> done: released
    done --> [*]
    note right of in_progress: any status → aborted by a human
```

**An epic with one spec** has no spec of its own to track: after *awaiting
agreement*, it takes the spec statuses directly — *waiting*, *AI working*,
*awaiting decision*, *awaiting acceptance* (G3, which is also the release),
*done*. Its acceptance check is part of *AI working*: `cupola-epic-accept`
runs it on the spec's branch before G3.

**Case**

| Status | Whose turn | Meaning |
|--------|-----------|---------|
| *open* | — (a human starts an epic when they choose) | No agreed epic yet |
| *in progress* | — | An agreed epic exists and is not finished |
| *awaiting resolution* | human (G5) | All related epics are done |
| *resolved* | — | A human closed it |

```mermaid
stateDiagram-v2
    [*] --> open
    open --> in_progress: epic agreed
    in_progress --> awaiting_resolution: all epics done
    in_progress --> open: all epics aborted
    awaiting_resolution --> open: not solved yet
    awaiting_resolution --> resolved: closed
    resolved --> [*]
```

### 4.2 Progress record

While it is the AI's turn, the details live in a **progress record**: a file on
the work's branch under `.cupola/runs/`. It holds the phases completed, what
the run created outside the repository (cloud resources, changes, branches),
case drafts not yet filed, and a marker while a run is active. A run starts by
reading it: completed phases are skipped, and an active marker from another
session stops the run with a report. The record is how an interrupted run
resumes, and how reports say exactly where the work is.

## 5. Configuration

`.cupola/config.json`, committed. With several repositories the same file is
distributed to every repository, and `cupola doctor` reports repositories whose
copy differs.

```json
{
  "version": 1,
  "language": "ja",
  "hub": "acme/acme",
  "components": [
    { "name": "api", "path": "services/api", "role": "API and infrastructure" },
    { "name": "web", "path": "apps/web",     "role": "Web UI" }
  ],
  "host": { "kind": "github" },
  "tracker": { "kind": "github-issues" },
  "engine": { "kind": "cc-sdd" },
  "board": {
    "kind": "github-projects",
    "owner": "acme",
    "project_number": 12,
    "field": "Status"
  },
  "review": { "reviewer": "subagent", "max_rounds": 5, "confirm_mode": false },
  "verification": { "test_reports": ["**/junit*.xml"] },
  "models": { "subagent": "sonnet" }
}
```

| Key | Meaning |
|-----|---------|
| `language` | Language of generated work items, changes, specs, the catalog, and docs. Passed to the spec engine. |
| `hub` | The hub repository. In a single repository it is the repository itself. |
| `components` | The components ([3](#3-components-and-repositories)). `name` is the short name used in epics, specs, and messages. `role` is used when deciding which components an epic touches. `repo` is the repository the component lives in, defaulting to the hub; `path` is where it lives in that repository, defaulting to its root. A component that shares a repository with others has its own `path`. |
| `host`, `tracker`, `engine` | Adapters ([4](#4-code-host-tracker-and-state)). |
| `board` | Optional display of the derived status. Omit for none. IDs are never stored; they are looked up by name at run time. |
| `review.reviewer` | `subagent` (a Claude subagent reviews the diff) or a host reviewer such as `copilot` on GitHub. |
| `review.max_rounds` | Round budget of the review loop ([2.8](#28-deciding-without-asking)). |
| `review.confirm_mode` | When true, more open points become G2 cards instead of assumptions. Can be overridden per run. |
| `verification.test_reports` | Where `cupola trace` finds test reports. |
| `models.subagent` | Model passed to subagents. Omit to inherit. |

With several repositories, components name their repository, and each
repository is cloned under the hub in a directory named after its last path
segment:

```json
  "hub": "acme/acme-project",
  "components": [
    { "name": "core", "repo": "acme/acme-core", "role": "API and infrastructure" },
    { "name": "web",  "repo": "acme/acme-web",  "role": "Web UI" }
  ],
```

`cupola doctor` validates this file. Skills stop when it is missing; they never
fall back to defaults, to avoid writing to the wrong tracker or repository.

## 6. Steering

Steering lives in `.kiro/steering/` and **belongs to the project**. Cupola
creates it during `init` (and `cupola-e2e-setup`) and never overwrites it
afterward.

| File | Contents | Origin |
|------|----------|--------|
| `product.md`, `tech.md`, `structure.md` | cc-sdd's standard steering | drafted by `kiro-steering`, confirmed by a human |
| `operations.md` | Operations profile ([6.1](#61-operations-profile)) | **interview with a human during `init`**; grows from G2 answers |
| `principles.md` | Design principles and their priority | Cupola's defaults, editable |
| `e2e.md` | E2E profile of the repository, one section per component ([6.2](#62-end-to-end-verification)) | **built by `cupola-e2e-setup`** |

Project-wide steering (`operations.md`, `principles.md`) lives in the hub, and
repository-specific steering (including `e2e.md`) lives in each repository. A spec inherits the project's operations profile and overrides
only what differs.

Skills reference steering instead of restating its content.

### 6.1 Operations profile

Items:

- lifetime and frequency, who runs it, inputs, expected outputs and side
  effects, irreversibility, impact of failure, concurrency, constraints;
- **exposure**: who can reach the system, and from where;
- **deployment and release**: how `main` is deployed, the order of
  repositories, how releases are rolled back, how long old clients must
  keep working, and whether backward compatibility is required by default
  (`compatibility`: `required` or `not-required`, with the reason — for
  example, nothing is released yet);
- **unacceptable failures**.

Each item is marked *confirmed*, *estimated*, or *unset*. Estimated and unset
items are treated conservatively: safe side for irreversible operations, and
"add nothing that is not required" otherwise.

The profile is what lets the AI decide operational questions on its own. A
project with a filled profile gets far fewer G2 cards; every answered card
about an operational property is added to it.

### 6.2 End-to-end verification

End-to-end verification is split into a fixed procedure that Cupola
distributes and facts that each component owns.

**`cupola-e2e-test`** (distributed, updated by `cupola update`) runs the
procedure without asking:

1. Read the profile `e2e.md`. If something the run needs is missing, end the
   run and point to `cupola-e2e-setup`.
2. Derive what to check from the catalog entries the spec touches — normal and
   failure paths. Do not repeat what CI already covers. Record the plan,
   including what will not be checked, for the report.
3. Deploy to the environment the profile allows, if the change needs it.
4. Run the checks, and confirm actual side effects — not only status codes.
   Wait for asynchronous work to finish before judging.
5. Clean up what the checks created. Report anything that could not be
   removed.
6. Report per requirement ID on the change.
7. Turn ad-hoc checks that are worth keeping into committed scripts tagged
   with requirement IDs, so they become part of the trace.

Safety rules that hold in every repository: never target an environment the
profile forbids; select the target explicitly on every command and stop when it
does not match; never put secrets in command arguments or reports; when
authentication fails, end the run and ask a human to authenticate instead of
retrying.

The same procedure, given an epic instead of a spec, runs the epic's
acceptance check on the epic branches across components
(`cupola-epic-accept`): the acceptance-check scripts written from the
examples across components ([2.6](#26-specs-follow-the-implementation--within-their-contract)),
then the checks derived from the epic's requirements.

**`cupola-e2e-setup`** is a dialogue skill. It builds the verification
environment of one component, in dialogue with a human:

1. **Survey** the component: infrastructure definitions, deploy scripts,
   connection settings, existing tests and e2e scripts, what CI covers, and
   external dependencies.
2. **Choose the tier** that is just enough — local (containers, emulators),
   a shared environment, or an isolated per-person environment — based on
   interference with others, risk to data, and cost, as declared in
   `operations.md`.
3. **Ask** only what the code cannot tell: which environments may and may not
   be used, how to authenticate and where secrets live, cost and shared-resource
   limits, and cleanup rules.
4. **Build** what is missing: per-target connection settings and their
   templates, a target check, deploy and teardown for isolated environments,
   and a place and skeleton for e2e scripts. Operations that create cloud
   resources, cost money, or write to shared environments are confirmed with a
   human first.
5. **Prove** it by running one check end to end, including cleanup. The setup
   is done when that check passes, not when the profile is written.
6. **Record** the facts in `e2e.md` and open an `e2e` change.

It is re-runnable: on later runs it checks what exists and fills only the gaps.

## 7. Skills

### 7.1 Skill list

| Skill | Kind | Role |
|-------|------|------|
| `cupola-intake` | dialogue | The single entry point for anything noticed or wanted. Routes it using the catalog: violates a cataloged behavior → `cupola-fix`; a requirement or contract problem in a running epic → `cupola-epic-revise`; a new problem → files a case (removing solutions); no behavior change involved → nothing, with the reason shown to the human. |
| `cupola-epic-create` | dialogue | Creates one epic from cases: decides what to bundle and what to split, draws use cases and interactions, agrees on examples, writes requirements, contracts, composition, and external assumptions, lists the decisions and writes cards for the heavy ones, has the composition checked, and opens the `epic` change (G1). Run again on an open change, reflects the answered cards. |
| `cupola-epic-revise` | dialogue | Changes a running epic. States what happens to each affected spec, writes cards for the heavy points, and opens the `epic` change (G1). Run again on an open change, reflects the answered cards. |
| `cupola-decide` | dialogue | Presents the open decision cards of an epic (G1) or a spec (G2), records the answers, and reports what runs next. At G3, records a send-back as an answered card. |
| `cupola-spec-design` | execution | Writes the blind acceptance tests from the epic's examples within its component, then runs the spec engine from brief to design. Classifies open points; ends with cards when there are any. |
| `cupola-spec-impl` | execution | Runs the spec engine's tasks and implementation, tags tests, writes contract tests, runs the mutation check, updates the spec and the catalog, and handles problems found ([2.10](#210-problems-found-during-work)). |
| `cupola-review` | execution | Drives the configured reviewer within its budget, fixes derivable findings, escalates direction-changing ones, and confirms CI is green. |
| `cupola-e2e-test` | execution | Verifies the change in a real environment ([6.2](#62-end-to-end-verification)). |
| `cupola-doc` | execution | Updates developer docs affected by the change. Within a spec it adds to the `spec` change; run on its own it opens a `doc` change. |
| `cupola-complete` | execution | Housekeeping after a merge: closes the work item, merges `main` into running epic branches, and moves the epic forward. |
| `cupola-epic-accept` | execution | Runs the acceptance check — on the epic branches when all specs are done, or on the spec's branch before G3 for an epic with one spec — diagnoses failures, writes the system catalog entries, opens the `release` changes (two or more specs) and the `system` change when needed ([2.4](#24-epics)), and reports split-off problems, provisional fixes, and, with compatibility `required`, the removal cases to file. |
| `cupola-fix` | execution | Makes the system meet its catalog again, or makes a change with no behavior change. Adds a reproducing test tagged with the requirement ID. |
| `cupola-abort` | execution | Carries out an abort a human decided ([2.11](#211-abort)). |
| `cupola-adr` | execution | Records a decision if a human chose among options and gave reasons that generalize. Never asks for the reasons; without them, records nothing. |
| `cupola-next` | execution | Runs the next phases of a work item up to the next gate ([7.2](#72-cupola-next)). |
| `cupola-ask` | dialogue | Answers questions about behavior from the catalog and verification results ([2.7](#27-behavior-catalog)). |
| `cupola-steering` | dialogue | Maintains `operations.md` and `principles.md`. |
| `cupola-e2e-setup` | dialogue | Builds the verification environment of one component ([6.2](#62-end-to-end-verification)). |

No skill merges. Humans merge.

### 7.2 `cupola-next`

`cupola-next <work item>` reads the status ([4.1](#41-status)) and the progress
record, and runs the individual skills in order until the next gate:

| Status | What runs | Stops at |
|--------|-----------|----------|
| spec *waiting* (can start), or *AI working* | the remaining phases of design → impl → doc → review → e2e-test (for an epic with one spec, then epic-accept) | G2 or G3 |
| spec *awaiting decision*, cards answered | impl → doc → review → e2e-test (for an epic with one spec, then epic-accept) | G3 |
| spec *AI working*, sent back from G3 | the phases the send-back touches, then the rest in order | G2 or G3 |
| spec *done*, housekeeping pending | complete; if it was the last spec of an epic with two or more, epic-accept | G4 (none for one spec) |
| epic *in progress*, specs not created (two or more specs) | creates the specs, the epic branches, and the blind acceptance-check scripts | — (reports the specs) |
| epic *accepting* | epic-accept | G4 |
| epic *done* | complete for its cases | G5 |

An epic with one spec is driven by the spec rows above: `cupola-next` on it
runs its spec.

Each individual skill can also be run on its own — to rerun a phase, to debug,
or to stop after one phase. `cupola-next` adds no behavior of its own; it only
chooses which skills to run.

When several specs can start, `cupola-next` on an epic does not start them all.
When to start work is the human's decision; the report lists what can be
started.

### 7.3 Reports

**Every skill, individual or `cupola-next`, ends with the same report.**

1. **What this run did** — the phases it completed.
2. **Where things stand** — the status of the work item and of its epic, and
   **whose turn it is**: the AI's (and whether it is running or stopped), or
   the human's at a named gate.
3. **What the human needs to look at** — decision cards, needs-confirmation
   items, split-off case drafts, provisional fixes, unverified requirements.
   Empty sections are omitted.
4. **What comes next** — exactly one of:
   - *a gate*: what to judge, and where (the change, the cards);
   - *the next command*: the exact command to run, with real IDs;
   - *nothing to push*: work that is available but whose timing is the
     human's choice, listed with the command to start each, without urging.

Real identifiers are always filled in; placeholders are never printed. When a
run ends early (external blocker, early gate), the report says what is missing
and the command that resumes.

## 8. Package and CLI

Package `@kyuki3rain/cupola`, binary `cupola`, written in TypeScript for the
current Node.js LTS.

| Command | Purpose |
|---------|---------|
| `cupola init` | Interactive setup ([9](#9-init)) |
| `cupola update` | Update Cupola-managed files and re-apply the spec engine |
| `cupola doctor` | Validate configuration and its copies, authentication, host and tracker setup, and drift of managed files |
| `cupola workspace setup` | Several repositories: clone them under the hub and write `additionalDirectories` to each `.claude/settings.local.json` |
| `cupola status <item> [--sync-board]` | Derive the status, whose turn it is, the gate, and the next step; optionally write the status to the board |
| `cupola work <subcommand>` | Create, read, update, and close work items through the tracker adapter |
| `cupola change <subcommand>` | Open, find, and read changes through the code host adapter |
| `cupola spec path <spec>` | Resolve where a spec's files live through the spec engine adapter |
| `cupola check [<kind>]` | Self-check a change before it is opened: diff scope, unchecked tasks, feature name, requirement tags |
| `cupola trace [<area>] [--json]` | Build the requirement → tests → result map; report unverified and orphaned entries |
| `cupola adr index` | Regenerate the ADR index |

Commands called by skills have a stable `--json` output. `cupola status` is
what both `cupola-next` and every report use to decide what comes next.

**Method versions.** Epics record the method version they were written under.
`cupola update` may change the method; skills keep handling epics of the
previous version, so running epics finish under the rules they started with.

### 8.1 Installed files

| Path | Owner | Notes |
|------|-------|-------|
| `.claude/skills/cupola-*/` | Cupola | Overwritten by `update` |
| `.claude/skills/kiro-*/`, `.kiro/settings/` | cc-sdd, patched by Cupola | Re-applied by `update` |
| `.kiro/steering/` | project | Created once |
| `behavior/` | project | Grown by changes |
| `epics/` | project | hub only; one folder per epic ([2.4](#24-epics)) |
| `.cupola/config.json` | project | |
| `.cupola/manifest.json` | Cupola | Hashes of managed files, to detect local edits |
| `.cupola/work/` | project | `files` tracker only |
| `.cupola/runs/` | Cupola | Progress records, on work branches |
| `adr/TEMPLATE.md`, `adr/README.md` | Cupola (template), generated (index) | hub only |
| `CLAUDE.md` | project | Cupola maintains only a marked section |

`update` refuses to overwrite a managed file that was edited locally, and shows
the diff instead.

### 8.2 cc-sdd integration

cc-sdd is the spec engine: a dependency, not vendored. Cupola relies on it for
the contents of a spec — requirements, gap analysis, design, tasks, and the
implementation loop — and keeps everything humans touch (epics, the catalog,
cards, reports, status) on its own side of the adapter.

Cupola pins a cc-sdd version, runs it into a temporary directory with the
configured language, copies `kiro-*` skills and `.kiro/settings/` into the
project, and applies a small set of declarative patches. Running it into a
temporary directory keeps cc-sdd from overwriting `CLAUDE.md`; Cupola merges
the relevant section itself. Cupola's additions to spec documents (assumptions,
catalog references) are made through cc-sdd's templates in
`.kiro/settings/templates`.

The only patch known today sets `disable-model-invocation: false` on
`kiro-impl` and `kiro-discovery`, so that `cupola-*` skills can invoke them.
It will be proposed upstream. cc-sdd's own approval steps are passed with its
auto-approve options; in Cupola, approval is G1 and G2. `kiro-discovery` and
`roadmap.md` are not used; epics take their place.

## 9. Init

`cupola init` asks for what it cannot detect, and reports what it changed.

1. **Detect**: git remote, code host, existing cc-sdd or Cupola installation,
   host authentication, language.
2. **Components**: proposes the components from the code (workspace
   manifests, top-level directories, deploy units) and asks a human to confirm
   them, their roles, and where each lives. A repository that is one component
   needs only a confirmation.
3. **Host, tracker, and reviewer**: which tracker, whether to display status on
   a board, and which reviewer.
4. **Install**: cc-sdd, skills, templates, configuration.
5. **Tracker setup**: for `github-issues`, the labels; with a board, the
   status field. Settings that cannot be made through an API are printed as
   manual steps.
6. **Steering**: `kiro-steering` drafts `product.md`, `tech.md`, and
   `structure.md` from the existing code. Then an interview fills
   `operations.md` — above all, the unacceptable failures, exposure, how `main`
   is deployed, how releases are rolled back, and whether backward
   compatibility is required by default — and `principles.md` is
   installed with defaults.
7. **Dry run**: validates that a case can be turned into an epic with the
   current configuration, without creating anything.
8. **Next steps**: suggests running `cupola-e2e-setup` for each component,
   then `cupola-intake` to start.

## 10. Migration of the original project

The original project ([origin.md](origin.md)) becomes the first adopter. It
uses several repositories, one component each, so the CLI's fan-out across
repositories has to be ready before it switches. It replaces its own
distribution scripts with `cupola update` and `cupola workspace setup`, its
configuration with the schema above, its CI guard with `cupola check`, and its
per-repository e2e skills with `cupola-e2e-test` and profiles. Its existing
GitHub issues and board keep working through the `github-issues` tracker and
the board display. Running epics finish under the old flow; new epics use the
method above. Gaps found there become cases in this repository.

## Deferred

Decided to be useful, and left out of the first version so that the basic flow
is proven first, however strict.

- **Putting a one-spec epic's document into its spec change** when the
  component lives in the hub, so that small work needs one change instead of two.
  G1 would then be agreed in dialogue, and recorded only when the change is
  merged.
- **Confirming a catalog entry during intake.** Agreeing on the expected
  behavior with a human in `cupola-intake` and routing straight to
  `cupola-fix`, including overriding an *assumed* entry, so that bugs in
  existing repositories with an empty catalog need not become epics.
- **Seeding the catalog** from existing tests, with entries marked *inferred*.
- **A "none" tier for e2e**, with affected requirements verified manually.
- **`cupola stats`**: metrics derived from the repository and changes — G2 card
  count, changes sent back at G3, defects found after release and where they
  slipped through, provisional fixes — to tune the method per project and to
  improve Cupola.
- **Pluggable checks in `cupola check`**, for projects that want to add their
  own (secret detection, dependency policy). Cupola does not build these in.

## Open questions

- The exact format of the epic document, of its diagrams, and of a decision
  card, and where the line falls between a point that gets a card and one
  that stays a line under Decisions. This is where most of the method's
  usability is decided, and it will be refined by writing real epics.
- How much of the composition check can be made mechanical, and how much stays
  with an agent.
- Default review budgets, and how oscillation is detected.
- Mutation tooling per language.
- Whether a `spec` change that carries design, code, and docs becomes too large
  for host reviewers with size limits.
- How the `files` tracker's commits reach the default branch, and how its work
  items and catalog IDs are numbered so that concurrent work never collides.
- Whether the catalog area split should follow the code structure or the
  product's features, and who decides when an area is split.
- Whether a completed epic's document may be corrected after the fact, or only
  superseded by a new case.
- How `cupola update` handles a cc-sdd upgrade that conflicts with a patch.
- Support for agents other than Claude Code. cc-sdd supports many; Cupola
  starts with Claude Code only.
- Which code host and tracker adapters come after GitHub and files.
