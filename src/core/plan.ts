import type { OpenMessage } from "./derive.js";
import type { EpicSpec } from "./epic-doc.js";
import { type About, aboutKey } from "./events.js";
import { LIGHT_PHASES, type LightPhase, progress } from "./phases.js";
import type { State } from "./state.js";

/**
 * What a spec needs next, decided from the derived state alone. The CLI's
 * commands act on it (`run next` takes the lock and starts the phase, or
 * opens the gate), and `status` turns it into the next step to show. One
 * function, so that what is shown and what is done cannot differ.
 */
export type Plan =
  /** The epic's G1 is not passed: nothing of its specs begins. */
  | { kind: "g1"; gate?: OpenMessage }
  | { kind: "held" }
  | { kind: "stopped" }
  /** A No-Go gave no reason: its author is asked what was wrong and where to restart. */
  | { kind: "no-go"; message: string }
  | { kind: "done" }
  /** The spec's mode or delivery is not built yet. */
  | { kind: "unsupported"; reason: string }
  /** Something blocking is open that is not the gate: a person's fix or answer is awaited. */
  | { kind: "blocked"; messages: OpenMessage[] }
  /** The spec's G2 is open: a person merges its change, or answers No-Go. */
  | { kind: "gate"; gate: OpenMessage }
  /** Every phase is done and the gate is not open yet: the run opens it. */
  | { kind: "open-gate" }
  | { kind: "phase"; phase: LightPhase; redoReason?: string };

export function specAbout(work: string, spec: string): Extract<About, { kind: "spec" }> {
  return { kind: "spec", work, spec };
}

export function planSpec(st: State, work: string, spec: EpicSpec): Plan {
  const w = st.derived.works[work];
  if (!w) throw new Error(`there is no work ${work}`);
  const about = specAbout(work, spec.id);
  const gates = (gate: "G1" | "G2", where: About) =>
    st.derived.open.find(
      (m) => m.messageKind === "gate" && m.gate === gate && aboutKey(m.about) === aboutKey(where),
    );
  if (w.state === "before-g1") {
    const gate = gates("G1", { kind: "work", id: work });
    return { kind: "g1", ...(gate ? { gate } : {}) };
  }
  if (w.state === "held") return { kind: "held" };
  if (w.state === "stopped") return { kind: "stopped" };
  if (w.state === "done" || w.specs[spec.id]?.state === "done") return { kind: "done" };
  if (spec.mode !== "light")
    return { kind: "unsupported", reason: `${spec.mode} specs are not built yet` };
  if (spec.delivery !== "deploy")
    return { kind: "unsupported", reason: `delivery by ${spec.delivery} is not built yet` };

  const noGo = st.derived.unexplained.find((u) => aboutKey(u.about) === aboutKey(about));
  if (noGo) return { kind: "no-go", message: noGo.message };
  const gate = gates("G2", about);
  const blocking = st.derived.open.filter(
    (m) =>
      m.blocking &&
      m.messageKind !== "gate" &&
      // About this spec, or about the work as a whole; another spec's messages are its own.
      (aboutKey(m.about) === aboutKey(about) || aboutKey(m.about) === `work:${work}`),
  );
  if (blocking.length > 0) return { kind: "blocked", messages: blocking };
  if (gate) return { kind: "gate", gate };
  const p = progress(st.plain, st.derived, about);
  const phase = LIGHT_PHASES[p.index];
  if (!phase) return { kind: "open-gate" };
  return {
    kind: "phase",
    phase,
    ...(p.redoReason === undefined ? {} : { redoReason: p.redoReason }),
  };
}
