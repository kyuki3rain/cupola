import { type Derived, type State, whoseTurn } from "./derive.js";
import { type About, aboutKey, parseAboutKey } from "./events.js";

/**
 * What `wait` can wait for: a small closed set of conditions over the derived
 * state, named in one place. A condition is `name` or `name:argument`; an
 * `<about>` is `project`, `case:<id>`, `work:<id>` or `spec:<work>/<spec>`.
 */
export const CONDITIONS = [
  ["turn:ai[:<about>]", "the AI's turn: nothing blocking is open, or words wait to be read"],
  ["turn:person[:<about>]", "a person's turn: some blocking message is open"],
  ["no-open-blocking[:<about>]", "no blocking message is open"],
  ["closed:<message>", "the message was answered, or closed by its gate, or ended with its work"],
  ["holds:<request>", "the request is the earliest unreleased one for its resource: you hold it"],
  ["free:<resource>", "nobody holds or waits for the resource"],
  [
    "state:<about>=<state>",
    "a work, spec, or case is in the state (before-g1, running, held, stopped, done; open, resolved)",
  ],
] as const;

export type Condition =
  | { kind: "turn"; who: "ai" | "person"; scope?: About }
  | { kind: "no-open-blocking"; scope?: About }
  | { kind: "closed"; message: string }
  | { kind: "holds"; request: string }
  | { kind: "free"; resource: string }
  | { kind: "state"; about: About; state: State | "open" | "resolved" };

const STATES = ["before-g1", "running", "held", "stopped", "done", "open", "resolved"];

function scopeOf(text: string | undefined): About | undefined {
  if (text === undefined || text === "") return undefined;
  const about = parseAboutKey(text);
  if (!about)
    throw new Error(`${text} is not an about (project, case:<id>, work:<id>, spec:<work>/<spec>)`);
  return about;
}

export function parseCondition(text: string): Condition {
  const colon = text.indexOf(":");
  const name = colon < 0 ? text : text.slice(0, colon);
  const arg = colon < 0 ? undefined : text.slice(colon + 1);
  const bad = () =>
    new Error(`unknown condition ${text}; one of: ${CONDITIONS.map(([c]) => c).join(", ")}`);
  const withScope = <T extends object>(base: T, scope: About | undefined) =>
    scope ? { ...base, scope } : base;
  switch (name) {
    case "turn": {
      const [who, ...rest] = (arg ?? "").split(":");
      if (who !== "ai" && who !== "person") throw bad();
      return withScope({ kind: "turn" as const, who }, scopeOf(rest.join(":")));
    }
    case "no-open-blocking":
      return withScope({ kind: "no-open-blocking" as const }, scopeOf(arg));
    case "closed":
      if (!arg) throw bad();
      return { kind: "closed", message: arg };
    case "holds":
      if (!arg) throw bad();
      return { kind: "holds", request: arg };
    case "free":
      if (!arg) throw bad();
      return { kind: "free", resource: arg };
    case "state": {
      const eq = (arg ?? "").lastIndexOf("=");
      const about = scopeOf(eq < 0 ? undefined : arg?.slice(0, eq));
      const state = arg?.slice(eq + 1) ?? "";
      if (!about || about.kind === "project" || !STATES.includes(state)) throw bad();
      return { kind: "state", about, state: state as State };
    }
    default:
      throw bad();
  }
}

/** Whether the condition holds in the derived state. */
export function holds(c: Condition, d: Derived): boolean {
  switch (c.kind) {
    case "turn": {
      const turn = whoseTurn(d, c.scope);
      return c.who === "ai" ? turn.ai : turn.persons.length > 0;
    }
    case "no-open-blocking":
      return whoseTurn(d, c.scope).persons.length === 0;
    case "closed":
      return d.closedMessages.includes(c.message);
    case "holds": {
      const r = d.requests[c.request];
      return r !== undefined && !r.released && d.locks[r.resource]?.holder.id === c.request;
    }
    case "free":
      return d.locks[c.resource] === undefined;
    case "state": {
      const a = c.about;
      if (a.kind === "work") return d.works[a.id]?.state === c.state;
      if (a.kind === "spec") return d.works[a.work]?.specs[a.spec]?.state === c.state;
      if (a.kind === "case") return d.cases[a.id]?.state === c.state;
      return false;
    }
  }
}

export { aboutKey };
