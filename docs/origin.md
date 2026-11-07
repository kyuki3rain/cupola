# Origin: the trial operation

[日本語](origin.ja.md)

> **This document is a record of the past, not a description of Cupola.**
> Everything below describes how the original skills were run in one product
> team between 2026-09-11 and 2026-11-07, and what that showed. Where it
> differs from the [design](design.md), the design is what Cupola does; the
> last section maps each finding to the design. The organization, the product,
> and the repositories are not named.

## 1. The project

| | |
|---|---|
| Shape | A hub repository and five implementing repositories, cloned under the hub: **API** (an API service and its infrastructure), **Web UI**, **CLI** (an upload tool), **SDK** (Python), **Runtime** (a job runtime). Named here by role, not by their real names |
| Hub contents | Cases, epics, ADRs, runbooks and operation logs, architecture docs, the source of the skills |
| Base | An internal documentation-driven team template (ADR format, runbooks with operation logs, C4 architecture docs, documents placed by responsibility). The flow recorded only its differences from that template |
| Spec engine | cc-sdd (`kiro-*` skills) on Claude Code. Main agent on the top model, every subagent on a smaller one |
| People | One person ran the flow. Two other developers worked outside it |
| Period | Tooling from 2026-09-11, first real epic 09-18, first design PR 09-23; recorded up to 11-07 (about 8 weeks) |

## 2. Work items in the trial

"A GitHub issue is only a container." The three types had distinct meanings.

| Type | Meaning | Lives in | Contents |
|------|---------|----------|----------|
| case | **The question**: a problem worth solving. Called *case* because GitHub owns the word *issue* | hub | Background and problem, and observable criteria for "solved". **No solution (HOW).** No headings; the title is the summary and states the symptom |
| epic | **The answer**: how one or more cases are solved | hub | Summary, target cases, start conditions (external), quality acceptance criteria (including current behavior that must not break), out of scope. Specs are its sub-issues |
| spec | **The unit of execution and status** — neither question nor answer | the implementing repository | Start conditions (for example "the design PR of another spec is merged") and a brief in cc-sdd's discovery format (problem, current state, desired outcome, approach, scope, boundary candidates, out of boundary, upstream and downstream, constraints) |

Rules derived from the three layers:

- A case holds no HOW, so the question is not mixed with an answer.
- case ↔ epic is many-to-many: one answer may settle several questions, and
  one question may get several answers. Epics referenced cases by number.
- epic → spec was kept as GitHub sub-issues, not in the body (sub-issues may
  cross repositories of one owner).
- Only problems with actual impact became cases.
- **Closing**: specs and epics were closed by `cup-complete`; a case was
  closed only by a human, because whether the question is gone is separate
  from whether something was implemented. Pull requests used `Refs #N`, never
  `Closes`, so that merging a design PR would not close its spec.
- **A running epic could grow**: omissions or regressions found while
  designing or implementing later specs were added to its acceptance criteria
  as a difference, leaving existing criteria in place. Completed specs were
  never reopened; a new spec was added instead. A completed epic was never
  changed; further work became a new case.
- Operational work (runbooks and their execution) was not a spec. It was
  written as runbooks and operation logs, listed in the epic's acceptance
  criteria, and an epic with operations left open stayed open.

## 3. The trial's flow

```
case (several)
  └─ cup-epic-create → an epic and all of its specs
       └─ cup-adr-create (always run; records only if a decision qualifies)
       └─ for each spec:
            cup-spec-design → design PR → human review → cup-review-loop → human merges
            cup-spec-impl   → impl PR   → human review → cup-review-loop → cup-e2e-test → human merges
            cup-doc-update  → doc PR    → human review → cup-review-loop → human merges
                              (no doc impact: no PR, straight to cup-complete)
            cup-complete    → spec done and closed; epic closed when all specs are done
       └─ omissions or regressions found on the way:
            cup-epic-update → adds the difference to the epic's criteria, and specs if needed
```

Humans invoked skills, made review judgments, and merged. Everything else was
done by the skills. No skill merged. Human comments on a pull request were
handled directly; once the human was satisfied, `cup-review-loop` ran once.

## 4. Pull requests in the trial

Branches were `<type>/<description>`, without ticket keys. Types were cut by
which CI runs, not by who reviews.

| Type | Contents | Allowed diff |
|------|----------|--------------|
| `spec/design/<feature>` | requirements and design, with research and brief | Only `spec.json`, `requirements.md`, `design.md`, `research.md`, `brief.md` of that spec. No `tasks.md` |
| `spec/impl/<feature>` | `tasks.md` and the code | Not limited; the repository's CI and a tasks-completion check |
| `doc/<description>` | Developer docs, steering, and catching specs up with the implementation | Docs, architecture, runbooks, steering, specs, README/AGENTS/CLAUDE. May cover several specs |
| `adr/<slug>` | A decision record | `adr/` only |
| `chore/<description>` | Operational work | Not limited |
| `release/<version>` | Release preparation | Not limited |

Pull request bodies were reports of what the AI checked and what remained:
related issue, summary, **items to confirm** (decisions made without asking —
the choice, the alternatives, the reason — and what could not be confirmed),
not done, verification results, and changes. Human reviewers were asked to
look at least for ad-hoc fixes (such as disabling a lint rule on one line) and
for wrong premises.

## 5. Board and status in the trial

A GitHub Projects board had three views.

| View | Field | Values | Updated by |
|------|-------|--------|------------|
| spec | custom `Spec Status` | Ready → Design → Impl → Doc → Done | the skills |
| epic | standard `Status` | Backlog → Ready → In Progress → Done | GitHub automation and by hand |
| case | standard `Status` | same | GitHub automation and by hand |

Epics and cases used the standard field because GitHub's automation can only
update that one. Specs appeared on the board only when registered as
sub-issues of an epic. Because humans merged, every skill started by
recomputing `Spec Status` from the state of the spec's pull requests, and the
board stayed stale between a merge and the next skill run.

## 6. The trial's skills

Nine skills lived in the hub and were copied to every repository by a sync
script that overwrote them and could detect drift; `cup-e2e-test` was written
separately in each repository. Shared traits: check `gh` authentication and a
configuration file holding the board coordinates (stop if missing, never fall
back to defaults); a "what not to do" section; on failure, stop, list what was
created, and do not roll back; end with "what to do next" using real numbers.

| Skill | What it did | Where it asked a human |
|-------|---------|------------------------|
| `cup-case-create` | Turns a rough description into a case. Asks until background and "solved" criteria are present, phrased as observable states. Removes solutions, and mentions them afterwards as candidates for the epic. Checks for duplicates | Missing information |
| `cup-epic-create` | Settles the scope of one epic from cases and creates the epic and its specs. Scans related cases; decides between "an existing epic covers it", "no epic needed", "one epic", or "split"; proposes 2–3 approaches with one recommended and checks feasibility with a subagent; splits into one spec per responsibility boundary and repository; registers sub-issues and sets `Spec Status` | At least four times: which cases, which path, which approach, the split |
| `cup-epic-update` | Adds a found omission or regression to a running epic. Surveys the specs' actual state (documents, merged PR notes, open diffs, code); classifies the finding as regression / missing goal (→ criteria), another problem (→ new case), or implementation detail (→ spec design); decides whether a running spec absorbs it or a new spec is needed. Appends only | Undeterminable state, the classification, how to satisfy it |
| `cup-adr-create` | Records a decision only if a human chose among options explicitly, gave reasons, and the reasons generalize. Decisions the AI made alone are excluded, to keep records from drifting toward what is convenient for the AI | Missing reasons, title and slug |
| `cup-spec-design` | Writes the brief from the issue, runs cc-sdd's init → requirements → gap validation → design → design validation, and opens the design PR. Design validation findings are shown, not used as a gate | The feature name (fixes branch and directory names) |
| `cup-spec-impl` | After the design PR is merged: branches first, runs task generation, the autonomous implementation loop, and implementation validation, and opens the impl PR. Stops on unchecked tasks or reported secrets; reports changes to docs instead of reverting them | Duplicate PRs, cc-sdd stops, leftover tasks |
| `cup-review-loop` | Requests Copilot review until no new findings and CI is green; triages findings (fix bugs, contract violations, least privilege, doc mismatches; decline preferences and misreadings with a reason; **ask a human about design changes**); opens collapsed findings; finalizes the PR body. Never cut off by round count. Never approves | Design change proposals, stopping |
| `cup-e2e-test` | Checks the implemented behavior in a real environment ([7](#7-end-to-end-verification-in-the-trial)) and comments the result on the impl PR | Approval of the test plan before running |
| `cup-doc-update` | Judges doc impact from a mapping of changes to docs, the real diff, and what impl reported; writes docs from the current code (the code wins over old docs); opens a doc PR or does nothing. Never writes runbooks or operation logs | Which docs to update |
| `cup-complete` | Marks the spec done and closes it with a note of what "done" meant; closes the epic when all specs are done; lists specs stuck at Doc | Whether to close each case |

## 7. End-to-end verification in the trial

`cup-e2e-test` ran after review and before merge, and checked the behavior of
what the spec implemented, together with related features, in a real
environment. Coverage was not the goal; what to check was derived from the
spec each time.

| Repository | Environment | Reason |
|------------|-------------|--------|
| API | a personal deployment | It deploys infrastructure, so the shared dev environment would interfere with others |
| CLI, SDK, Web UI | shared dev | Clients do not interfere; personal environments break when left alone |
| Runtime | shared dev | Its standard workloads did not run in personal environments. No `cup-e2e-test` existed for it |

Shared skeleton: confirm authentication and the target (on failure, ask a
human to log in and stop, never retry); build the checks from the spec and
**show them to a human before running**; prefer existing scripts; judge by
actual effects, not status codes, and wait for asynchronous work; clean up;
report and comment on the impl PR without editing its body. Per repository:
the API deployed to its personal environment after reviewing the infrastructure
diff and confirmed effects in cloud resources; the Web UI delegated browser
steps to an existing browser-verification skill; the SDK built and installed the
wheel instead of importing from the source tree; the CLI assembled
credentials in a temporary directory and judged by logs and stored objects.

Connection settings were one file per target (`.env.<target>`), selected per
command with `mise -E <target>`. There was no default target, and an
`env-check` task verified the selected file, the host, and the bucket names
before any command touched a target.

## 8. Release in the trial

Weekly, Wednesday morning, upstream first: API → CLI → SDK → Runtime →
Web UI. What to ship was settled on Tuesday, release preparation PRs
(changelog, versions, pinned upstream versions) were opened Tuesday afternoon,
and Wednesday merged them, tagged, and waited for each deployment before the
next. Repositories with nothing unreleased were skipped, urgent fixes did not
wait, and Fridays were avoided. Tags triggered verification, deployment, and
release notes; versions and changelogs were written by people. **Releases were
not tied to epics.**

## 9. Documentation and ADRs in the trial

Documents were placed by responsibility: `adr/` (reasons and trade-offs),
`architecture/` (structure, responsibilities, interfaces), `runbooks/`
(procedures and operation logs with concrete values), `docs/` (how the team
works). The flow covered developer documentation only; user documentation was
updated per product surface at release granularity.

ADRs about the method:

| ADR | What was decided | Reason |
|-----|----------|--------|
| Adopt the team template | Start from the internal template and record only differences | Records were scattered; building from scratch would reinvent the shared parts |
| Branch, PR, and issue conventions | Six branch types cut by CI, a branch name guard, diff scopes, the six-part PR body, `Refs` instead of `Closes`, no reviewer assignment, three issue types | A misnamed branch silently skips its checks; PRs and issues are not one-to-one; the team is small |
| ADR naming | `adr/<slug>.md` without numbers, three metadata lines, generated index | Numbers collide across parallel branches |
| Timeless documentation | No "planned", "currently", "not yet implemented"; only norms and facts | Such text becomes false the moment it is achieved, and nobody notices |
| Subagent models | Split by layer, not role: main on the top model, every subagent on a smaller one | A reviewer's independence comes from a fresh context and its own diff, not from a different model |
| Own checks no stricter than upstream | Checks added on top of the template follow the template's own practice | A stricter check conflicted with the upstream procedure and turned CI red every time |
| One env file per target | Described in [7](#7-end-to-end-verification-in-the-trial) | Rewriting one file loses settings and hides where a command points |
| Operational work is not a spec | Runbooks and operation logs, tracked through the epic's criteria. Marked provisional | Work without code does not fit design → impl → doc |
| The AI fills requirement gaps (proposed) | "80% that the AI moves on its own beats 100% with a human involved." Review findings are triaged into rebuttable / derivable from principles and requirements (fix) / missing requirement (add or not, by whether failure would be noticed and reverted) / important (ask a human only in confirm mode, off by default) | A review loop ran 24 rounds and 93 findings without converging; about half were contradictions between requirements and design that the AI could fix |
| Design and impl precision (proposed) | Design: simple models stated precisely (needed? stated only once?). Impl: how in code, what in tests, why in commits, why-not in comments | Designs kept absorbing implementation mechanics, producing duplication and contradictions |
| Principles for autonomous judgment (proposed) | Seven principles with a priority: safety of irreversible operations > YAGNI/KISS > DRY > least surprise | The AI decides more without asking and needs something to rely on |
| Record assumed requirements (proposed) | Specs carry an operations profile and numbered assumed requirements (assumption, basis, impact if wrong, how to overturn), referenced from the design | What the AI decided without asking was mixed into the design and could not be traced |
| Server contracts are not bent to current clients | A client we can fix is no reason for an unnatural API contract | Contracts, once published, are depended on |

The four proposed ADRs were not yet reflected in the skills by the end of the
period.

## 10. The trial's CI guard

A guard workflow, byte-identical in every repository and synced from the hub,
ran four checks: branch name (the prerequisite of all others), diff scope
(design, doc, adr), branch name ↔ spec name (one spec per PR), and tasks
completion (impl). A reusable-workflow version was built and withdrawn: it
ran with the caller's token, and pinned references went stale silently — the
same "silent skip" the guard existed to prevent.

## 11. Results of the trial

Counts exclude items marked as validation runs. Human decisions happened in
chat sessions and left no trace on GitHub, so some figures rely on what the AI
recorded. The split-off and catch-up counts come from manual sorting and are
approximate.

### 11.1 Volume and throughput

| | Count | Notes |
|---|---|---|
| Cases | 69 | 7 closed. 25 targeted by an epic; the rest were backlog |
| Epics | 14 | 10 closed. **7 had one spec**; 5 spanned several repositories; at most 3 specs |
| Specs | 26 | 19 closed. API 15, Web UI 7, SDK 3, CLI 1, Runtime 0 |
| Specs closed per week | 2.4 on average, 6 at most | |
| Spec open → closed | median 3.2 days | 0.2–8.2 days |
| Epic open → closed | median 1.1 days | one-spec epics within a day; multi-spec epics 6–10 days |

| PR type | Merged | Open → merge (median / p75) | Commits after opening (median) | Changed lines (median) |
|---------|--------|-----------------------------|-------------------------------|------------------------|
| design | 22 | 3.0 h / 21 h | 5.5 (max 99) | 723 |
| impl | 21 (+1 open) | 2.8 h / 25 h | 2 | 1,594 |
| doc | 35 | 0.2 h / 2.9 h | 0 | 33 |
| adr | 14 | 0.3 h / 2.9 h | 1 | 59 |
| chore | 155 (9 closed unmerged) | 0.5 h / 1.5 h | 0 | 40 |
| release | 5 | 0.1 h | 0 | 28 |

A spec cost three PRs (design, impl, and usually doc). Later in the period,
design and impl PRs were often merged within about an hour.

### 11.2 Review

| PR type | Copilot reviews (median / max) | Copilot threads (median / max / total) |
|---------|--------------------------------|----------------------------------------|
| design | 5.5 / 26 | 6 / 68 / 258 |
| impl | 3 / 7 | 2 / 10 / 54 |

- Design PRs drew about five times the findings of impl PRs; design was the
  main subject of review.
- **There were no human review comments on GitHub.** Every comment was the
  AI replying from the operator's account. Humans judged in the chat session.
- Findings that Copilot folded away ("previously missed", summary-only) had
  to be answered in 70 comments on 24 PRs, and the review loop had to be
  changed to find them.
- The longest loop (26 reviews, 99 commits after opening) is the one behind
  the "80%" ADR.

### 11.3 Human decisions on design PRs

All 22 design PRs were read; their "items to confirm" held 207 items.

| Category | Items | Human decisions |
|----------|-------|-----------------|
| Contracts (behavior at boundaries, formats, division of work between repositories) | 87 (42%) | 24 |
| Operational properties (performance, migration, irreversibility, cost, security, environments) | 42 (20%) | 11 |
| Gaps with existing code | 18 (9%) | **0** |
| Internal design | 38 (18%) | 5 |
| Other (whether to write an ADR, where docs go, the CI guard, copying the brief) | 22 (11%) | none on direction |

- 16 of 22 design PRs (73%) had a human decision on direction.
- About 7 of the 40 decisions overturned the AI's choice; the rest were the
  human picking among options the AI offered.
- The PR whose spec already had an operations profile decided most
  operational items itself as assumed requirements, with one human decision.
- Some decisions did not come from the list at all: a mechanism the AI
  planned to remove was moved into configuration instead; a design review
  found that one repository's output lacked a byte-order mark the other
  expected, which became work in the other repository; a retention question
  was split off into its own case.
- Estimate by the analyzing agent: contracts and an operations profile fixed
  at the epic would have avoided 40–50% of the decisions (range 30–60%) —
  about 10 of the 24 contract decisions (division of work and externally
  visible shape) and 7–8 of the 11 operational ones. The remaining contract
  decisions were fine semantics that appeared only when writing the design.

### 11.4 Specs following the implementation

- 8 of 22 impl PRs changed `requirements.md` or `design.md`; one added a
  requirement after its e2e run.
- 8 of 15 spec-related doc PRs changed specs; three were named "catch-up".

### 11.5 Epic updates and split-offs

- `cup-epic-update` was used on 3 of 14 epics, 7 times. Only once was a spec
  added afterwards (a regression found while designing another repository's
  spec). In another epic all three updates were the human changing goals or
  direction, not regressions.
- About 20 of some 47 cases raised during the period cite running work (a
  spec, PR, or e2e run) as their source. e2e runs were a frequent source, and
  three cases from one e2e run directly became two epics.
- More than 10 cases were about the flow itself.

### 11.6 End-to-end verification

- 20 of 21 merged impl PRs have an e2e result comment; the missing one is the
  first impl PR. 8 have follow-ups or re-runs.
- A typical comment: environment and verdict, deployment (infrastructure diff
  checked for replacements), a table of what was checked, what was not
  checked, problems found, cleanup. 1,000–3,600 characters.
- e2e found real defects (a byte-order mark leaking into column names) and
  produced new requirements. Some runs needed a human first, for example to
  deploy another repository's `main` to the shared environment.

### 11.7 The flow itself

- Of 166 chore PRs, 73 changed skills and 42 changed CI or the guard, often
  the same change copied to five or six repositories. All 9 PRs closed
  unmerged were such syncs. There were no real reverts.
- Of 16 ADRs written in the period, about 6 came from product work; the rest
  were about the flow.
- Two bug fixes went through chore PRs, because there was no path for a fix
  that is not a spec.
- **Releases lagged behind completion.** The API's last tag was 10-09; seven impl
  PRs merged after it were in no release by the end of the period.

### 11.8 What the skills themselves showed

- **Duplication.** Status recomputation and the four-step board update were
  copied into five skills; the e2e skeleton into four; PR body rules into the
  docs and an ADR. Skills referred to each other by step number.
- **GitHub specifics.** Sub-issue registration was what put a spec on the
  board; Projects v2 ID lookups, fields `gh` does not return, and Copilot's
  behaviors (bot login names, a comment that starts a coding agent, folded
  findings, a 20,000-line limit) took most of the text. The reviewer was fixed
  to Copilot.
- **Stored status.** Status was stored on the board and recomputed from PRs
  at every start — stored twice, although it could be derived.
- **Hard-coded names and paths.** The hub repository name, sibling-directory
  layouts, and the sync script's name (which differed between documents).
- **Asking mid-run.** Four or more questions in `cup-epic-create`, the feature
  name in `cup-spec-design`, test plan approval in every e2e skill, design
  changes in the review loop. The proposed ADRs pointed the other way, but
  the skills had not followed.
- **Length of the human path.** Per spec: up to three PRs, three review loops,
  three merges, and a skill invocation by a human at every step. "What to do
  next" was printed, but "when to start is the human's call; do not prompt"
  left progress to the human's memory.
- **No home** for operational work, for fixes that are not specs, or for
  work humans implemented themselves.

## 12. What Cupola takes from the trial

| Finding | In Cupola |
|---------|-----------|
| case / epic / spec as question / answer / unit of execution; humans close cases | Kept ([2.3](design.md#23-work-items)); closing a case is G5 |
| Half of the epics had one spec | An epic with one spec is treated as that spec ([2.13](design.md#213-branches-and-release)) |
| 73% of design PRs needed a human decision, mostly on contracts and operations | Epics hold use cases, interactions, examples, requirements, and per-component contracts, agreed at G1 ([2.4](design.md#24-epics)); an operations profile in steering ([6.1](design.md#61-operations-profile)) |
| Most decisions were confirmations; gaps with existing code needed none | Recommended options are adopted as assumptions and reported; only contract changes, the meaning of requirements, unacceptable failures, and missing operational facts become G2 cards ([2.8](design.md#28-deciding-without-asking)) |
| No human comments on GitHub; judgments happened in chat | Humans judge at gates, from what the AI wrote for them: decision cards at G2, and the first section of the change at G1 and G3. There is no review thread to answer. A spec is one change ([2.2](design.md#22-gates), [2.5](design.md#25-changes)) |
| Three PRs and three merges per spec; specs caught up with code afterwards | One change per spec carrying design, code, catalog, and docs; specs follow the implementation within their contract ([2.6](design.md#26-specs-follow-the-implementation--within-their-contract)) |
| Skills asked mid-run; progress depended on the human's memory | Humans judge only at gates G1–G5 and otherwise only start work; execution skills never ask; every report says where things stand and what comes next; `cupola-next` ([7.2](design.md#72-cupola-next), [7.3](design.md#73-reports)) |
| A 26-round review loop; design changes asked mid-loop | A round budget, oscillation detection, and direction-changing findings escalated instead of fixed ([2.8](design.md#28-deciding-without-asking)) |
| `cup-epic-update` mixed four jobs | Split into `cupola-intake`, `cupola-epic-revise`, and `cupola-fix` ([7.1](design.md#71-skill-list)) |
| Many split-off cases | Problems found during work are fixed, provisionally fixed, or split off by default ([2.10](design.md#210-problems-found-during-work)) |
| Fixes outside specs had no path | `cupola-fix`, with `fix` changes to `main` for released behavior ([2.5](design.md#25-changes), [2.13](design.md#213-branches-and-release)) |
| Releases were weekly per repository and lagged behind epics | `main` is deployed and the epic is the release unit ([2.13](design.md#213-branches-and-release)) |
| e2e was consistent and valuable, but each repository wrote its own skill | A distributed `cupola-e2e-test` and a per-component profile built by `cupola-e2e-setup` ([6.2](design.md#62-end-to-end-verification)) |
| Status stored on the board and recomputed | Status is derived; a board is only a display ([4.1](design.md#41-status)) |
| GitHub specifics and hard-coded names filled the skills | Code host, tracker, and spec engine behind CLI adapters; names from configuration ([4](design.md#4-code-host-tracker-and-state)) |
| A byte-identical CI guard synced to every repository | Branch names and diff scopes are internal; `cupola check` before opening; no CI guard ([2.5](design.md#25-changes)) |
| Copied skills and sync scripts | `cupola update` installs and updates skills ([8](design.md#8-package-and-cli)) |
| Hard-coded hub and sibling layouts | Components mapped to repositories and paths in configuration ([3](design.md#3-components-and-repositories)) |
| ADRs only for decisions a human made with generalizable reasons | Kept; `cupola-adr` never asks for the reasons ([7.1](design.md#71-skill-list)) |
| Assumed requirements and an operations profile (proposed ADR) | Assumptions adopted in specs and reported at G3 ([2.8](design.md#28-deciding-without-asking)), an operations profile in steering ([6.1](design.md#61-operations-profile)), and catalog entries whose origin is *assumed* ([2.7](design.md#27-behavior-catalog)) |
