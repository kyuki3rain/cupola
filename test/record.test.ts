import { describe, expect, it } from "vitest";
import {
  type Card,
  createFromNoGos,
  createRecord,
  next,
  type Outcome,
  parseOutcome,
  parseRecord,
  pendingNoGos,
  type Record,
  RecordError,
  recordOutcome,
  serializeRecord,
  takeOverNames,
} from "../src/record.js";

const runner = {
  who: "ana@example.com",
  session: "s1",
  cli: "0.0.0",
  now: "2026-11-19T00:00:00.000Z",
};
const at = (now: string) => ({ ...runner, now });

function catalog(): Record {
  return createRecord(
    { kind: "catalog", id: "catalog-api-sharing", epic: null, component: "api" },
    5,
  );
}

function start(record: Record, by = runner) {
  const r = next(record, [], by);
  if (r.action.kind !== "phase") throw new Error("expected a phase");
  return r;
}

function outcome(phase: string, rest: Partial<Outcome> = {}): Outcome {
  return { phase, result: "done", note: "ok", ...rest };
}

const record = (r: Record, o: Outcome, cards: Card[] = []) =>
  recordOutcome(r, o, { ...runner, commit: "abc1234" }, cards);
const card = (n: number, rest: Partial<Card> = {}): Card => ({
  card: n,
  type: "decision",
  file: `${n}-q.md`,
  effect: null,
  answered: false,
  ...rest,
});
const states = (r: Record) => r.phases.map((p) => `${p.name}:${p.state}`);

describe("createRecord", () => {
  it("lays out the catalog phases in method order", () => {
    expect(states(catalog())).toEqual([
      "survey-draft:pending",
      "tag-pin:pending",
      "mutation:pending",
      "review:pending",
    ]);
  });

  it("skips accept in full mode unless the spec is its epic's only spec", () => {
    const spec = { kind: "spec" as const, id: "s-api", epic: "s", component: "api" };
    expect(createRecord(spec, 5).phases.at(-1)).toEqual({ name: "accept", state: "skipped" });
    expect(createRecord({ ...spec, onlySpecOfEpic: true }, 5).phases.at(-1)?.state).toBe("pending");
  });

  it("maps fix specs to the fix phases", () => {
    const r = createRecord({ kind: "fix-spec", id: "e-api-fix-1", epic: "e", component: "api" }, 3);
    expect(r.work.mode).toBe("fix");
    expect(r.phases.map((p) => p.name)).toEqual([
      "reproduce",
      "impl",
      "summary",
      "review",
      "doc",
      "e2e",
    ]);
  });

  it("round-trips through JSON under the strict schema", () => {
    const r = catalog();
    expect(parseRecord(serializeRecord(r))).toEqual(r);
    expect(() => parseRecord(JSON.stringify({ ...r, extra: 1 }))).toThrow(RecordError);
  });
});

describe("next", () => {
  it("starts the first pending phase and takes the marker", () => {
    const { record: r, action } = start(catalog());
    expect(action).toEqual({
      kind: "phase",
      phase: "survey-draft",
      skill: "cupola-catalog-draft",
      restarted: false,
    });
    expect(r.active).toMatchObject({
      who: "ana@example.com",
      session: "s1",
      phase: "survey-draft",
    });
    expect(r.serial).toBe(1);
  });

  it("restarts an interrupted phase for the same session", () => {
    const { record: r } = start(catalog());
    const again = next(r, [], at("2026-11-19T01:00:00.000Z"));
    expect(again.action).toMatchObject({ phase: "survey-draft", restarted: true });
    expect(again.record.events.at(-1)?.what).toBe("restarted");
  });

  it("refuses a run held by another session unless its marker is named", () => {
    const { record: r } = start(catalog());
    const other = { ...runner, session: "s2", who: "kim@example.com" };
    expect(() => next(r, [], other)).toThrow(/--take-over/);
    const taken = next(r, [], { ...other, takeOver: r.active?.id as string });
    expect(taken.record.active?.session).toBe("s2");
    expect(taken.record.events.map((e) => e.what)).toEqual(["taken-over", "restarted"]);
  });

  it("takes over a marker named by its session, or by the epic's run's session its runner came from", () => {
    const epicRun = { ...runner, session: "cupola-e-1763629200-api" };
    const { record: r } = start(catalog(), epicRun);
    const other = { ...runner, session: "s2", who: "kim@example.com" };
    expect(() => next(r, [], { ...other, takeOver: "cupola-e-176362920" })).toThrow(/--take-over/);
    for (const takeOver of ["cupola-e-1763629200", "cupola-e-1763629200-api"]) {
      const taken = next(r, [], { ...other, takeOver });
      expect(taken.record.active?.session).toBe("s2");
      expect(taken.record.events[0]).toMatchObject({ what: "taken-over" });
    }
    expect(takeOverNames("m1", { id: "m1", session: "x" })).toBe(true);
    expect(takeOverNames(undefined, { id: "m1", session: "x" })).toBe(false);
  });

  it("stops at a decision while cards are unanswered, releasing the marker", () => {
    const { record: r } = start(catalog());
    const stopped = next(r, [card(2)], runner);
    expect(stopped.action).toEqual({
      kind: "stop",
      stopped: "decision",
      note: "cards waiting for a decision: 2",
    });
    expect(stopped.record.active).toBeNull();
  });

  it("stops at acceptance when every phase is done", () => {
    let r = catalog();
    for (const p of ["survey-draft", "tag-pin", "mutation", "review"]) {
      r = record(start(r).record, outcome(p)).record;
    }
    const end = next(r, [], runner);
    expect(end.action).toMatchObject({ kind: "stop", stopped: "acceptance" });
    expect(end.record.active).toBeNull();
  });
});

describe("recordOutcome", () => {
  it("marks a done phase with its commit and continues", () => {
    const { record: r, result } = record(start(catalog()).record, outcome("survey-draft"));
    expect(result).toEqual({ continue: true });
    expect(r.phases[0]).toMatchObject({ state: "done", commit: "abc1234", note: "ok" });
    expect(r.active).not.toBeNull();
  });

  it("rejects an outcome for a phase that is not running", () => {
    expect(() => record(start(catalog()).record, outcome("review"))).toThrow(
      /running phase is survey-draft/,
    );
  });

  it("rejects an outcome from a session that holds no run", () => {
    const r = start(catalog()).record;
    expect(() =>
      recordOutcome(r, outcome("survey-draft"), { ...runner, session: "s2", commit: "x" }),
    ).toThrow(/holds no active run/);
  });

  it("sends work back to an earlier phase and everything after it", () => {
    let r = record(start(catalog()).record, outcome("survey-draft")).record;
    r = record(start(r).record, outcome("tag-pin")).record;
    r = record(start(r).record, outcome("mutation", { result: "redo", redo: "tag-pin" })).record;
    expect(states(r)).toEqual([
      "survey-draft:done",
      "tag-pin:redo",
      "mutation:redo",
      "review:pending",
    ]);
    expect(start(r).action).toMatchObject({ phase: "tag-pin" });
  });

  it("refuses to redo a phase that comes later", () => {
    const r = start(catalog()).record;
    expect(() => record(r, outcome("survey-draft", { result: "redo", redo: "review" }))).toThrow(
      /comes after/,
    );
  });

  it("stops at a decision with cards and keeps the phase done", () => {
    const { record: r, result } = record(
      start(catalog()).record,
      outcome("survey-draft", { result: "cards", cards: ["1-q.md"] }),
      [card(1, { type: "looks-wrong" })],
    );
    expect(result).toMatchObject({ continue: false, stopped: "decision" });
    expect(r.phases[0]?.state).toBe("done");
    expect(r.active).toBeNull();
  });

  it("reads a record written when stops were numbered (G2, G3): the stop is derived, and named", () => {
    // A record never stores where its run stopped; one written before the gates had names, at a
    // decision or with every phase done, is read as it is and its stop comes out by name.
    const atCards = record(
      start(catalog()).record,
      outcome("survey-draft", { result: "cards", cards: ["1-q.md"] }),
      [card(1, { type: "looks-wrong" })],
    ).record;
    const written = serializeRecord(atCards);
    expect(written).not.toMatch(/"G[1-5]"|stopped/);
    const read = parseRecord(written);
    expect(next(read, [card(1, { type: "looks-wrong" })], runner).action).toMatchObject({
      stopped: "decision",
    });

    let done = catalog();
    for (const p of ["survey-draft", "tag-pin", "mutation", "review"]) {
      done = record(start(done).record, outcome(p)).record;
    }
    expect(next(parseRecord(serializeRecord(done)), [], runner).action).toMatchObject({
      stopped: "acceptance",
    });
  });

  it("runs a full spec's impl again once its cards are answered, but goes on after design", () => {
    const spec = createRecord(
      { kind: "spec", id: "shared-lists-api", epic: "shared-lists", component: "api" },
      5,
    );
    spec.phases[0] = { name: "acceptance", state: "done" };
    const atDesign = record(
      start(spec).record,
      outcome("design", { result: "cards", cards: ["1-q.md"] }),
      [card(1)],
    );
    expect(atDesign.result).toMatchObject({ continue: false, stopped: "decision" });
    expect(atDesign.record.phases[1]?.state).toBe("done");
    const answered = [card(1, { effect: "continue", answered: true })];
    const impl = next(atDesign.record, answered, runner);
    expect(impl.action).toMatchObject({ kind: "phase", phase: "impl" });
    const atImpl = record(impl.record, outcome("impl", { result: "cards", cards: ["2-q.md"] }), [
      ...answered,
      card(2),
    ]);
    expect(atImpl.result).toMatchObject({ continue: false, stopped: "decision" });
    expect(atImpl.record.phases[2]?.state).toBe("pending");
    const again = next(
      atImpl.record,
      [...answered, card(2, { effect: "continue", answered: true })],
      runner,
    );
    expect(again.action).toMatchObject({ kind: "phase", phase: "impl" });
  });

  it("puts a blocked phase back to pending, to resume later", () => {
    const { record: r, result } = record(
      start(catalog()).record,
      outcome("survey-draft", { result: "blocked", blocker: "usage limit; run again after 15:00" }),
    );
    expect(result).toEqual({
      continue: false,
      stopped: "blocked",
      note: "usage limit; run again after 15:00",
    });
    expect(r.phases[0]?.state).toBe("pending");
    expect(r.events.at(-1)).toMatchObject({ what: "blocked" });
  });

  it("keeps resources created outside the repository, updating them by id", () => {
    const stack = {
      kind: "aws:cloudformation-stack",
      id: "s1",
      where: "dev",
      credential: "dev-profile",
    };
    let r = record(
      start(catalog()).record,
      outcome("survey-draft", { outside: [{ ...stack, cleanup: "pending" }], drafts: ["x.md"] }),
    ).record;
    r = record(
      start(r).record,
      outcome("tag-pin", { outside: [{ ...stack, cleanup: "done" }] }),
    ).record;
    expect(r.outside).toEqual([{ ...stack, cleanup: "done", phase: "tag-pin" }]);
    expect(r.drafts).toEqual(["x.md"]);
  });
});

describe("parseOutcome", () => {
  it("requires the fields each result needs", () => {
    expect(() => parseOutcome(JSON.stringify({ phase: "a", result: "redo", note: "" }))).toThrow(
      /redo/,
    );
    expect(() => parseOutcome(JSON.stringify({ phase: "a", result: "blocked", note: "" }))).toThrow(
      /blocker/,
    );
  });

  it("rejects unknown keys", () => {
    expect(() =>
      parseOutcome(JSON.stringify({ phase: "a", result: "done", note: "", state: {} })),
    ).toThrow(/state/);
  });
});

describe("cards and answers", () => {
  it("saves a take-over even when the run then stops", () => {
    const { record: r } = start(catalog());
    const other = { ...runner, session: "s2", takeOver: r.active?.id as string };
    const stopped = next(r, [card(1)], other);
    expect(stopped.action).toMatchObject({ stopped: "decision" });
    expect(stopped.record.serial).toBe(r.serial + 1);
    expect(stopped.record.events.at(-1)?.what).toBe("taken-over");
  });

  it("does not run on after an answer that ends the run", () => {
    const answered = card(1, { type: "direction", effect: "abort", answered: true });
    expect(next(catalog(), [answered], runner).action).toMatchObject({
      kind: "stop",
      stopped: "blocked",
      note: expect.stringMatching(/card 1 chose abort/),
    });
    const kept = card(2, { type: "looks-wrong", effect: "keep-as-is", answered: true });
    expect(next(catalog(), [kept], runner).action).toMatchObject({ kind: "phase" });
  });

  it("rejects cards the outcome names but the run does not have", () => {
    const r = start(catalog()).record;
    expect(() =>
      record(r, outcome("survey-draft", { result: "cards", cards: ["9-x.md"] })),
    ).toThrow(/not in the run's cards/);
    const answered = card(1, { effect: "continue", answered: true });
    expect(() =>
      record(r, outcome("survey-draft", { result: "cards", cards: ["1-q.md"] }), [answered]),
    ).toThrow(/already answered/);
  });

  it("requires a stop-fix card for not-a-fix", () => {
    const fix = createRecord({ kind: "fix", id: "f", epic: null, component: "api" }, 3);
    const r = start(fix).record;
    const o = outcome("reproduce", { result: "not-a-fix", cards: ["1-q.md"] });
    expect(() => record(r, o, [card(1)])).toThrow(/stop-fix/);
    expect(record(r, o, [card(1, { type: "stop-fix" })]).result).toMatchObject({
      stopped: "not-a-fix",
    });
  });
});

describe("No-Gos, skips, and the review budget", () => {
  it("starts a new record from a No-Go, keeping the phases before it", () => {
    const fix = { kind: "fix" as const, id: "f", epic: null, component: "api" };
    const back = card(3, { type: "no-go", effect: "continue", answered: true, redo: "impl" });
    const r = createFromNoGos(fix, 3, [back], runner.now);
    expect(states(r)).toEqual([
      "reproduce:done",
      "impl:pending",
      "summary:pending",
      "review:pending",
      "doc:pending",
      "e2e:pending",
    ]);
    expect(r.started_from.card).toBe(3);
    expect(() => createFromNoGos(fix, 3, [{ ...back, redo: "design" }], runner.now)).toThrow(
      /redo/,
    );
  });

  it("skips later phases that do not apply", () => {
    const fix = createRecord({ kind: "fix", id: "f", epic: null, component: "api" }, 3);
    const r = record(start(fix).record, outcome("reproduce", { skip: ["doc", "e2e"] })).record;
    expect(states(r).slice(-2)).toEqual(["doc:skipped", "e2e:skipped"]);
    expect(() => record(start(r).record, outcome("impl", { skip: ["reproduce"] }))).toThrow(
      /cannot skip reproduce/,
    );
  });

  it("stops sending work back from review once the round budget is spent", () => {
    let r = createRecord({ kind: "catalog", id: "c", epic: null, component: "api" }, 1);
    for (const p of ["survey-draft", "tag-pin", "mutation"])
      r = record(start(r).record, outcome(p)).record;
    r = record(start(r).record, outcome("review", { result: "redo", redo: "tag-pin" })).record;
    expect(r.review).toEqual({ rounds: 1, max: 1 });
    expect(r.events.at(-1)?.what).toBe("review-budget-spent");
    expect(next(r, [], runner).action).toMatchObject({ stopped: "acceptance" });
  });
});

describe("after review", () => {
  const fix = { kind: "fix" as const, id: "f", epic: null, component: "api" };
  const back = (n: number, redo: string) =>
    card(n, { type: "no-go", effect: "continue", answered: true, redo });

  it("redoes from the earliest phase any pending No-Go names", () => {
    const r = createFromNoGos(fix, 3, [back(2, "review"), back(10, "impl")], runner.now);
    expect(r.phases.find((p) => p.state === "pending")?.name).toBe("impl");
    expect(r.started_from.card).toBe(10);
    expect(r.events.at(-1)).toMatchObject({ what: "no-go", note: "card 2, card 10" });
  });

  it("counts only No-Gos newer than the record's start", () => {
    const r = createFromNoGos(fix, 3, [back(2, "impl")], runner.now);
    expect(pendingNoGos(r, [back(2, "impl")])).toEqual([]);
    expect(pendingNoGos(r, [back(2, "impl"), back(4, "review")]).map((c) => c.card)).toEqual([4]);
    expect(pendingNoGos(undefined, [back(2, "impl")]).map((c) => c.card)).toEqual([2]);
  });

  it("treats ending answers from before the record started as history", () => {
    const old = card(1, { type: "stop-fix", effect: "to-case", answered: true });
    const r = createFromNoGos(fix, 3, [back(2, "impl")], runner.now);
    expect(next(r, [old, back(2, "impl")], runner).action).toMatchObject({
      kind: "phase",
      phase: "impl",
    });
  });

  it("does not spend review rounds on a blocked review", () => {
    let r = catalog();
    for (const p of ["survey-draft", "tag-pin", "mutation"])
      r = record(start(r).record, outcome(p)).record;
    r = record(
      start(r).record,
      outcome("review", { result: "blocked", blocker: "usage limit" }),
    ).record;
    expect(r.review.rounds).toBe(0);
  });

  it("says at acceptance that the review budget was spent", () => {
    let r = createRecord({ kind: "catalog", id: "c", epic: null, component: "api" }, 1);
    for (const p of ["survey-draft", "tag-pin", "mutation"])
      r = record(start(r).record, outcome(p)).record;
    r = record(
      start(r).record,
      outcome("review", { result: "redo", redo: "tag-pin", note: "N+1 query" }),
    ).record;
    expect(next(r, [], runner).action).toMatchObject({
      stopped: "acceptance",
      note: expect.stringMatching(/review budget spent: .*N\+1 query/),
    });
  });

  it("keeps what the earlier run still owes across a No-Go", () => {
    const stack = { kind: "aws:stack", id: "s", where: "dev", credential: "dev" };
    let prev = createRecord(fix, 3);
    prev = record(
      start(prev).record,
      outcome("reproduce", {
        outside: [
          { ...stack, cleanup: "pending" },
          { ...stack, id: "gone", cleanup: "done" },
        ],
        drafts: ["d.md"],
      }),
    ).record;
    const r = createFromNoGos(fix, 3, [back(1, "impl")], runner.now, prev);
    expect(r.outside.map((o) => o.id)).toEqual(["s"]);
    expect(r.drafts).toEqual(["d.md"]);
    expect(r.events.at(-1)?.note).toContain(`after lineage ${prev.lineage}`);
  });
});
