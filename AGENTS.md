# AGENTS.md

Cupola 0.4 is a rebuild from scratch. The design lives outside this repository; [README.md](README.md)
describes what the CLI does.

## Rules

- Do not add organization names, repository names, internal URLs, or other details of any project
  Cupola is used in. Lessons from using it come back generalized.
- Keep the core small: commands do one thing for one stage. Helpers come later, as cases.
- State is computed from git and the host every time and never stored.
- Cases and the queue follow the mode (files in local mode; Issues and the board on GitHub).
  Reviews and what the AI writes always live on the epic's branch.
- Run TypeScript directly in development (`node src/cli.ts`); `npm run build` makes `dist/` for npm.
