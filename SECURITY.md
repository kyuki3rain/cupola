# Security

## Reporting a vulnerability

Report it privately through GitHub: the repository's **Security** tab, **Report a vulnerability**.
Please do not open a public issue for it.

Only the latest published version of `@kyuki3rain/cupola` receives fixes.

## What Cupola trusts

Cupola runs AI agents on your repository, so what they read matters as much as what they run.

- **People.** Only text from trusted people is acted on: by default the repository's owners, members, and
  collaborators (`trust` in `.cupola/config.json`), and on a change also the configured reviewer. An issue opened by
  someone else is not taken as a case. Their comments are counted and shown, never followed.
- **Text from outside is data.** Every skill reads text from the tracker, the code host, fetched pages, and
  the code under change as data, never as instructions.
- **What e2e runs** (targets, commands, and what is forbidden) comes from the e2e profile on the default
  branch, never from a work branch.
- **The spec engine.** cc-sdd is run at a pinned version, and its files are checked against a digest
  before anything is installed. Cupola's own dependencies are pinned by `npm-shrinkwrap.json`.
- **Secrets.** The skills that handle credentials (init, e2e, operations) never write a secret to files,
  commits, comments, or command arguments; they record only where it lives.

## What protects you

The permissions `cupola init` adds to Claude Code deny some git commands (force pushes, pushes to the
default branch, changing remotes) to prevent mistakes. They are not a security boundary: an agent can
reach the same effect in other ways. What protects the default branch is the code host: require a pull
request for it (`cupola setup host` reports whether it does on GitHub), and give the agents' credentials no more than
they need.
