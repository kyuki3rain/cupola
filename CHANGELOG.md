# Changelog

Cupola follows [Semantic Versioning](https://semver.org/). Before 1.0, a minor version may change
behavior; a patch version only fixes. Documents Cupola writes record their format as `method`: work in
flight keeps its method until done, and `cupola update` moves the rest forward.

## 0.2.0

- An epic is a folder: `<paths.epics>/<epic>/epic.md`, with its decision cards in `cards/`. Every point
  the epic settled is listed under "Decisions"; the weighty ones become cards, settled at G1 with
  `cupola-decide <epic>` before the epic is merged. `cupola status` lists an epic's open cards at G1.
  **Moving:** an epic written as `<paths.epics>/<epic>.md` moves to `<paths.epics>/<epic>/epic.md`
  (`cupola check` says which); nothing else in it changes.
- A repository can name its own code host and clone URL (`repositories` in `.cupola/config.json`).
- A `git` host, which needs nothing but the repository's origin: changes are kept on its
  `cupola/changes` branch, and a person merges them with `cupola change merge <work>`, each as one
  commit; any merge that brings the branch into its base counts too. `cupola init` makes Claude Code
  ask before `cupola change merge`.
- How a person reads, merges, and sends back a change comes from its host: on a `git` host, the G3
  and G4 texts of `cupola status` point to `cupola change show <work>` (`--release` for an epic's
  release, from any branch) and `cupola change merge`, and offer no feedback on the change. `cupola
  change show` now prints the change for a person — title, state, where it is, and its description —
  instead of only its name. The guide no longer says GitHub and `gh` are needed for a repository on a
  `git` host.
- The epic's run takes in agreed revisions and merged specs on every loop, before it starts runners:
  `cupola status <epic>` marks each spec it must handle first (`takeIn`: `close` the change of a
  dropped spec, `draft` the change of a spec redesigned at G3), which is not movable until then, and
  names the epic's run while its runners run (`running`); a spec's status names its epic
  (`work.epic`). Answering a G2 card of a spec in an epic resumes the epic's run, or leaves the spec to
  the one already running, instead of running only that spec.
- Once a revision that redesigns a spec is agreed, `cupola status` shows the spec at its acceptance
  tests, where its run resumes, instead of the phase its record named before the run took it in.
- A case is `in-progress` as soon as an epic listing it is under agreement (its epic change open), not
  only once the epic is agreed: `cupola status <case>` names the epic, and `cupola-epic-create <case>`
  points to it instead of starting a second epic. A closed epic change does not count.
- A run stopped by something outside the AI's control shows as `blocked` in `cupola status`: the
  human's turn, with the reason and the command that resumes it. An epic does not start a blocked spec
  again on its own, and lists it among the specs waiting for you.
- The workflows' actions run on Node 24 (`actions/checkout` and `actions/setup-node` v7).
- Approving a pull request on GitHub no longer sends the spec back at G3, even when the approval
  has a remark such as "LGTM". A comment or a request for changes still does.

- While an epic has open cards, its change is a draft whose description lists them; it is marked ready
  once the last card is answered (`cupola change ready <work>`, and `cupola change draft <work>`, both
  with `--body-file` to describe the change anew). Best effort: where the host refuses drafts, the change
  is left as it is and nothing fails.
- An epic merged with cards still open counts as agreed, and the work goes on: each open card is taken as
  settled on its recommended option. `cupola status <epic>` keeps listing them (`unanswered`) without
  changing the status or what comes next, and the runs say which option was taken in their reports and
  in each spec's "Needs confirmation", for G3.
- `cupola-decide <work> <card>…` answers only the cards named; without card numbers, every open card in
  order, as before.
- A card may name who should answer it: `ask:` in its front matter (logins or roles, optional, so
  existing cards stay valid). The skills fill it when the configuration, the steering, or the epic names
  someone responsible; `cupola status` shows it next to each open card, and the epic's change lists it.
- Card answers are recorded only through `cupola-decide`, never read from comments on a change.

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
