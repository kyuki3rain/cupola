---
kind: principles
method: 1
---

<!--
Design principles the AI follows when it decides without asking. Project-owned; Cupola installs
these defaults once. Agents read this file whole: it is short on purpose.
Order is priority: when two principles conflict, the one listed first wins. Cite a principle by its ID.
-->

# Design principles

1. **fail-safe** — When something fails or is uncertain, leave data and users in a safe, recoverable state. Irreversible operations need an explicit requirement or a decision a person made.
2. **least-privilege** — Grant and request only the access a requirement needs; exposure is as declared in `operations.md`.
3. **foolproof** — Make the wrong use hard: validate at boundaries, reject what a contract does not allow, prefer defaults that cannot cause harm.
4. **yagni** — Build only what a requirement, a contract, or an unacceptable failure calls for.
5. **kiss** — Choose the simplest design that meets the requirements; state each model once and precisely.
6. **dry** — Keep one source for each fact; refer to it instead of restating it.
7. **least-surprise** — Behave the way users and developers of this system already expect; follow existing conventions in the code.

## Writing rules

- **timeless** — Documents state norms and facts; never "planned", "currently", or "not yet".
- **where-things-go** — Design: what and why. Code: how. Tests: what is expected. Commits: why this change. Comments: why not the obvious alternative.
