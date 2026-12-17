# Changelog

Cupola follows [Semantic Versioning](https://semver.org/). Before 1.0, a minor version may change
behavior; a patch version only fixes. Documents Cupola writes record their format as `method`; a migration moves
them forward when a second method exists.

## 0.3.0-beta.4

### Added

- `cupola-init lessons`. It reads what the runs left (review rounds, redo reasons, tests added after a mutation survived, changed acceptance tests, ADRs, reverts), groups what went wrong into classes that happened at least twice, and proposes for each the highest fix that works: a check in the project that fails on the past instance (created as an epic, which stops at G1), a design principle only where judgment is needed, or nothing. A class the method itself made easy is reported, generalized, to bring back to Cupola.

### Changed

- A gate's change says first what the person decides, then the part of each spec's note written for them, in the configured language: what changes for its users, what to see with their own eyes, what was decided (including the AI's choices they may overrule), what to watch out for, and what the AI checked. The steps of "How to try" are folded under it, since the AI has run each one. Notes start with this part, ended by `<!-- precise layer -->`; `run record` refuses a note without it, and the review, mutation and end-to-end phases keep it true. The English "After you merge" sentence no longer shows on a Japanese pull request, and a spec's goal is no longer said twice.
- A case is in the **backlog** until a trusted person marks it **ready**: the `ready` label on its GitHub issue (read at every sync, with who put it there), or `cupola case ready|unready <case> --by <person>`. The AI may file cases in the backlog but drafts an epic only for a ready one: `--serves` and `case link` refuse a backlog case unless a person's `--by` is given, which marks it ready. `cupola case new --ready --by <person>` files one ready. A case whose works were only stopped or unlinked is ready again, and so is one judged not met. `cupola status` gives a backlog case no step of the AI's. Events `case.readied` and `case.unreadied`.
- A catalog records everything a component does, as the code does it, and pins it, what looks wrong too. What looks wrong is a **case candidate**: `run record` files it as a case in the backlog that says Cupola filed it while recording the catalog, what the code does today and the entries that record it, why it may not be what was meant, and what it may be instead; none is filed twice. A catalog no longer opens epics. The decisions file has `catalog` and `candidate` (no longer `epic` and `nothing`); a phase's outcome gives `candidates` (no longer `findings`). The acceptance pull request of a catalog says how many entries it records in which areas, where to read each area's human layer, and lists the cases it filed, which accepting it decides nothing about; it no longer says that merging puts work where users run it.
- A phase is no longer given `changes_catalog`, which is read and ignored and made agents wonder why a spec that changes the catalog says false. `cupola check` no longer warns about a spec with no goal: that is said when the epic is written, and warning about released epics on every check was noise. "How to try" may use a redirect that sets up a case (writing a broken file); only one that hides or filters what a command prints is a trick.
- From GitHub Cupola reads only fixed acts, never comments or reactions: free text needs reading, confirming and deciding whose it is, and the host already has acts its own permissions guard. A review that requests changes, submitted after the gate was asked, is the gate's No-Go, its text the reason (no text: the AI asks what was wrong). The `hold` label on a pull request holds its work (new event `work.held`); taking it off once the hold question is asked answers it with go on, and once the work is not held any more the adapter takes the label off. A pull request closed without a merge is still a hold. Answers to questions with options, confirmations included, are given in a session, or with `cupola choose`; every comment of Cupola's says so. `/cupola <option>` comments, 👍/👎 on confirmations, and the 👀 on what was read are gone.
- A catalog's notes say what is true now: a phase that runs again rewrites its note instead of adding a round. A catalog's mutation phase puts the detail it makes precise into the model and a test, and leaves the entry's statement the one-sentence promise a person reads.
- `run record` refuses a finished phase (`done` or `redo`) of a spec or a catalog while its worktree has uncommitted changes or commits origin does not have, saying what to do. Every phase skill already said to commit and push first; now the CLI checks it, and the runner asks the same agent once to fix it.
- Review findings are proven by a run. The reviewer gives each finding the command it ran, what it printed, and what the goals require instead (a finding about the shape of the change gives its file and line); the review phase runs each one again and declines what it cannot show. A finding sent back carries its command, so the implementation turns it into a test. The light spec's review follows the same rule. No findings is a valid result.
- `run record` refuses a spec's finished phase whose note for people is not fit to show: from the phase that writes it on, its `## How to try` must have a command in backticks, read no exit code with `$?`, and name no goal ID or hyphenated epic or spec ID outside code (a file or command in backticks may carry the work's name).
- `run record` refuses a full spec's phase after the acceptance phase when a line of the tests written blind changed or went, unless the file is listed, with why, under `## Acceptance tests changed` in the implementation note. Tests added around them are fine, and so is what a formatter rewrites (wrapping, quotes, commas, merged imports). `phase.started` and `phase.finished` record the commit the phase started and ended at, which is how the CLI knows what the acceptance phase wrote.
- docs/model.md lists, as open points, what the behavior models do not cover: the core is held to a model's properties only on the states its traces reach, and ordering and concurrency across components are not modeled.
- Attack the premise. When a phase is sent back for a failure an earlier attempt already tried to fix, it writes the premise those fixes shared, tests it, and fixes it where it was set (or is blocked, when the premise is a goal or a person's decision), instead of a third fix of the same kind.

- The start gate says, in a section of its own before the epic's words, that the AI chose how each part is built, one line each (quick path or full design path, by goal), and that a review requesting changes is how to ask for the other way. It was one line at the end, after the epic's words.

### Fixed

- An epic is no longer said to be released when the first of its specs passes G2 while the others have not started: adapter runs read each epic's spec list from its document, as the rest of Cupola does. The release note is also checked against a fresh read of the comments, so two sessions do not both post it.
- `cupola model traces --check` no longer counts a markdown file as a conformance test: a note that names `@model <area>` is not one.
- `cupola model check` and `cupola model traces` run a model's examples on Quint's TypeScript backend, as they already ran its properties. Quint's default for examples, its Rust backend, downloads an evaluator on first use: offline it failed, and checks started at once could fail together.

## 0.3.0-beta.3

### Added

- Workers. Every agent a run starts is one of three workers — `judge` (work nothing mechanical can check), `builder` (work tests check, with the wide context of the code), and `operator` (set steps with a plain result) — and `run next` gives the worker with each phase. `workers` in `.cupola/config.json` sets each one's model and compaction window; `cupola update` installs them as Claude Code agents (`.claude/agents/cupola-<worker>.md`). By default `operator` runs on Haiku and compacts at 100000 tokens, and the others take the session's model. cc-sdd's `kiro-impl` dispatches its implementers, reviewers and debuggers as `builder`.

- Behavior models. Every area of the catalog has a model beside it, `<area>.qnt` in Quint, and every entry names what in the model states it (`model: <name>`), or says which kind of behavior no model holds (`model: none: appearance|external|timing: <why>`). `cupola check` checks that the models exist, parse, type-check and declare the names the entries give; `cupola model check [<area>…]` runs their examples and, for a model with state, its properties over random runs. `cupola template behavior-model` gives the format. Quint is a dependency of Cupola. The spec, light and catalog phases write the models with the entries. A catalog without models no longer passes `cupola check`. A full spec has a new `model` phase after the acceptance tests: it writes the entries and the models from the goals, never from the code (judge). The design puts the modeled logic in a pure core behind a thin adapter; `cupola model traces` writes each model's traces beside it (`<area>.traces/`, the same files each time), the implementation adds a conformance test tagged `@model <area>` that replays them, and `cupola model traces --check` fails when they are stale or nothing replays them. The mutation check also mutates the models (`--model <mutant> --out <dir>`, read by the test through `CUPOLA_TRACES`). A change to a model counts as a change of the entries naming it when a moved base is taken in.

### Changed

- Git calls to an ssh remote no longer share one connection by default: on some systems (OpenSSH 10.5, no terminal) the ssh that stays behind kept git's output pipes open and a command waited for up to two minutes with no output. `CUPOLA_SSH_SHARING=1` turns sharing on.
- A component's catalog is no longer locked. Two epics, or a catalog and an epic, that change the same component run at the same time. Before a merge into the default branch (the G2 of a one-spec epic, a catalog's G2, G3) and before each phase, the run takes in a default branch that moved when either side changed catalog entries since they parted, and sends a branch past its tests back to them with the entries each side changed; the phase checks them again by their tests and resolves one that no longer holds as behavior. `changes_catalog` in an epic is read and ignored; a `catalog:<component>` request already in a log is still freed by `run finish`.
- A question comment on GitHub is one structured card: its kind and subject, what waits on it in a quotation, the options as a list with the recommended one marked, and how to answer, once.
- The review of a spec or a catalog no longer stops for a person after its last round. Its findings are fixed like those of any round, and the work then goes on without another review; a person is asked only about what a person must decide. A light spec is now given `review.round` too.
- Behavior models. A detail the model phase only assumed (by a principle or its recommendation, listed in its notes) may bend to the code when the code has a reason, and the implementation says why; what the goals and the existing entries say never bends. The doc phase turns a reason that keeps coming back into a steering principle. An entry states the promise in one sentence, and its details are in the model only. The phase notes no longer list what the diff, the tags and `cupola trace` already show.

## 0.3.0-beta.2

0.3.0-beta.1 was tagged but never published: its release run stopped at a test.

This is a rebuild, and a breaking change: the model in [docs/model.md](docs/model.md) replaces the earlier
method outright. Nothing needs migrating, because no work was in flight, but nothing from the earlier
method keeps working either.

### New

- Two reads of the log in one process at the same time no longer make git refuse one of them (`cannot lock ref`): the fetches of a log go one after the other, and one that still meets another process's is made again.
- Git calls to an ssh remote can share one connection for a run (`CUPOLA_SSH_SHARING=1`; about half the time of `status`, `epic new` and the other commands; an ssh command of your own is left alone; off by default, see 0.3.0-beta.3); `cupola-epic` waits at its gate with `cupola wait` (in the background, up to 8 hours) so that a merge or a comment is answered while the session is open. `wait` looks every 10 s at first and, while nothing happens, less and less often (every 5 minutes at most); it bears a lost network for 10 minutes.
- A gate's pull request starts with one plain sentence ("Merge this to start / accept / release ..."), then what the person judges, then a short "How to answer"; gate names, branch names and internal ids stay in a collapsed "Details" footer. A spec that is the whole epic is titled and led as a release, and names the branch to try.
- `cupola status` takes a bare work id, or `<work>/<spec>`, when it is unambiguous.
- Three kinds of work: epics, catalogs, and operations, and cases (a need and how to tell it is met) as
  the optional layer above them.
- Specs with a mode (full or light) and a delivery (deploy, or operation, which writes a runbook);
  dependencies between specs, run in parallel when independent.
- Three gates by name: G1 (start, every epic), G2 (acceptance, each spec and catalog), G3 (release, an
  epic with two or more specs). The release has one fixed order, deploy then runbooks.
- Messages as the one way people and the AI talk: free words, confirmations, hold and the hold question
  (go on, rethink, stop), non-blocking questions by default.
- One append-only event log on the hub branch `cupola/log` is the only state; statuses are derived.
  Exclusive use of shared e2e environments and of a component's catalog is requests in that log.
- Adapters: GitHub (draft exactly while a blocking question is open, a thumbs-up to confirm, `/cupola
  <option>` comments) and plain git, where `cupola status` is the window.
- Skills: `cupola` as the front door, `cupola-case`, `cupola-epic`, `cupola-catalog`, `cupola-operate`,
  `cupola-talk`, `cupola-run`, `cupola-resolve`, and the `cupola-phase-*` phases.
- A rethink can drop a spec (`spec.dropped`); the gates follow the revised epic (one spec left: its G2 is the release).
- The GitHub adapter keeps a gate's pull request description current (a new round, a changed note), makes the pull request a draft while the AI redoes the work behind it, closes the pull request of a dropped spec, and presents pull requests of the other repositories of a workspace.
- After a rethink: the new start gate says it replaces the plan after the pause (not a refusal) and states the plan; pull requests of changes the AI closed are closed with a plain note, a reused pull request is moved to the right base, and a paused work shows the pause on every open pull request. Cupola's comments start with a bold label (it is the same account as yours), pull requests say when Cupola reacts, and `status`/`sync` read GitHub in one call (about half as long, down from many).
- After a No-Go the reopened gate says what changed (`epic revise --note`; for G2 and G3 the notes of the phases since), shows the reason once, and the one-line "Refused" notice closes when the next attempt is shown. G1 says how each spec is planned in plain words, every gate says that `/cupola reject` is also how to ask for a change, `cupola status` says what to do after a refusal, and `epic new --from-file` takes the person's words verbatim.
- The guide and README are rewritten for the new model.

### Removed

- The earlier method's skills (intake, decide, respond, fix, try, abort, complete, and the epic, spec,
  and doc skills it had), spec modes spec, fix and catalog, decision cards, executions, per-work
  progress records, and board display.
- Hotfixes are out of scope; urgent fixes are done outside Cupola.

## 0.2.0

### Epics and decision cards

- An epic is a folder: `<paths.epics>/<epic>/epic.md`, with its decision cards in `cards/`. Every point
  the epic settled is listed under "Decisions"; the weighty ones become cards, settled at the epic's start
  with `cupola-decide <epic>` before the epic is merged. `cupola status` lists an epic's open cards there.
  **Moving:** an epic written as `<paths.epics>/<epic>.md` moves to `<paths.epics>/<epic>/epic.md`
  (`cupola check` says which); nothing else in it changes.
- While an epic has open cards, its change is a draft whose description lists them; it is marked ready
  once the last card is answered (`cupola change ready <work>`, and `cupola change draft <work>`, both
  with `--body-file` to describe the change anew). Best effort: where the host refuses drafts, the change
  is left as it is and nothing fails.
- An epic merged with cards still open counts as agreed, and the work goes on: each open card is taken as
  settled on its recommended option. `cupola status <epic>` keeps listing them (`unanswered`) without
  changing the status or what comes next, and the runs say which option was taken in their reports and
  in each spec's "Needs confirmation", for acceptance.
- `cupola-decide <work> <card>…` answers only the cards named; without card numbers, every open card in
  order, as before.
- A card may name who should answer it: `ask:` in its front matter (logins or roles, optional, so
  existing cards stay valid). The skills fill it when the configuration, the steering, or the epic names
  someone responsible; `cupola status` shows it next to each open card, and the epic's change lists it.
- Card answers are recorded only through `cupola-decide`, never read from comments on a change.
- An ADR is no longer a change of its own: `cupola-adr` commits it into the change of the work the choice
  came from (the epic's change for the epic's dialogues and cards, the spec's or fix's change for decision
  cards, the e2e change, the setup in `cupola-init`), and it is merged with that work. Only a dialogue
  with no change of its own (`cupola-resolve`, or `cupola-adr` run directly) still opens `adr-<id>`.
  `cupola adr list` reads ADRs once merged, as before.

### Reacting at the gates

- Reactions at the gates replace sending back. At an epic's gates (start, acceptance, release) a person reacts on the change or in a
  session (`cupola-decide <work>`, now the gate dialogue for every kind): a **comment** is answered and
  changes nothing (a request gets "to change it, give a No-Go"); a **try** (`/cupola try …` on GitHub)
  has the new `cupola-try` build each variant on a branch of its own (`cupola-try/<work>/<n>`, removed by
  `cupola-complete`) and reply with one comparison, the work and its status unchanged; a **No-Go** (a
  review that requests changes on GitHub, or said explicitly in a session) is the only one that changes
  the work. It reads its words and the gate's comments since the last No-Go, and goes back: at the start the AI
  redraws the epic itself, at acceptance to the phase that needs it (a `no-go` card, from `cupola template
  no-go`, replaces the `send-back` card; for an execution, back to a step), at release to a revision of the
  epic. A No-Go with no content becomes a card asking whoever gave it. Approving is no reaction; nor is a
  comment or a review that comments any longer a send-back.
- Reactions are processed only at a gate. A session waiting there (`cupola wait` now also wakes on a new
  reaction) runs the new `cupola-respond <work>`; with none waiting, `cupola status` lists the reactions
  not processed (`reactions`), keeps the gate's status, and names `cupola-respond <work>` next. What is
  said while a run goes on — on its draft change, or in the session — waits for the next gate: a
  session's reactions are kept with `cupola reaction add` in `.cupola/runs/<work>/reactions/`, which
  `cupola run finish` keeps for the gate. New commands: `cupola reaction list|reply|add`, `cupola try
  start|remove`. The code host adapter reads reactions and replies to them; a `git` host takes none.
  `cupola change feedback` and `change answer` now serve only the review phase's reviewer.
- A change with more remarks than Cupola can read is no longer taken as having none: `cupola status`
  says its reactions could not be read (`unread`) and are not processed.

### Runbooks and their executions

- Runbooks and their executions. A runbook is a folder, `<paths.runbooks>/<runbook>/runbook.md`, agreed
  once at an epic's start and run any number of times; its front matter declares the `params` a run takes,
  and an epic's `procedures` give their values. Each run is an **execution**, `<runbook>-<n>`, with a
  permanent record (`executions/<n>.md`, from `cupola template execution`) on its own branch and change:
  `cupola execution start <runbook> --for <epic|case> [--param <name>=<value>…]` creates it with a draft
  change, and `cupola execution record <execution> --step <P#> --result done|stopped` (or `--result
  finished|given-up`) records one step in the human's words per commit, marking the change ready at the
  end. A person merges it at acceptance to accept it. A run may arrange the runbook in its record (steps
  skipped, changed, or added, with why) and propose fixes to it; the runbook itself changes only at a
  later epic's start. An execution is `waiting`, `operating`, `blocked` (stopped: whose turn, why, and how to
  resume), `awaiting-acceptance`, or `done`, derived from its record and change.
- `cupola-intake` starts an execution of an agreed runbook for a case when it can fill the runbook's
  params, with no epic; `cupola-operate <execution>` follows the arranged steps, records each one, and
  ends with `--give-up` when the human stops it; `cupola-abort` records an epic's executions in progress
  as given up and undoes nothing; `cupola-resolve` takes its evidence from the execution records.
- An epic's status comes only from its specs and executions, and a case's from its epics and
  executions; a case's Log only tells people (released, an execution finished or given up). **Removed:**
  `cupola procedure record` and its markers in the case Log.
- Fixed: `cupola-complete <epic>` stopped right after the release of an epic with procedures, which was
  already `operating`. Now the released epic is `done` with next `cupola-complete <epic>` until complete
  has tidied up (its epic branch is gone from origin) and, as its last step, created the executions of
  its runbooks; only then is it `operating`, until they are done. An epic without specs goes the same
  way after its start.

### Runs and their status

- Gates are named, not numbered: an epic's **start**, **acceptance** (of a spec, or of an execution's
  record), and **release**, and a case's **resolution** (G1, G3, G4, and G5 before). `gate` in `cupola
  status --json` carries the name (`start`, `acceptance`, `release`, `resolution`), and the status
  `awaiting-agreement` is now `awaiting-start`. A decision is no longer a gate (G2) but an interrupt the
  AI raises mid-run: `awaiting-decision` keeps its name, with `gate` null, like `blocked`. `cupola run
  next`, `run record`, and `run finish` say `stopped` `decision`, `acceptance`, or `release` instead of
  `G2`, `G3`, or `G4`, and so does a runner's result
  (`cupola template runner-result`). The guide has the gates in one
  table, then interrupts: from the AI (a decision, blocked) and from people (reactions).
- The epic's run takes in agreed revisions and merged specs on every loop, before it starts runners:
  `cupola status <epic>` marks each spec it must handle first (`takeIn`: `close` the change of a
  dropped spec, `draft` the change of a spec redesigned at acceptance), which is not movable until then, and
  names the epic's run while its runners run (`running`); a spec's status names its epic
  (`work.epic`). Answering a decision card of a spec in an epic resumes the epic's run, or leaves the spec to
  the one already running, instead of running only that spec.
- Once a revision that redesigns a spec is agreed, `cupola status` shows the spec at its acceptance
  tests, where its run resumes, instead of the phase its record named before the run took it in.
- A case is `in-progress` as soon as an epic listing it is under agreement (its epic change open), not
  only once the epic is agreed: `cupola status <case>` names the epic, and `cupola-epic-create <case>`
  points to it instead of starting a second epic. A closed epic change does not count.
- A run stopped by something outside the AI's control shows as `blocked` in `cupola status`: the
  human's turn, with the reason and the command that resumes it. An epic does not start a blocked spec
  again on its own, and lists it among the specs waiting for you.
- A spec of an epic whose change was closed by hand, with nothing recorded, is no longer `dropped`: it is
  `blocked`, your turn, offering `cupola-abort <epic>`, a revision that drops it, or reopening the
  change. Its epic does not go on to the acceptance check meanwhile, and its case does not go back to
  `open`.
- A spec waiting on a revision of its epic under agreement is the human's turn: `cupola status` names
  the epic change to read and merge at its start, instead of showing it as the AI's turn.
- Aborting an epic stops a phase that was running: its `cupola run record` stops the run without
  recording the outcome, as `cupola run next` already did, and `cupola-abort` says so in its report.
- While a run is marked active, `cupola status` says who started it, in which session, and how long
  ago, and names the take-over command for when that session is gone.
- An epic is taken over in one place: `cupola-epic-run <epic> --take-over <session or marker id>`. With
  a session, it takes over every marker of the epic that session held (each spec's run, whose runners'
  sessions start with it, and the acceptance check); `cupola run next --take-over` accepts a session as
  well as a marker id, for records and shared e2e locks alike. `cupola status` names that command for a
  running spec of an epic, the epic's runners, and its acceptance check, instead of
  `cupola-spec-run … --take-over` or `cupola-epic-accept … --take-over`. A blocked or
  waiting acceptance check is resumed with `cupola-epic-run <epic>` too; `cupola-epic-accept` is a phase
  of the epic's run, not something a person types.
- `cupola locks [<component>]` lists the locks on shared e2e environments, read only: the
  environment, the work, who holds it, in which session, since when and how long ago, and the id a run
  takes it over with.

### Hosts and setup

- Several repositories are set up hub first: `cupola-init` sets up the hub, and once it is merged, run
  again, clones the others and, with `documents: "repositories"`, installs Cupola in each with the hub's
  configuration (`cupola init --config-file`) and that repository's own steering, as a change for its
  owners to merge. `cupola doctor` lists what is still to set up (the hub's setup not merged, a
  repository not cloned or without Cupola) as `pending`, apart from `problems`; it is ok once nothing
  is pending. `cupola-steering` writes a component's steering in its own repository. A setup with
  `documents: "hub"` is for trying Cupola out and does not move to `repositories` later.
- A repository can name its own code host and clone URL (`repositories` in `.cupola/config.json`).
- A `git` host, which needs nothing but the repository's origin: changes are kept on its
  `cupola/changes` branch, and a person merges them with `cupola change merge <work>`, each as one
  commit; any merge that brings the branch into its base counts too. `cupola init` makes Claude Code
  ask before `cupola change merge`.
- How a person reads, merges, and reacts on a change comes from its host: on a `git` host, the acceptance
  and release texts of `cupola status` point to `cupola change show <work>` (`--release` for an epic's
  release, from any branch) and `cupola change merge`, and offer reactions only in a session. `cupola
  change show` now prints the change for a person — title, state, where it is, and its description —
  instead of only its name. The guide no longer says GitHub and `gh` are needed for a repository on a
  `git` host.
- `cupola setup claude` also denies pushes to the repository's actual default branch (origin's HEAD),
  not only to `main` and `master`.
- `cupola-init` fills `verification.test_reports` from where the project's test run writes JUnit XML,
  without asking, and says what it wrote (or what to add) in its report.
- The guide explains `trust` (who is trusted by default, adding logins, and what it means with a `git`
  host and the `files` tracker), and that an empty repository's first commit is pushed to `main` by a
  person before the pull-request-based setup.

### Other

- The workflows' actions run on Node 24 (`actions/checkout` and `actions/setup-node` v7).

## 0.1.0

First public release.

- Skills and a CLI for the whole flow on top of cc-sdd: cases, epics, specs in three modes (full, fix,
  catalog), gates G1–G5, one repository or several, in components.
- A user guide (`docs/guide.md`, Japanese `docs/guide.ja.md`).
- Every document can live in the hub (`documents: "hub"`): other repositories hold only code.
- `cupola wait` follows an epic past its gates on its own.
- Only trusted people are acted on: by default the repository's owners, members, and collaborators
  (`trust` in `.cupola/config.json`). An issue someone else opened is not taken as a case; their
  comments are counted, never followed.
- At G3, a change can be sent back by leaving feedback on it; the run answers it in review.
- `timezone` in `.cupola/config.json` (an IANA name) sets the day records and documents are dated in;
  `cupola init` writes the machine's zone.
- Writes stay inside the repository (symlinks, repository names, IDs are checked).
- `cupola init` denies Claude Code the git commands only a human runs (force pushes, pushes to the
  default branch, changing remotes).
- cc-sdd is checked against a digest before it is installed; dependencies are pinned by
  `npm-shrinkwrap.json`.
