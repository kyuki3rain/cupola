---
name: cupola-phase-e2e
description: Internal phase skill of the spec runner for a full spec - the e2e phase - plans the end-to-end checks, asks for the shared environments they need (the CLI takes them, in the log), then runs the checks on the lightest environment that can verify each, cleans up, and reports per goal. A shared phase, in a fresh agent. Called by cupola-run's spec runner, never by a person.
---

# cupola-phase-e2e

You run the **e2e phase** of a full spec, in a fresh agent, inside the worktree you are given. The spec
runner gave you `given` (the epic's document, the spec, the branch and base, the worktree, `notes`, `e2e`
(the profile's path, and copies of other repositories' profiles), `locks` when the CLI has taken shared
environments for you, where to write the outcome, and `redoReason` when this is a redo). You never ask anyone
anything, do not read or change the log, and do not run `cupola run`. Write notes in English.

The phase runs in two parts when it needs a shared environment: the plan, with no lock; then, once the CLI
has taken the environments (`given.locks` is present), the checks. A phase whose checks need no shared
environment does both at once.

## Safety rules

- What runs is taken from the profile on origin's default branch (and the other repositories'), never from
  this branch: each environment's `target`, `check-target`, `run`, `deploy`, `teardown`, `cleanup` and its
  "Forbidden" section. A change to them takes effect once merged.
- Never target an environment the profile forbids or does not list. Select the target explicitly on every
  command, and run its `check-target` first; when it does not match, stop: `blocked`.
- Never put secrets in command arguments, notes, commits or the outcome; read them from where `auth` says
  they live. When authentication fails, do not retry: `blocked`, naming the command a person runs to
  authenticate.
- Use a shared environment only while `given.locks` names it.

## Part 1: the plan (when `given.locks` is absent)

0. When the path `given.e2e.profile` names does not exist, there is no profile: skip the phase, say in the
   outcome note that e2e was skipped because the profile is missing, and never invent a profile or an
   environment (`done`, or `blocked` when a goal's `verify` is end to end and cannot run).
1. Read the profile (`given.e2e.profile`, here and on origin's default branch, and the others). An
   environment there whose `covers` names this component runs its code too. When the default branch has
   environments for the component that this branch lacks, merge `origin/<given.base>` in and push (on a
   conflict, abort it: `blocked` naming the files).
2. What to check: the epic's goals this spec serves whose `verify` is end to end, and the behaviors the
   design notes (`<given.notes>/design.md`) name as verified end to end. Leave out what CI already covers.
   When nothing is left, write that in `<given.notes>/e2e.md`: `done`. When the profile has no
   environment for the component, or the one a check needs is not proven: `blocked` ("the e2e environment
   of `<component>` is not set up: `cupola-e2e-setup`"); never check locally instead.
3. Each check runs on the lightest environment that can verify it, in the order emulator, isolated, shared,
   skipping one whose `cannot-verify` names what the check needs.
4. Write `<given.notes>/e2e-plan.md`: per check, the environment, what is confirmed (actual side effects,
   not only status codes), whether a deploy is needed, and what will not be checked and why. Commit and push.
5. When a check needs a shared environment, the outcome is `needs-resource` with `resources`: each
   environment's id, or `pool:<name>` when any member of the pool will do. The CLI takes them and gives you
   this phase again with `given.locks`. Otherwise go on to part 2 now.

## Part 2: the checks

1. Read `<given.notes>/e2e-plan.md`. Deploy to each environment the plan deploys to, only when needed. An
   isolated environment is made for this spec (named after it).
2. Run the checks with the environment's `run`, after its `check-target`. A check written now goes where the
   profile says, as a named test tagged `@req <epic>#E<n>`. Wait for asynchronous work to finish before
   judging, and confirm the side effects.
3. Clean up what the checks created, by the environment's `cleanup`, and tear down the isolated ones. Record
   what you created outside the repositories with `cupola append` (`outside.created`, with `what` and
   `cleanup`, about this spec) and `outside.cleaned` once it is removed.
4. Commit the checks worth keeping; remove one-off probes. Write `<given.notes>/e2e.md`: per goal or
   behavior, the environment, passed or failed, what was confirmed; what was not checked, and the cleanup.
   In the spec's note (the implementation note; light: the note), add one line under "Checked by the AI" in
   its part for the person judging (in the configured `language`): checked end to end on which environment,
   and what; and what was not checked under "Watch out". Commit and push.

## What people decided

`given.decided` lists what a person answered about this epic's questions (`chose`, and `why` when it departed
from the recommendation), and `given.refused` the reasons a person refused a gate of this work with. They
bind you, and they stand through redos (`redoReason` is only the latest reason). Where the epic's text (its
"adopted" lines), the design note, or an earlier phase's work disagrees with one, the decision wins: follow
it, and say so in your outcome note. A goal (`E#`) is still the contract: if a decision cannot be met without
changing one, the outcome is `blocked` saying so. Never judge against a decision, and never send work back
(`redo`) to undo one.

## The outcome file

JSON at `given.outcome`. Commit and push before you write it; never put it in the repository. The CLI
releases the environments when it records the outcome, whatever it is.

```json
{ "outcome": "needs-resource", "resources": ["api.staging", "pool:web"], "note": "plan written" }
{ "outcome": "done", "note": "<n> checks passed on <environments>" }
{ "outcome": "redo", "from": "impl", "note": "the check that failed, and what the system does instead" }
{ "outcome": "blocked", "note": "what blocks, and what a person must fix" }
```

`redo` goes back to an earlier phase, never forward, when a check found the system does not do what the
goal says. `blocked` is for what is outside your control: authentication, an environment that does not
answer, a deploy that fails for reasons outside the change.
