import type { OpenMessage } from "./derive.js";
import { type EpicDoc, type EpicSpec, hasEpicBranch } from "./epic-doc.js";
import { type About, aboutKey } from "./events.js";
import {
  acceptProgress,
  type Mode,
  modeOf,
  PHASES,
  progress,
  skillOf,
  type Worker,
  workerOf,
} from "./phases.js";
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
  /** The specs it depends on have not passed G2: it starts when they have. */
  | { kind: "depends"; on: string[] }
  /** Something blocking is open that is not the gate: a person's fix or answer is awaited. */
  | { kind: "blocked"; messages: OpenMessage[] }
  /** The spec's G2 is open: a person merges its change, or answers No-Go. */
  | { kind: "gate"; gate: OpenMessage }
  /** Every phase is done and the gate is not open yet: the run opens it. */
  | { kind: "open-gate" }
  | {
      kind: "phase";
      phase: string;
      mode: Mode;
      skill: string;
      /** The kind of agent that runs it. */
      worker: Worker;
      phases: readonly string[];
      redoReason?: string;
      /** The shared environments the phase's plan named: taken before it runs again. */
      needs?: string[];
      /** For a review: which round this is, from 1. */
      reviewRound?: number;
      /** The base was taken in at the gate: notes citing figures from before are refreshed. */
      baseMoved?: string;
    };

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
  const waitingOn = spec.depends_on.filter((d) => w.specs[d]?.state !== "done");
  if (waitingOn.length > 0) return { kind: "depends", on: waitingOn };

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
  const mode = modeOf(spec, w.specs[spec.id]?.raisedToFull);
  const p = progress(st.plain, st.derived, about, mode);
  const phase = PHASES[mode][p.index];
  if (!phase) return { kind: "open-gate" };
  return {
    kind: "phase",
    phase,
    mode,
    skill: skillOf(mode, phase),
    worker: workerOf(mode, phase),
    phases: PHASES[mode],
    ...(p.redoReason === undefined ? {} : { redoReason: p.redoReason }),
    ...(p.needs === undefined ? {} : { needs: p.needs }),
    ...(p.baseMoved === undefined ? {} : { baseMoved: p.baseMoved }),
    ...(phase === "review" && mode === "full" ? { reviewRound: (p.reviewRounds ?? 0) + 1 } : {}),
  };
}

/**
 * What a catalog needs next: like a spec, with no epic above it. Its one gate is G2, its work is its
 * own about, and it begins at once (it passes no G1).
 */
export function planCatalog(st: State, work: string): Plan {
  const w = st.derived.works[work];
  if (w?.kind !== "catalog") throw new Error(`there is no catalog ${work}`);
  const about: About = { kind: "work", id: work };
  if (w.state === "held") return { kind: "held" };
  if (w.state === "stopped") return { kind: "stopped" };
  if (w.state === "done") return { kind: "done" };
  const noGo = st.derived.unexplained.find((u) => aboutKey(u.about) === aboutKey(about));
  if (noGo) return { kind: "no-go", message: noGo.message };
  const own = st.derived.open.filter((m) => aboutKey(m.about) === aboutKey(about));
  const blocking = own.filter((m) => m.blocking && m.messageKind !== "gate");
  if (blocking.length > 0) return { kind: "blocked", messages: blocking };
  const gate = own.find((m) => m.messageKind === "gate" && m.gate === "G2");
  if (gate) return { kind: "gate", gate };
  const p = progress(st.plain, st.derived, about, "catalog");
  const phase = PHASES.catalog[p.index];
  if (!phase) return { kind: "open-gate" };
  return {
    kind: "phase",
    phase,
    mode: "catalog",
    skill: skillOf("catalog", phase),
    worker: workerOf("catalog", phase),
    phases: PHASES.catalog,
    ...(p.redoReason === undefined ? {} : { redoReason: p.redoReason }),
    ...(p.baseMoved === undefined ? {} : { baseMoved: p.baseMoved }),
    ...(phase === "review" ? { reviewRound: (p.reviewRounds ?? 0) + 1 } : {}),
  };
}

/**
 * What an epic with several specs needs once its specs are through G2: the accept phase (its goals
 * checked mechanically on the epic branch, every spec merged into it), then G3, which merges the epic's
 * branches into the default branch and is the release (docs/model.md, "Gates"). An epic with one
 * spec has no G3 (its spec's G2 is the release), and while specs are still going there is nothing
 * at the epic's level.
 */
export type EpicPlan =
  | { kind: "specs" }
  | { kind: "no-go"; message: string }
  | { kind: "blocked"; messages: OpenMessage[] }
  /** Every spec passed G2 and the epic's goals were not checked yet (or a spec was sent back since). */
  | { kind: "accept"; needs?: string[] }
  /** Every spec passed G2 and the goals are accepted; G3 is not open: the run opens it. */
  | { kind: "open-g3" }
  | { kind: "g3"; gate: OpenMessage }
  /** The last G3 was answered No-Go: the specs its reason names are redone (`run redo`). */
  | { kind: "g3-refused"; reason?: string };

export function planEpic(st: State, work: string, doc: EpicDoc): EpicPlan {
  const w = st.derived.works[work];
  if (w?.state !== "running" || !hasEpicBranch(doc)) return { kind: "specs" };
  if (!doc.specs.every((s) => w.specs[s.id]?.state === "done")) return { kind: "specs" };
  const noGo = st.derived.unexplained.find((u) => aboutKey(u.about) === `work:${work}`);
  if (noGo) return { kind: "no-go", message: noGo.message };
  const own = { kind: "work" as const, id: work };
  const blocking = st.derived.open.filter(
    (m) => m.blocking && m.messageKind !== "gate" && aboutKey(m.about) === aboutKey(own),
  );
  if (blocking.length > 0) return { kind: "blocked", messages: blocking };
  const gate = st.derived.open.find(
    (m) => m.messageKind === "gate" && m.gate === "G3" && aboutKey(m.about) === aboutKey(own),
  );
  if (gate) return { kind: "g3", gate };
  // The newest round of G3 decides whether it was refused.
  const prefix = `gate-${work}-g3-`;
  const last = st.derived.closedMessages
    .filter((m) => m.startsWith(prefix) && /^\d+$/.test(m.slice(prefix.length)))
    .sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)))
    .at(-1);
  const answer = last === undefined ? undefined : st.derived.answers[last];
  if (answer?.option === "reject") {
    // Once a spec was sent back after the refusal, the epic waits for it like for any spec.
    const at = st.plain.findLastIndex(
      (e) => e.kind === "choice.made" && e.message === last && e.option === "reject",
    );
    const redone = st.plain
      .slice(at + 1)
      .some(
        (e) =>
          e.kind === "phase.finished" &&
          e.outcome.kind === "redo" &&
          e.about.kind === "spec" &&
          e.about.work === work,
      );
    if (!redone) return { kind: "g3-refused", ...(answer.why ? { reason: answer.why } : {}) };
  }
  const accepted = acceptProgress(st.plain, work);
  if (!accepted.accepted)
    return { kind: "accept", ...(accepted.needs ? { needs: accepted.needs } : {}) };
  return { kind: "open-g3" };
}
