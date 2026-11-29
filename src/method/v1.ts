/**
 * Method 1: the phase table of each mode. The order
 * of phases is decided here, never by a runner's judgment.
 */

export const METHOD = 1;

export type WorkKind = "spec" | "fix" | "fix-spec" | "catalog" | "epic";
export type Mode = "full" | "fix" | "catalog" | "epic";

export interface PhaseDef {
  name: string;
  /** The skill a phase agent runs for this phase. */
  skill: string;
  /**
   * The phase runs again once its cards are answered, instead of the run going
   * on after it: implementation resumes at its next unchecked task.
   */
  resumesAfterCards?: boolean;
  /**
   * The phase may need shared e2e environments: its plan names them, and
   * `run next` locks them before the checks run.
   */
  locks?: boolean;
}

const FULL: PhaseDef[] = [
  { name: "acceptance", skill: "cupola-spec-design" },
  { name: "design", skill: "cupola-spec-design" },
  { name: "impl", skill: "cupola-spec-impl", resumesAfterCards: true },
  { name: "summary", skill: "cupola-spec-impl" },
  { name: "mutation", skill: "cupola-spec-impl" },
  { name: "doc", skill: "cupola-doc" },
  { name: "review", skill: "cupola-review" },
  { name: "e2e", skill: "cupola-e2e-test", locks: true },
  { name: "accept", skill: "cupola-epic-accept" },
];

const FIX: PhaseDef[] = [
  { name: "reproduce", skill: "cupola-fix" },
  { name: "impl", skill: "cupola-fix" },
  { name: "summary", skill: "cupola-fix" },
  { name: "review", skill: "cupola-review" },
  { name: "doc", skill: "cupola-doc" },
  { name: "e2e", skill: "cupola-e2e-test", locks: true },
];

const CATALOG: PhaseDef[] = [
  { name: "survey-draft", skill: "cupola-catalog-draft" },
  { name: "tag-pin", skill: "cupola-catalog-draft" },
  { name: "mutation", skill: "cupola-catalog-draft" },
  { name: "review", skill: "cupola-review" },
];

const EPIC: PhaseDef[] = [
  { name: "accept", skill: "cupola-epic-accept", locks: true },
  { name: "open-release", skill: "cupola-epic-accept" },
];

export const PHASES: Record<Mode, readonly PhaseDef[]> = {
  full: FULL,
  fix: FIX,
  catalog: CATALOG,
  epic: EPIC,
};

export function modeOf(kind: WorkKind): Mode {
  switch (kind) {
    case "spec":
      return "full";
    case "fix":
    case "fix-spec":
      return "fix";
    case "catalog":
      return "catalog";
    case "epic":
      return "epic";
  }
}

export function phaseDef(mode: Mode, name: string): PhaseDef | undefined {
  return PHASES[mode].find((p) => p.name === name);
}
