import { aboutKey } from "./events.js";
import { planEpic } from "./plan.js";
import type { State } from "./state.js";

/**
 * What a running spec or epic is waiting for, in words, derived from the open gate messages and the
 * accept phase (nothing stored): `running` alone does not say whether anyone has to do something.
 * Keyed by the about (`spec:<work>/<spec>`, `work:<id>`); a thing with nothing special to wait
 * for has no entry and stays `running`.
 */
export function waitingLabels(st: State): Record<string, string> {
  const d = st.derived;
  const out: Record<string, string> = {};
  const gateOf = (about: string) =>
    d.open.find((m) => m.messageKind === "gate" && aboutKey(m.about) === about);
  for (const w of Object.values(d.works)) {
    if (w.kind !== "epic" || w.state !== "running") continue;
    const waitingSpecs: string[] = [];
    for (const s of Object.values(w.specs)) {
      if (s.state !== "running") continue;
      const g = gateOf(`spec:${w.id}/${s.id}`);
      if (!g) continue;
      out[`spec:${w.id}/${s.id}`] = `waiting at ${g.gate ?? "a gate"}`;
      waitingSpecs.push(s.id);
    }
    const doc = st.docs.get(w.id);
    const g3 = gateOf(`work:${w.id}`);
    if (g3?.gate === "G3") out[`work:${w.id}`] = "waiting at G3";
    else if (doc) {
      const plan = planEpic(st, w.id, doc);
      if (plan.kind === "accept") out[`work:${w.id}`] = "being checked as a whole before G3";
      else if (plan.kind === "open-g3")
        out[`work:${w.id}`] = "ready for G3, which the AI opens next";
      else if (plan.kind === "g3-refused")
        out[`work:${w.id}`] = "G3 was refused; the AI sends specs back";
    }
    if (out[`work:${w.id}`] === undefined && waitingSpecs.length > 0)
      out[`work:${w.id}`] = `waiting at G2 (${waitingSpecs.join(", ")})`;
  }
  return out;
}
