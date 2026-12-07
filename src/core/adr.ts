import type { Derived } from "./derive.js";
import { aboutKey, type Event } from "./events.js";

/**
 * The choices that call for an ADR (docs/model.md, Messages: an ADR is the reason recorded with an
 * answer that departs from the recommendation). Derived from the log whenever it is asked for;
 * nothing marks a choice as recorded in the log. An ADR says which message it records in its
 * `from` (`message <id>`), so "no ADR yet" is read from the records themselves, where the human
 * can see and merge them.
 */
export interface PendingAdr {
  message: string;
  /** What the message was about, as `status` writes it (`work:e1`, `spec:e1/s1`, `project`). */
  about: string;
  text: string;
  recommended: string;
  chosen: string;
  /** The options the message offered, so that the ADR can list those not chosen. */
  options: { key: string; label?: string }[];
  by: string;
  why: string;
}

/**
 * Counted answers that chose something other than the recommendation, with the reason, and that
 * `recorded` (the messages ADRs already name) does not cover. In the order the messages were asked.
 */
export function pendingAdrs(
  events: Event[],
  derived: Pick<Derived, "answers">,
  recorded: ReadonlySet<string>,
): PendingAdr[] {
  const out: PendingAdr[] = [];
  for (const e of events) {
    if (e.kind !== "message.opened" || e.recommendation === undefined) continue;
    const answer = derived.answers[e.id];
    if (!answer || answer.option === e.recommendation || recorded.has(e.id)) continue;
    // A departure always carries a reason (the rule the choice was checked against); with none,
    // nothing is recorded.
    if (answer.why === undefined || answer.why.trim() === "") continue;
    out.push({
      message: e.id,
      about: aboutKey(e.about),
      text: e.text,
      recommended: e.recommendation,
      chosen: answer.option,
      options: e.options.map((o) => ({ key: o.key, ...(o.label ? { label: o.label } : {}) })),
      by: answer.by.kind === "person" ? answer.by.id : "ai",
      why: answer.why,
    });
  }
  return out;
}
