import type { Derived } from "./derive.js";
import { type About, aboutKey, type Event } from "./events.js";

/**
 * The phases of a spec, in the order the CLI gives (docs/model.md, "Spec":
 * light is a short design note, then build, verify, review). The order is
 * decided here, never by a runner's judgment.
 */

/** The skill every phase agent of a light spec runs, given the phase. */
export const LIGHT_SKILL = "cupola-light";
export const LIGHT_PHASES = ["note", "build", "verify", "review"] as const;
export type LightPhase = (typeof LIGHT_PHASES)[number];

/** Where a spec goes back to when its G2 is answered No-Go and the reason names no phase. */
export const REJECT_RESTART: LightPhase = "build";

export interface Progress {
  /** The next phase to run, as an index into the phases; the length of the list once all are done. */
  index: number;
  /** Why the work is being redone, from the redo or the No-Go that sent it back; cleared as the redo is passed. */
  redoReason?: string;
}

/**
 * Where a spec stands in its phases, from the log. A phase finished `done`
 * moves on, a `redo` goes back to the phase it names, and a gate answered
 * No-Go goes back to `REJECT_RESTART`. A blocked or unfinished phase leaves
 * it where it was, so it is run again once what blocked it is fixed. Choices
 * `derive` did not count (a message not open, a stranger) count here neither.
 */
export function progress(
  events: Event[],
  derived: Derived,
  about: Extract<About, { kind: "spec" }>,
  phases: readonly string[] = LIGHT_PHASES,
): Progress {
  const key = aboutKey(about);
  const refused = new Set(derived.rejected.map((r) => r.seq));
  const gateMessages = new Set<string>();
  /** The follow-ups to a No-Go that gave no reason: their answer names the phase to restart from. */
  const followUps = new Set<string>();
  let index = 0;
  let redoReason: string | undefined;
  /** The phase a redo went back to: the reason is for it, and is spent once it is done again. */
  let redoTarget = -1;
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
        index += 1;
      } else if (e.outcome.kind === "redo") {
        const from = phases.indexOf(e.outcome.from);
        if (from >= 0 && from <= index) {
          index = from;
          redoTarget = from;
          redoReason = e.note;
        }
      }
    } else if (
      e.kind === "choice.made" &&
      !refused.has(seq) &&
      gateMessages.has(e.message) &&
      e.option === "reject"
    ) {
      index = Math.max(0, phases.indexOf(REJECT_RESTART));
      redoTarget = index;
      redoReason = e.why;
    } else if (
      e.kind === "choice.made" &&
      !refused.has(seq) &&
      followUps.has(e.message) &&
      phases.includes(e.option)
    ) {
      // The author of the No-Go said where to restart, and what was wrong; a No-Go only goes back.
      index = Math.min(index, phases.indexOf(e.option));
      redoTarget = index;
      redoReason = e.why;
    }
  }
  return { index, ...(redoReason === undefined ? {} : { redoReason }) };
}
