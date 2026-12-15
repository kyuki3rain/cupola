import type { Derived } from "./derive.js";
import { type About, aboutKey, type Event } from "./events.js";

/**
 * The phases of a spec, in the order the CLI gives (docs/model.md, "Spec"):
 * light is a short design note, then build, verify, review; full is the cc-sdd
 * route (acceptance tests, the behavior model, design, implementation) followed by the phases every
 * mode shares (mutation check, doc, review, e2e). The order is decided here,
 * never by a runner's judgment.
 */

export type Mode = "light" | "full" | "catalog";

/** The skill every phase agent of a light spec runs, given the phase. */
export const LIGHT_SKILL = "cupola-phase-light";
export const LIGHT_PHASES = ["note", "build", "verify", "review"] as const;
export type LightPhase = (typeof LIGHT_PHASES)[number];

export const FULL_PHASES = [
  "acceptance",
  "model",
  "design",
  "impl",
  "mutation",
  "doc",
  "review",
  "e2e",
] as const;
export type FullPhase = (typeof FULL_PHASES)[number];

/**
 * The phases of a catalog (docs/model.md, "catalog"): survey and draft the entries, tag the tests that
 * check them and pin the rest, check with mutations that the tests would catch a change, review. A
 * catalog has no spec and passes only G2.
 */
export const CATALOG_PHASES = ["draft", "pin", "mutation", "review"] as const;
export type CatalogPhase = (typeof CATALOG_PHASES)[number];

export const PHASES: Record<Mode, readonly string[]> = {
  light: LIGHT_PHASES,
  full: FULL_PHASES,
  catalog: CATALOG_PHASES,
};

/** The skill of the catalog's survey and pin phases; mutation and review are the shared ones. */
export const CATALOG_SKILL = "cupola-phase-catalog";

/** The skill of each phase of a full spec; the cc-sdd route is one skill taking the phase. */
const FULL_SKILLS: Record<FullPhase, string> = {
  acceptance: "cupola-phase-spec",
  model: "cupola-phase-model",
  design: "cupola-phase-spec",
  impl: "cupola-phase-spec",
  mutation: "cupola-phase-mutation",
  doc: "cupola-phase-doc",
  review: "cupola-phase-review",
  e2e: "cupola-phase-e2e",
};

export function skillOf(mode: Mode, phase: string): string {
  if (mode === "catalog")
    return phase === "mutation"
      ? "cupola-phase-mutation"
      : phase === "review"
        ? "cupola-phase-review"
        : CATALOG_SKILL;
  return mode === "light" ? LIGHT_SKILL : (FULL_SKILLS[phase as FullPhase] ?? "cupola-phase-spec");
}

/**
 * Phases that may need shared e2e environments: the plan names them, the outcome says
 * `needs-resource`, and `run next` takes them (docs/model.md, "Waiting and exclusive use").
 */
export const LOCKING_PHASES: readonly string[] = ["e2e"];
/** Phases a earlier phase may list as not applying (a project with no e2e environment for the component). */
export const SKIPPABLE: readonly string[] = ["e2e"];

/**
 * The kinds of agent a run starts (docs/guide.md, "Workers"), by who can tell whether its work is right:
 * `judge` — nothing mechanical can, so a wrong judgment flows downstream (goals into tests, designs,
 * reviews, the catalog's drafts); `builder` — tests tell, but the work needs the wide context of the code;
 * `operator` — the steps are set and their result is plain (a spec runner's loop, running the e2e checks).
 * Each is configured in `.cupola/config.json` (`workers`) and installed as an agent.
 */
export const WORKERS = ["judge", "builder", "operator"] as const;
export type Worker = (typeof WORKERS)[number];

const PHASE_WORKERS: Record<Mode, Record<string, Worker>> = {
  light: { note: "judge", build: "builder", verify: "builder", review: "judge" },
  full: {
    acceptance: "judge",
    model: "judge",
    design: "judge",
    impl: "builder",
    mutation: "builder",
    doc: "builder",
    review: "builder",
    e2e: "operator",
  },
  catalog: { draft: "judge", pin: "builder", mutation: "builder", review: "builder" },
};

/** The worker that runs a phase: given by the CLI with the phase, like its skill. */
export function workerOf(mode: Mode, phase: string): Worker {
  return PHASE_WORKERS[mode][phase] ?? "builder";
}

/** The epic's own phase, run once every spec passed G2 and before G3 opens. */
export const ACCEPT_PHASE = "accept";
export const ACCEPT_SKILL = "cupola-phase-accept";
export const ACCEPT_WORKER: Worker = "judge";

/** Where a spec goes back to when its G2 is answered No-Go and the reason names no phase. */
export const REJECT_RESTART: Record<Mode, string> = {
  light: "build",
  full: "impl",
  catalog: "pin",
};

/**
 * Where a spec goes back to when its base was taken in at its gate: the phase that runs its tests
 * again, so that what is verified is what will be merged (full: the mutation check runs the suite
 * and everything after it follows).
 */
export const BASE_MOVED_RESTART: Record<Mode, string> = {
  light: "verify",
  full: "mutation",
  catalog: "mutation",
};

/**
 * Review rounds a work gets. The last round sends its findings back like any other, and once they are
 * fixed the work goes on without another review: what is still found is fixed, not brought to a person.
 */
export const REVIEW_ROUNDS = 3;

/** The mode a spec runs in: what its epic says, or full once it was raised. */
export function modeOf(spec: { mode: Mode }, raisedToFull: boolean | undefined): Mode {
  return raisedToFull ? "full" : spec.mode;
}

export interface Progress {
  /** The next phase to run, as an index into the phases; the length of the list once all are done. */
  index: number;
  /** Why the work is being redone, from the redo or the No-Go that sent it back; cleared as the redo is passed. */
  redoReason?: string;
  /** The shared environments the phase's plan named, until the phase is recorded again. */
  needs?: string[];
  /**
   * Review rounds already run: the redos the review phase gave, since the last No-Go or base taken in.
   * Once they reach REVIEW_ROUNDS the review phase is passed over.
   */
  reviewRounds?: number;
  /**
   * Set once the spec's base was taken in at its gate: what the phases that follow are told, so that
   * notes citing test counts or other figures from before are refreshed.
   */
  baseMoved?: string;
}

/** What every phase after a base was taken in is told (the redo's own reason says why it ran again). */
export const BASE_MOVED_NOTICE =
  "The base moved after this spec's notes were written: refresh every note that cites test counts, file lists or other figures from before, so that the notes describe the code as it is now.";

/**
 * Where a spec stands in its phases, from the log. A phase finished `done`
 * moves on, a `redo` goes back to the phase it names, and a gate answered
 * No-Go goes back to its mode's restart phase. A blocked or unfinished phase
 * leaves it where it was, so it is run again once what blocked it is fixed.
 * Phases an earlier phase said do not apply are passed over. Choices
 * `derive` did not count (a message not open, a stranger) count here neither.
 */
export function progress(
  events: Event[],
  derived: Derived,
  /** A spec, or (for a catalog) the work itself. */
  about: About,
  mode: Mode = "light",
): Progress {
  const phases = PHASES[mode];
  const restart = Math.max(0, phases.indexOf(REJECT_RESTART[mode]));
  const key = aboutKey(about);
  const refused = new Set(derived.rejected.map((r) => r.seq));
  const gateMessages = new Set<string>();
  /** The follow-ups to a No-Go that gave no reason: their answer names the phase to restart from. */
  const followUps = new Set<string>();
  let index = 0;
  let redoReason: string | undefined;
  /** The phase a redo went back to: the reason is for it, and is spent once it is done again. */
  let redoTarget = -1;
  let needs: string[] | undefined;
  let reviewRounds = 0;
  let baseMoved: string | undefined;
  /** What each phase said does not apply: spent when that phase is done again (it decides again). */
  const skips = new Map<string, string[]>();
  const passSkipped = () => {
    const skipped = new Set([...skips.values()].flat());
    if (reviewRounds >= REVIEW_ROUNDS) skipped.add("review");
    while (phases[index] !== undefined && skipped.has(phases[index] as string)) index += 1;
  };
  const sendBack = (to: number, reason: string | undefined) => {
    index = to;
    redoTarget = to;
    redoReason = reason;
    needs = undefined;
  };
  for (const [seq, e] of events.entries()) {
    if (e.kind === "message.opened" && e.messageKind === "gate" && aboutKey(e.about) === key)
      gateMessages.add(e.id);
    else if (
      e.kind === "message.opened" &&
      e.messageKind === "no-go-follow-up" &&
      aboutKey(e.about) === key
    )
      followUps.add(e.id);
    else if (e.kind === "phase.finished" && aboutKey(e.about) === key) {
      if (e.outcome.kind === "done" && e.phase === phases[index]) {
        if (index === redoTarget) {
          redoReason = undefined;
          redoTarget = -1;
        }
        skips.delete(e.phase);
        needs = undefined;
        index += 1;
        passSkipped();
      } else if (e.outcome.kind === "skipped" && phases.includes(e.phase)) {
        skips.set(e.phase, e.outcome.phases);
        passSkipped();
      } else if (e.outcome.kind === "needs-resource" && e.phase === phases[index]) {
        needs = e.outcome.resources;
      } else if (e.outcome.kind === "redo") {
        const from = phases.indexOf(e.outcome.from);
        if (from >= 0 && from <= index) {
          if (e.phase === "review") reviewRounds += 1;
          if (e.phase === "base") {
            baseMoved = BASE_MOVED_NOTICE;
            // What is merged now is new code: it is reviewed again, with rounds of its own.
            reviewRounds = 0;
          }
          // A redo always says why: the phase that runs again reads it.
          sendBack(
            from,
            e.note?.trim() ? e.note : `sent back by the ${e.phase} phase, which gave no note`,
          );
        }
      }
    } else if (
      e.kind === "choice.made" &&
      !refused.has(seq) &&
      gateMessages.has(e.message) &&
      e.option === "reject"
    ) {
      sendBack(restart, e.why);
      reviewRounds = 0;
    } else if (
      e.kind === "choice.made" &&
      !refused.has(seq) &&
      followUps.has(e.message) &&
      phases.includes(e.option)
    ) {
      // The author of the No-Go said where to restart, and what was wrong; a No-Go only goes back.
      sendBack(Math.min(index, phases.indexOf(e.option)), e.why);
      reviewRounds = 0;
    }
  }
  return {
    index,
    ...(redoReason === undefined ? {} : { redoReason }),
    ...(needs === undefined ? {} : { needs }),
    ...(reviewRounds > 0 ? { reviewRounds } : {}),
    ...(baseMoved === undefined ? {} : { baseMoved }),
  };
}

/**
 * Where the epic's own accept phase stands: done for the specs as they are now (no spec ran a
 * phase since), and the environments its plan named. A spec sent back, by this phase or by a
 * refused G3, makes it run again once the specs are through G2 again.
 */
export function acceptProgress(
  events: Event[],
  work: string,
): { accepted: boolean; needs?: string[]; redoReason?: string } {
  let accepted = false;
  let needs: string[] | undefined;
  let redoReason: string | undefined;
  for (const e of events) {
    if (e.kind !== "phase.finished") continue;
    if (e.about.kind === "spec" && e.about.work === work) {
      accepted = false;
      needs = undefined;
    } else if (e.about.kind === "work" && e.about.id === work && e.phase === "base") {
      // The default branch was taken in before G3 and brought catalog changes: checked again.
      accepted = false;
      needs = undefined;
      redoReason = e.note;
    } else if (e.about.kind === "work" && e.about.id === work && e.phase === ACCEPT_PHASE) {
      if (e.outcome.kind === "done") {
        accepted = true;
        needs = undefined;
        redoReason = undefined;
      } else if (e.outcome.kind === "needs-resource") needs = e.outcome.resources;
      else if (e.outcome.kind === "redo") needs = undefined;
    }
  }
  return {
    accepted,
    ...(needs === undefined ? {} : { needs }),
    ...(redoReason === undefined ? {} : { redoReason }),
  };
}
