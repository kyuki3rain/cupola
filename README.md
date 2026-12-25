# Cupola

English | [日本語](README.ja.md)

> **0.4 is being rebuilt (alpha).**

Cupola is a development flow, a small CLI and the skills that go with it, in which **the AI is never in doubt about what to do next, nor about where it needs a person's agreement**.

A case (what a person wants) becomes an epic, the epic becomes behavior, and the behavior becomes the product. Each step has its own way of making sure that nothing was lost:

| From | To | What makes sure of it |
|---|---|---|
| Case | **Use cases**: scenarios, with the requirements they need | A person touches a rough prototype and agrees |
| Use cases | **Behavior**: how the product acts, in [AEL](https://github.com/kyuki3rain/quintael) | A person answers the corner cases, and says yes or no to changes of what the product does today |
| Behavior | Model, where order matters or a property has to hold | `quintael check`, and another agent reading the two side by side |
| Behavior and model | **Finish**: the real thing | Tests; then a person touches the very thing that will be merged and agrees |

- The requirements belong to one epic and say what people want. The behavior is one for the whole product, goes on after the epic, and says what the product does.
- People do not approve documents. They decide by touching, and are asked only what touching does not show. The behavior stage passes without calling anyone when there is nothing to ask.
- Everything people say is recorded as they said it. Nothing goes on until the AI has sorted it by the stage to redo from.
- Loosening what was settled before always takes a person's consent, and what they asked for themselves is not asked again. People decide when to merge.
- **How to build, start and test the product is the project's own.** Cupola keeps the flow, people's words and the agreed behavior, and nothing else: the tests are ordinary tests of the product, and how to touch it is in a short note the AI writes with you (`.cupola/run.md`).

## Setting it up

```sh
npm install -D @kyuki3rain/cupola github:kyuki3rain/quintael
npx cupola init       # puts the configuration and the skills (.claude/skills/) in place
npx quintael init     # puts AEL and Quintael's skills in place
```

For Japanese, add `--language ja` to both. Write the command that runs your tests as `test` in `.cupola/config.yaml`, then commit everything but `node_modules` and get it into the base branch. You need Node 26 or later (22.18 for Cupola alone).

Then start by telling Claude Code "I want to …. Make it a case."

## How it goes

1. From one thing a person says, the AI asks a little about what is missing and makes a case (`cupola case`).
2. The AI confirms the scope with the person once (what is in, what is not, whether to split it), writes scenarios with their requirements, builds a rough prototype and offers it with `cupola wait`. Each requirement says whether the person gave it or the AI recommends it. The person touches the prototype and replies with `cupola review`, or in the conversation, where the AI records their exact words.
3. After the agreement only the documents move to the branch of the implementation. The AI turns the requirements into behavior, asks with `cupola ask` where it has to, and settles it with `cupola settle`.
4. The AI writes the tests first (one acceptance test for each scenario, and one for each behavior), builds the real thing without reading the prototype's code, compares the two running side by side and offers it. The person touches it and agrees.
5. On the person's word, `cupola merge`. The prototype goes away.

At any stage, when people say something the AI sorts it with `cupola sort` and goes back as far as it has to. Agreements from there on are made again. The same goes for commits added after an agreement and for a base branch that has gone on (unless all that is new there is cases).

If another session takes over halfway, `cupola status` tells where things stand and what comes next.

## Commands

For people:

| Command | What it does |
|---|---|
| `cupola case "<words>"` | Puts a case down. It is not rewritten afterwards (from standard input when left out) |
| `cupola review [epic] -c "…" [--scenario N]` | Says what you noticed |
| `cupola review [epic] -r [-c "…"]` | Asks for changes |
| `cupola review [epic] -a <version> [-c "…"]` | Agrees to the version you touched, which `cupola status` tells. Refused if there is a newer one (words with it are kept) |
| `cupola answer <number> "<answer>" [-e epic]` | Answers a question. For one about loosening a promise, `--yes` or `--no` |
| `cupola status [epic]` | Where things stand and what comes next. Outside an epic, all that are under way |
| `cupola merge [epic]` | Merges an agreed finish into the base branch |

For the AI, in the epic's worktree:

| Command | What it does |
|---|---|
| `cupola epic <case number> <short name>` | Makes the two branches and the prototype's worktree. Exit code 3 if another session was first |
| `cupola epic` | Makes an epic of the scenarios written |
| `cupola review … --sort <stage> --do "…"` | Records what a person said in the conversation and sorts it at once |
| `cupola unsay -c "<reason>"` | Takes back the newest words, recorded by mistake |
| `cupola wait [epic]` | Makes sure of the version, offers it and waits for people. If the AI has something to do, prints that at once and ends. It ends by itself after 8 hours: run it again |
| `cupola sort <none / use-case / behavior / finish> -n <count> -c "…"` | Sorts what people said. The count is how many were read; it stops if there are more by now |
| `cupola ask "<question>" [--option "…"]… [--loosens]` | Asks people. `--loosens` is for whether a promise may be loosened |
| `cupola withdraw <number> -c "<reason>"` | Withdraws a question no longer needed |
| `cupola settle [--keeps / --loosens [-c "<their words>"]]` | Checks the behavior and settles it. If requirements settled before were rewritten, stops until told whether they got looser. `-c` gives the person's words that asked for just that; without them it takes a yes to `ask --loosens` |
| `cupola reopen -c "<reason>"` | Goes back to change settled behavior |

The epic can be left out inside its worktree. `3-todo-filter`, `epic/3-todo-filter` and the case number `3` all name it.

## Two branches

| Branch | What is in it | Where it goes |
|---|---|---|
| `prototype/<number>-<name>` | The scenarios and the rough prototype | Never merged. Removed once the epic is merged |
| `epic/<number>-<name>` | The scenarios, the behavior and the implementation. Empty until the use cases are agreed on | The base branch |

On agreement to the use cases, only `.cupola/epics/<epic>/` moves to `epic/`; at the first agreement `.cupola/run.md` goes along, since by then it is known how to touch the product. On going back to the use case stage only the documents move the other way (the implementation stays on `epic/`).

## Skills

| Skill | When |
|---|---|
| `cupola-case [what was first said]` | Make a case from one thing a person said |
| `cupola-epic [case number]` | Write scenarios from a case and start an epic |
| `cupola-prototype [epic]` | Build a prototype and have it touched |
| `cupola-behavior [epic]` | Work out the behavior and settle it |
| `cupola-build [epic]` | Build the real thing from the tests and have it touched |
| `cupola-sort [epic]` | Sort what people said |

### In prerelease builds

A build whose version has a prerelease part (such as `0.4.0-beta.1`) also has the skill `cupola-feedback` and the command `cupola feedback`. After a merge, or when a problem can be shown to be Cupola's, the AI proposes feedback on Cupola: how often work was done over, what went well and what got in the way. It shows you the whole text, and files it as a public Issue here, under your GitHub account, only once you say OK. To stop the proposals, delete `.claude/skills/cupola-feedback/`. Released builds do not contain any of this; when you move to one, `npx cupola init --renew-skills` removes the skill.

## Configuration

`.cupola/config.yaml`:

```yaml
language: en         # what people read is written in this (en when left out)
mode: local          # local or github
base: develop        # the branch epics start from and merge into; origin's default when left out (main if there is none)
test: npm test       # runs all of the product's tests; exit code 0 is a pass. The finish cannot be offered without it
check: npx quintael check   # checks the behavior; this is run when left out and there is an .ael/
generate: npx quintael generate   # makes the test cases; cupola settle runs it and stops if they differ; this is run when left out and there is a .quintael/
timeout: 10m         # a command stops after this long (10m when left out; 8h for wait)
timeouts:            # only for commands that should differ
  merge: 30m
```

`language` goes for everything people read. What the commands print, and the pull requests and Issues Cupola writes, are in English or Japanese (`ja`), and in English for any other language. What the AI writes, such as the conversation, questions, scenarios and the brief, is in whatever language is set. The skills are always in English. Quintael has settings of its own (`language` and `ael-language` in `.quintael/config.yml`).

## Cases

The fields of a case are "What I want to do", "Who uses it and where", "What is in the way today" and "How we know it is solved", all optional. When writing one yourself, fill in only what you can. There are templates: in GitHub mode put `templates/case.yml` into `.github/ISSUE_TEMPLATE/`; in local mode copy `templates/case.md` and put it down with `cupola case < case.md`.

## Files

Everything of Cupola's is in `.cupola/`.

```
.cupola/
  config.yaml
  cases/<number>.md        cases in local mode (base branch)
  queue.md                 the queue in local mode (base branch)
  run.md                   how to start and touch the product (the project's own; Cupola does not read it)
  epics/<number>-<name>/
    epic.md                the case it came from (Cupola writes it)
    scenarios.md           the scenarios and their requirements
    brief.md               the brief
  worktrees/<number>-<name>/             the worktree of the behavior and the implementation (not in git)
  worktrees/<number>-<name>-prototype/   the worktree of the prototype (likewise)
```

The stage, what was agreed on and which questions are open are worked out from the record and the branches each time and stored nowhere. The record (what people said and what was done about it, one file each) is on a ref of its own, `refs/cupola/<epic>`, so that it starts no build and shows in no pull request; `git log -p refs/cupola/<epic>` shows it (`refs/cupola-origin/<epic>` where there is an origin). The behavior (requirements, models, test cases) is in `.ael/` and `.quintael/`.

### Scenarios

`scenarios.md` has a numbered line for each scenario. What a person does and gets is beneath it, and then the requirements. Cupola reads only the numbered lines.

```markdown
1. Stop halfway and go on the next day
   1. Draw some lines and close the page
   2. Open it the next day: the lines are still there
   - What stays is only in the same browser on the same device (recommended) → save_on_device
   - Reset always asks first (the person) → ask_before_reset
```

Requirements marked "recommended" stand when nobody objects. The names after the arrows are the behavior in `.ael/`, written in at the behavior stage.

### The brief

`brief.md` is what people skim before touching: what one has to know to touch it, the scope, and at the finish what differs from the prototype. Changing it alone makes no new version. What was done about words on the version before is shown by Cupola from the record.

## GitHub mode

It uses `gh` (signed in with `gh auth login`). Cases are Issues. There are two pull requests: the prototype's is a draft against `epic/` (never merged; closed on agreement), and the implementation's is a draft against the base branch that is marked ready once the finish is agreed on. Both are windows showing the brief and the questions, with a single status comment.

Reviews people leave on them (comments, Approve, Request changes, comments on lines) are added to the record the next time a command runs (every 20 seconds during `cupola wait`). The ordinary conversation of a pull request is not read. GitHub does not let you approve your own pull request, so when working alone agree with `cupola review`.

## Development

`src/beta/` goes only into prerelease builds (`scripts/build.mjs`).

```sh
npm install
npm test          # node --test (Node 22.18 or later)
npm run typecheck
npm run lint
npx quintael check   # the promises and models of this flow itself
```

What the commands print is written as `t("English", "Japanese")` from `src/say.ts`, both side by side.

Cupola's own behavior is written with Quintael too (`.ael/` and `.quintael/`). `stages` is going between the three agreements and `review` the back and forth within one; `test/model.test.ts` plays their test cases on `src/core/flow.ts`. To change the flow, change `.ael/` and the model first, run `pin` and `generate`, then implement it. Where branches and files come in, add to `test/promises.test.ts` with the real commands.

## License

[Apache-2.0](LICENSE)
