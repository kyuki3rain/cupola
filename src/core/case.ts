import type { CaseState, Derived, WorkState } from "./derive.js";
import type { Event } from "./events.js";

/**
 * What a case stands at, derived from the log (docs/model.md, "Case"), and the one thing to do
 * next for it. Nothing here is stored: a case is open until a person judges it, and what it waits
 * for follows from its works.
 */
export type CasePhase =
  /** Open and no work serves it (or the last judgment was "not met" and nothing new was linked). */
  | "no-work"
  /** Some linked work has not ended. */
  | "in-progress"
  /** Every linked work has ended: a person judges whether the need is met. */
  | "awaiting-resolution"
  | "resolved";

export interface CaseStep {
  case: string;
  phase: CasePhase;
  works: { id: string; kind: WorkState["kind"]; state: WorkState["state"] }[];
  /** Whose turn it is. */
  who: "person" | "none";
  do: string;
  skill?: string;
}

/** A work has ended when it was released or stopped: nothing more will come of it. */
const ended = (w: WorkState | undefined): boolean =>
  w !== undefined && (w.state === "done" || w.state === "stopped");

export function casePhase(d: Derived, c: CaseState): CasePhase {
  if (c.state === "resolved") return "resolved";
  // Work judged "not met" once is not judged again: only work linked after that counts.
  const fresh = c.works.filter((id) => !c.judged.includes(id));
  if (fresh.length === 0) return "no-work";
  return fresh.every((id) => ended(d.works[id])) ? "awaiting-resolution" : "in-progress";
}

export function caseStep(d: Derived, c: CaseState): CaseStep {
  const phase = casePhase(d, c);
  const works = c.works.flatMap((id) => {
    const w = d.works[id];
    return w ? [{ id, kind: w.kind, state: w.state }] : [];
  });
  const base = { case: c.id, phase, works };
  switch (phase) {
    case "resolved":
      return { ...base, who: "none", do: `Case ${c.id} is resolved (${c.outcome})` };
    case "in-progress":
      return {
        ...base,
        who: "none",
        do: `Case ${c.id} waits for its work: ${c.works.filter((w) => !ended(d.works[w]) && !c.judged.includes(w)).join(", ")}`,
      };
    case "awaiting-resolution":
      return {
        ...base,
        who: "person",
        do: `Every work of case ${c.id} has ended: judge whether the need is met`,
        skill: `cupola-resolve ${c.id}`,
      };
    case "no-work":
      return {
        ...base,
        who: "person",
        do:
          c.outcome === "not-met"
            ? `Case ${c.id} was judged not met and no work serves it now: have an epic made for it (cupola-epic ${c.id}), or judge it again (withdraw it)`
            : `Case ${c.id} has no work: have an epic made for it (cupola-epic ${c.id}), or, if it needs none, judge it`,
        skill: `cupola-epic ${c.id}`,
      };
  }
}

/** What each work of a case did, as lines a person can read when judging: its log as evidence. */
export function workEvidence(events: Event[], work: string): string[] {
  const out: string[] = [];
  const gates = new Map<string, string>();
  const mine = (e: Event) =>
    (e.about.kind === "work" && e.about.id === work) ||
    (e.about.kind === "spec" && e.about.work === work);
  for (const e of events.filter(mine)) {
    const where = e.about.kind === "spec" ? `${e.about.spec}: ` : "";
    switch (e.kind) {
      case "phase.finished":
        out.push(
          `${where}${e.phase} ${e.outcome.kind === "redo" ? `redo from ${e.outcome.from}` : e.outcome.kind}${e.note ? `: ${e.note}` : ""}`,
        );
        break;
      case "step.recorded":
        out.push(
          `step ${e.step} ${e.result}${e.departure ? ` (departure: ${e.departure})` : ""}${e.checks?.length ? ` [${e.checks.join("; ")}]` : ""}`,
        );
        break;
      case "change.opened":
        gates.set(e.change, e.gate);
        break;
      case "change.merged":
        out.push(`${where}${gates.get(e.change) ?? "a change"} merged`);
        break;
      case "choice.made":
        if (e.why)
          out.push(`${e.by.kind === "person" ? e.by.id : "ai"} chose ${e.option}: ${e.why}`);
        break;
      default:
        break;
    }
  }
  return out;
}
