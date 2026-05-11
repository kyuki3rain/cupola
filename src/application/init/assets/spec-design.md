---
description: Generate requirements, design, and tasks in a single pass for a Cupola-managed feature
allowed-tools: Bash, Glob, Grep, LS, Read, Write, Edit, MultiEdit, WebSearch, WebFetch
argument-hint: <spec-id>
---

# Spec Design (One-Pass)

<background_information>
- **Mission**: Translate a frozen tracker issue into a complete spec — requirements, design, and tasks — in a single command, ready for the implementation phase.
- **Inputs**: `.cupola/inputs/issue.md` (frozen issue title/body/labels) and `.cupola/specs/$1/spec.json` (language and metadata seeded by Cupola).
- **Success criteria**:
  - Comprehensive requirements in EARS format
  - Technical design with architecture, components, and interfaces
  - Actionable implementation tasks with proper sizing
  - All artifacts aligned with steering context (when present)
</background_information>

<instructions>
## Core task

Generate the complete specification for **$1** — `requirements.md`, `design.md`, `tasks.md` — in one pass without intermediate approvals.

## Execution steps

### Phase 1: Load context

- Read `.cupola/inputs/issue.md` (frozen tracker issue payload).
- Read `.cupola/specs/$1/spec.json` for the language hint and metadata.
- Read every file under `.cupola/steering/` if the directory exists. The steering files are the project's source of truth for product intent, tech stack, and structure.

### Phase 2: Generate requirements

Write `.cupola/specs/$1/requirements.md`:

- Group related functionality into requirement sections.
- Use EARS-style acceptance criteria ("WHEN <trigger> THE SYSTEM SHALL <response>").
- Use numeric requirement IDs (`Requirement 1`, `Requirement 2`, …) so design and tasks can reference them by ID.

### Phase 3: Discovery and design

Classify the work:

- **New feature** (greenfield) → broader discovery; use `WebSearch` / `WebFetch` for external references.
- **Extension** of an existing system → use `Grep` / `Glob` to map current code paths.
- **Simple addition** → minimal discovery.

Write `.cupola/specs/$1/design.md`:

- Architecture overview, components, interfaces, data shapes.
- Map every requirement ID to one or more design components.
- No implementation code in `design.md` — interfaces only.

### Phase 4: Generate tasks

Write `.cupola/specs/$1/tasks.md`:

- Map every requirement ID to at least one task (complete coverage is mandatory).
- Use natural language describing capabilities and outcomes, not file paths or function names.
- Keep depth at most two levels: major tasks plus sub-tasks sized at roughly 1–3 hours each.
- End each task block with `_Requirements: X.X, Y.Y_`.

### Phase 5: Update metadata

Update `.cupola/specs/$1/spec.json`:

- `phase: "tasks-generated"`
- `approvals.*.generated: true`
- `approvals.*.approved: true`
- `ready_for_implementation: true`
- Refresh `updated_at`.

## Critical constraints

- **EARS format**: All acceptance criteria follow EARS patterns.
- **Design focus**: Architecture and interfaces only — no implementation code in `design.md`.
- **Natural-language tasks**: Describe what to do, not the code structure.
- **Complete coverage**: Every requirement must map to a design component AND a task.
- **Numeric IDs**: Use `N.M`-style requirement IDs consistently across all artifacts.
- **Language**: Write all artifacts in the language specified in `spec.json`.
</instructions>

## Tool guidance

- **Read first**: Load all inputs (issue, spec.json, steering) before generation.
- **Research when uncertain**: Use `WebSearch` / `WebFetch` for external dependencies and best practices.
- **Analyze existing code**: Use `Grep` / `Glob` to find patterns and integration points.
- **Write in order**: requirements.md → design.md → tasks.md → spec.json.

## Output description

Provide a brief summary in the language specified in `spec.json`:

1. **Generated artifacts**: list of files created or updated.
2. **Requirements**: count and major areas.
3. **Design**: discovery type and key decisions.
4. **Tasks**: total task count, including any that can run in parallel.
5. **Next step**: `/cupola:spec-impl $1` to begin implementation.

## Safety and fallback

- **Missing issue payload**: Stop and report — Cupola is responsible for materialising `.cupola/inputs/issue.md`.
- **Steering directory empty**: Warn and continue with limited context.
- **Non-numeric requirement headings**: Stop and fix before writing design or tasks.
- **Incomplete coverage**: Report gaps and ask the operator to confirm before proceeding.
