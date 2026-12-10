import { type About, type By, type Event, METHOD } from "../../src/core/events.js";

export const ai: By = { kind: "ai", session: "s1", cli: "0.0.0" };
export const person = (id: string): By => ({ kind: "person", id });
export const work = (id: string): About => ({ kind: "work", id });
export const spec = (w: string, s: string): About => ({ kind: "spec", work: w, spec: s });
export const caseOf = (id: string): About => ({ kind: "case", id });
export const project: About = { kind: "project" };

let tick = 0;

/** An event with the envelope filled in; the payload says the rest. */
export function ev(
  kind: Event["kind"],
  about: About,
  payload: Record<string, unknown> = {},
  by: By = ai,
): Event {
  tick += 1;
  return {
    at: new Date(Date.UTC(2026, 11, 7, 0, 0, tick)).toISOString(),
    by,
    via: { kind: "session", session: "s1" },
    about,
    method: METHOD,
    kind,
    ...payload,
  } as Event;
}

export const createEpic = (id: string) =>
  ev("work.created", work(id), {
    work: id,
    workKind: "epic",
    component: "api",
    from: "test",
    cases: [],
  });

export const gateMessage = (id: string, about: About, gate: "G1" | "G2" | "G3") =>
  ev("message.opened", about, {
    id,
    messageKind: "gate",
    text: `gate ${gate}`,
    blocking: true,
    options: [{ key: "reject" }],
    gate,
  });

export const openChange = (change: string, about: About, gate: "G1" | "G2" | "G3") =>
  ev("change.opened", about, { change, repo: "r", ref: `#${change}`, gate });

export const merged = (change: string, about: About) => ev("change.merged", about, { change });

export const question = (id: string, about: About, extra: Record<string, unknown> = {}) =>
  ev("message.opened", about, {
    id,
    messageKind: "question",
    text: "which?",
    blocking: true,
    options: [{ key: "a" }, { key: "b" }],
    recommendation: "a",
    ...extra,
  });

export const choice = (
  message: string,
  option: string,
  who = "alice",
  why?: string,
  about: About = project,
) => ev("choice.made", about, { message, option, ...(why ? { why } : {}) }, person(who));

/** The hold, as the model has it: words, a confirmation, the confirm, then the hold question. */
export function hold(w: string, who = "alice", n = "1", recommendation?: string): Event[] {
  return [
    ev("words.received", work(w), { id: `w${n}`, text: "wait" }, person(who)),
    ev("words.interpreted", work(w), { words: `w${n}`, reading: { kind: "hold" } }),
    ev("message.opened", work(w), {
      id: `c${n}`,
      messageKind: "confirmation",
      text: "hold?",
      blocking: true,
      options: [{ key: "confirm" }, { key: "cancel" }],
      proposal: { kind: "hold" },
    }),
    choice(`c${n}`, "confirm", who),
    ev("message.opened", work(w), {
      id: `h${n}`,
      messageKind: "hold-question",
      text: "go on, rethink or stop?",
      blocking: true,
      addressee: who,
      options: [{ key: "go-on" }, { key: "rethink" }, { key: "stop" }],
      ...(recommendation ? { recommendation } : {}),
    }),
  ];
}
