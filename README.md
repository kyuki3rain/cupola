# Cupola

English | [日本語](README.ja.md)

> **0.4 is being rebuilt (alpha).**

Cupola is a development flow that turns what a person wants into a product through **three agreements**. It is a small CLI and the skills that go with it for an AI.

| | Agreement | What people do | What the AI does |
|---|---|---|---|
| 1 | **Use cases**: is this what is wanted? | Touch a rough prototype | Makes a few scenarios and a prototype from the case |
| 2 | **Behavior**: what must hold at all times? | Answer only the questions that change the experience | Writes the promises with [Quintael](https://github.com/kyuki3rain/quintael), looks for gaps, makes test cases |
| 3 | **Finish**: is the real thing right? | Touch the very thing that will be merged | Builds it from the tests, without looking at the prototype's code |

- People do not approve documents. They decide by touching, and are asked only what touching does not show.
- The behavior stage passes without calling anyone when there is nothing to ask.
- Everything people say is recorded as they said it. Nothing goes on until the AI has sorted it by the stage to redo from.
- Loosening a promise made before always takes a person's consent.
- People decide when to merge.

## Setting it up

```sh
npm install -D @kyuki3rain/cupola github:kyuki3rain/quintael
npx cupola init       # puts the configuration and the skills (.claude/skills/) in place
npx quintael init     # puts AEL and Quintael's skills in place
```

For Japanese, add `--language ja` to both. Fit `.cupola/config.yaml` to the product, then commit everything but `node_modules` and get it into the base branch. You need Node 26 or later (22.18 for Cupola alone). A product with screens also needs `npm install -D playwright` and `npx playwright install chromium`.

Then start by telling Claude Code "I want to …. Make it a case."

## How it goes

1. From one thing a person says, the AI asks a little about what is missing and makes a case (`cupola case`).
2. The AI confirms the scope with the person once (what is in, what is not, whether to split it), then makes scenarios and a rough prototype and offers them with `cupola wait`. The person touches it with `cupola try` and replies with `cupola review`, or in the conversation, where the AI records their exact words.
3. After the agreement only the documents move to the branch of the implementation. The AI works out the behavior, asks with `cupola ask` where it has to, and settles it with `cupola settle`.
4. The AI writes the tests first, builds the real thing and offers it again. The person touches it and agrees.
5. On the person's word, `cupola merge`. The prototype goes away.

At any stage, when people say something the AI sorts it with `cupola sort` and goes back as far as it has to. Agreements from there on are made again. The same goes for commits added after an agreement and for a base branch that has gone on (unless all that is new there is cases).

If another session takes over halfway, `cupola status` tells where things stand and what comes next.

## Commands

For people:

| Command | What it does |
|---|---|
| `cupola case "<words>"` | Puts a case down. It is not rewritten afterwards (from standard input when left out) |
| `cupola try [epic] [--port N]` | Stands it up here to touch, at the same port each time while that is free. Runs until stopped |
| `cupola review [epic] -c "…" [--scenario N]` | Says what you noticed |
| `cupola review [epic] -r [-c "…"]` | Asks for changes |
| `cupola review [epic] -a <version> [-c "…"]` | Agrees to the version you touched, which `cupola try` tells. Refused if there is a newer one (words with it are kept) |
| `cupola answer <number> "<answer>" [-e epic]` | Answers a question. For one about loosening a promise, `--yes` or `--no` |
| `cupola status [epic]` | Where things stand and what comes next. Outside an epic, all that are under way |
| `cupola merge [epic]` | Merges an agreed finish into the base branch |

For the AI, in the epic's worktree:

| Command | What it does |
|---|---|
| `cupola epic <case number> <short name>` | Makes the two branches and the prototype's worktree. Exit code 3 if another session was first |
| `cupola epic` | Makes an epic of the scenarios written |
| `cupola test [epic]` | On the prototype the scenarios, and the product's tests only to tell what breaks; on the implementation the examples, the scenarios and the product's tests, all of which have to pass |
| `cupola wait [epic]` | Makes sure of the version, offers it and waits for people. If the AI has something to do, prints that at once and ends. Exit code 2 when the time is up |
| `cupola sort <none / use-case / behavior / finish> -n <count> -c "…"` | Sorts what people said. The count is how many were read; it stops if there are more by now |
| `cupola ask "<question>" [--option "…"]… [--loosens]` | Asks people. `--loosens` is for whether a promise may be loosened |
| `cupola withdraw <number> -c "<reason>"` | Withdraws a question no longer needed |
| `cupola settle [--keeps / --loosens]` | Checks the behavior and settles it. If requirements settled before were rewritten, stops until told whether they got looser |
| `cupola reopen -c "<reason>"` | Goes back to change settled behavior |

The epic can be left out inside its worktree. `3-todo-filter`, `epic/3-todo-filter` and the case number `3` all name it.

## Two branches

| Branch | What is in it | Where it goes |
|---|---|---|
| `prototype/<number>-<name>` | The scenarios and the rough prototype | Never merged. Removed once the epic is merged |
| `epic/<number>-<name>` | The scenarios, the behavior and the implementation. Empty until the use cases are agreed on | The base branch |

On agreement to the use cases, only `.cupola/behaviors/` and `.cupola/epics/<epic>/` move to `epic/`; at the first agreement `config.yaml` goes along, since by then it is known how to start the product. On going back to the use case stage only the documents move the other way (the implementation stays on `epic/`).

## Skills

| Skill | When |
|---|---|
| `cupola-case [what was first said]` | Make a case from one thing a person said |
| `cupola-epic [case number]` | Write scenarios from a case and start an epic |
| `cupola-prototype [epic]` | Build a rough prototype and have it touched |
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
driver: http         # http / stdio / web
start: node server.js   # how to start it; http and web are given PORT, stdio gets the args of the examples after it
try: npm run dev     # what cupola try stands up; start when left out
test: npm test       # the product's own tests; cupola test runs them with the implementation, and exit code 0 is a pass
check: npx quintael check   # checks the behavior; this is run when left out and there is an .ael/
generate: npx quintael generate   # makes the test cases; cupola settle runs it and stops if they differ; this is run when left out and there is a .quintael/
timeout: 10m         # every command but try stops after this long (10m when left out); for wait that is exit code 2
timeouts:            # only for commands that should differ; try stops by itself only when it is written here
  test: 30m
```

`language` goes for everything people read. What the commands print, and the pull requests and Issues Cupola writes, are in English or Japanese (`ja`), and in English for any other language. What the AI writes, such as the conversation, questions, scenarios and the brief, is in whatever language is set. The skills are always in English. Quintael has settings of its own (`language` and `ael-language` in `.quintael/config.yml`).

`start` has to keep running in the foreground and listen on `PORT` from the environment. For Astro that is `npm run dev -- --port $PORT --ignore-lock`, for Vite `npm run dev -- --port $PORT --strictPort`.

## Cases

The fields of a case are "What I want to do", "Who uses it and where", "What is in the way today" and "How we know it is solved", all optional. When writing one yourself, fill in only what you can. There are templates: in GitHub mode put `templates/case.yml` into `.github/ISSUE_TEMPLATE/`; in local mode copy `templates/case.md` and put it down with `cupola case < case.md`.

## Files

Everything of Cupola's is in `.cupola/`.

```
.cupola/
  config.yaml
  cases/<number>.md        cases in local mode (base branch)
  queue.md                 the queue in local mode (base branch)
  behaviors/<entrance>/<name>.yaml
  epics/<number>-<name>/
    epic.md                the case it came from (Cupola writes it)
    scenarios.md           the scenarios
    brief.md               the brief
    log/                   the record (what people said and what was done about it, one file each)
  worktrees/<number>-<name>/             the worktree of the behavior and the implementation (not in git)
  worktrees/<number>-<name>-prototype/   the worktree of the prototype (likewise)
```

The stage, what was agreed on and which questions are open are worked out from `log/` and the branches each time and stored nowhere. The behavior (requirements, models, test cases) is in `.ael/` and `.quintael/`.

### Examples of a step

A pair of input and output that a scenario's step is made of. `before` is a list of inputs given first when the example runs alone.

```yaml
label: Complete a task
condition: done is sent to the task with a given number
result: that task is returned with done as it was sent
examples:
  - name: complete milk
    before:
      - { method: POST, path: /todos, body: { title: milk } }
    input: { method: PATCH, path: /todos/1, body: { done: true } }
    output: { status: 200, body: { id: 1, title: milk, done: true } }
```

| driver | input | output |
|---|---|---|
| http | `method`, `path`, `body`, `headers` | `status`, `body`, `headers` (only what is written is compared) |
| stdio | `args`, `stdin` | `stdout`, `stderr`, `exit` (space around the text is ignored). HOME is an empty directory for each example |
| web | `goto`, `do` (`click` / `fill: [field, value]` / `check` / `uncheck` / `press`) | `see`, `not_see` (checked with Playwright) |

### Scenarios

`scenarios.md` has numbered lines, each followed by indented lines for its steps. A step points at an example as above, and they run in order on one running product.

```markdown
1. Complete a task that was added
   - post-todos/add: add milk
   - patch-todo/complete: complete milk
```

### The brief

`brief.md` is what people skim before touching. All it must have is the line `<!-- cupola:decided -->` above the heading for what the AI decided; the heading can be in any language. What was done about words on the version before is shown by Cupola from the record.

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
