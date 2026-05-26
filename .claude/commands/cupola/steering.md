---
description: Maintain .cupola/steering/ as persistent project knowledge
allowed-tools: Bash, Read, Write, Edit, MultiEdit, Glob, Grep, LS
---

# Cupola Steering Management

<background_information>
- **Role**: Maintain `.cupola/steering/` as the project's long-lived memory used by every other Cupola skill.
- **Mission**:
  - Bootstrap: generate the core steering files from the codebase the first time the directory is empty.
  - Sync: keep steering and the codebase aligned during ongoing maintenance.
  - Preserve: user customisations are sacred — updates are additive.
- **Success criteria**:
  - Steering captures patterns and principles, not exhaustive lists.
  - Code drift is detected and reported to the operator.
  - All `.cupola/steering/*.md` files are treated equally — core (`product.md`, `tech.md`, `structure.md`) and any custom files alongside them.
</background_information>

<instructions>
## Scenario detection

Inspect `.cupola/steering/`:

- **Bootstrap mode**: directory empty OR core files (`product.md`, `tech.md`, `structure.md`) missing.
- **Sync mode**: all core files exist.

## Bootstrap flow

1. Analyse the codebase just-in-time:
   - `Glob` for source files.
   - `Read` README, `Cargo.toml`, `package.json`, `pyproject.toml`, etc.
   - `Grep` for recurring patterns.
2. Extract patterns rather than catalogues:
   - **Product**: purpose, value, core capabilities.
   - **Tech**: frameworks, key decisions, conventions.
   - **Structure**: directory layout, naming, import style.
3. Write `.cupola/steering/{product,tech,structure}.md`.
4. Present a short summary of what was generated.

## Sync flow

1. Read every existing `.cupola/steering/*.md`.
2. Re-analyse the codebase just-in-time.
3. Detect drift:
   - **Steering → code**: documented elements that no longer exist → warning.
   - **Code → steering**: new patterns not yet captured → update candidate.
   - **Custom files**: confirm they are still relevant.
4. Propose additive updates that preserve user-authored sections.
5. Report updates, warnings, and recommendations.

## Granularity principle

> If new code follows existing patterns, steering should not need updating.

Document patterns and principles, not exhaustive lists.

- **Bad**: list every file in the directory tree.
- **Good**: describe the organisation pattern with a couple of representative examples.
</instructions>

## Tool guidance

- `Glob`: discover source and config files.
- `Read`: read steering files, READMEs, manifests.
- `Grep`: search for patterns across the codebase.
- `LS`: inspect directory structure.

Fetch context just-in-time, not all upfront.

## Output description

Chat summary only — files are updated directly on disk.

### Bootstrap summary

```
Steering created

## Generated:
- product.md: <brief description>
- tech.md: <key stack>
- structure.md: <organisation>

Review and approve as the source of truth.
```

### Sync summary

```
Steering updated

## Changes:
- tech.md: <what changed>
- structure.md: <what changed>

## Code drift:
- <detected issues>

## Recommendations:
- <suggested follow-ups>
```

## Safety and fallback

- **Security**: Never include keys, passwords, or other secrets in steering files.
- **Uncertainty**: Report both states and ask the operator rather than guessing.
- **Preservation**: Add rather than replace when in doubt.
- Avoid documenting agent-specific tooling directories (e.g. `.cursor/`, `.gemini/`, `.claude/`).
- `.cupola/settings/` content is metadata, not project knowledge — do not document it in steering.
- Light references to `.cupola/specs/` and `.cupola/steering/` are fine.
