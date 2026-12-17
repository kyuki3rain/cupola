import type { CaseState, Derived, WorkState } from "./derive.js";
import type { Event } from "./events.js";

/**
 * What a case stands at, derived from the log (docs/model.md, "Case"), and the one thing to do
 * next for it. Nothing here is stored: a case is open until a person judges it, and what it waits
 * for follows from its works.
 */
export type CasePhase =
  /** Open, and no person has decided it is to be worked on. */
  | "backlog"
  /** A person decided it is to be worked on, and no work serves it now. */
  | "ready"
  /** Some linked work has not ended. */
  | "in-progress"
  /** Every linked work has ended, one of them done: a person judges whether the need is met. */
  | "awaiting-resolution"
  | "resolved";

export interface CaseStep {
  case: string;
  phase: CasePhase;
  works: { id: string; kind: WorkState["kind"]; state: WorkState["state"] }[];
  /** Whose turn it is: a person's, the AI's (a ready case gets an epic drafted), or no one's. */
  who: "person" | "ai" | "none";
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
  if (fresh.some((id) => !ended(d.works[id]))) return "in-progress";
  // Work that was only stopped gave nothing to judge: the case waits for new work.
  if (fresh.some((id) => d.works[id]?.state === "done")) return "awaiting-resolution";
  return c.ready ? "ready" : "backlog";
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
    case "ready":
      return {
        ...base,
        who: "ai",
        do:
          c.outcome === "not-met"
            ? `Case ${c.id} was judged not met and no work serves it now: draft an epic for it`
            : `Case ${c.id} is ready and no work serves it: draft an epic for it`,
        skill: `cupola-epic ${c.id}`,
      };
    case "backlog":
      return {
        ...base,
        who: "none",
        do: `Case ${c.id} is in the backlog: a person marks it ready to have it worked on (the \`ready\` label, or \`cupola case ready ${c.id}\`), or withdraws it`,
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
