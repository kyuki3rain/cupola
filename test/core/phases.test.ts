import { describe, expect, it } from "vitest";
import { derive } from "../../src/core/derive.js";
import { FULL_PHASES, LIGHT_PHASES, progress } from "../../src/core/phases.js";
import { choice, createEpic, ev, gateMessage, spec } from "./builders.js";

const about = { kind: "spec" as const, work: "e1", spec: "s1" };
const done = (phase: string) =>
  ev("phase.finished", spec("e1", "s1"), { phase, outcome: { kind: "done" } });
const redo = (phase: string, from: string, note?: string) =>
  ev("phase.finished", spec("e1", "s1"), {
    phase,
    outcome: { kind: "redo", from },
    ...(note ? { note } : {}),
  });

function at(events: ReturnType<typeof ev>[]) {
  const all = [createEpic("e1"), ...events];
  return progress(all, derive(all, { trusted: () => true }), about);
}

describe("where a spec stands in its phases", () => {
  it("starts at the note and follows the order", () => {
    expect(at([]).index).toBe(0);
    expect(at([done("note"), done("build")]).index).toBe(2);
    expect(at(LIGHT_PHASES.map(done)).index).toBe(LIGHT_PHASES.length);
  });

  it("ignores a phase finished out of order, a blocked phase, and one that was started but never finished", () => {
    expect(at([done("build")]).index).toBe(0);
    expect(
      at([
        done("note"),
        ev("phase.finished", spec("e1", "s1"), { phase: "build", outcome: { kind: "blocked" } }),
        ev("phase.started", spec("e1", "s1"), { phase: "build", session: "s" }),
      ]).index,
    ).toBe(1);
  });

  it("goes back on a redo, with its reason until the redone phase is done again", () => {
    const events = [
      done("note"),
      done("build"),
      done("verify"),
      redo("review", "build", "no header"),
    ];
    expect(at(events)).toEqual({ index: 1, redoReason: "no header", reviewRounds: 1 });
    expect(at([...events, done("build")])).toEqual({ index: 2, reviewRounds: 1 });
  });

  it("goes back to build when a gate is answered No-Go, and not for a choice that did not count", () => {
    const g = gateMessage("g", spec("e1", "s1"), "G2");
    const all = LIGHT_PHASES.map(done);
    expect(at([...all, g, choice("g", "reject", "alice", "wrong")])).toEqual({
      index: 1,
      redoReason: "wrong",
    });
    // Chosen on a message that is not open: not counted by derive, so not here.
    expect(
      at([
        ...all,
        g,
        choice("g", "reject", "alice", "wrong"),
        choice("g", "reject", "alice", "again"),
      ]).redoReason,
    ).toBe("wrong");
    expect(at([...all, g]).index).toBe(LIGHT_PHASES.length);
  });
});

describe("the phases of a full spec", () => {
  const full = (events: ReturnType<typeof ev>[]) => {
    const all = [createEpic("e1"), ...events];
    return progress(all, derive(all, { trusted: () => true }), about, "full");
  };
  const finished = (phase: string, outcome: Record<string, unknown>, note?: string) =>
    ev("phase.finished", spec("e1", "s1"), { phase, outcome, ...(note ? { note } : {}) });

  it("runs the cc-sdd route, then the shared phases, in this order", () => {
    expect(FULL_PHASES).toEqual([
      "acceptance",
      "model",
      "design",
      "impl",
      "mutation",
      "doc",
      "review",
      "e2e",
    ]);
    expect(full(FULL_PHASES.slice(0, 3).map(done)).index).toBe(3);
    expect(full(FULL_PHASES.map(done)).index).toBe(FULL_PHASES.length);
  });

  it("passes over a phase an earlier one said does not apply, until that phase decides again", () => {
    const skipped = [
      done("acceptance"),
      done("model"),
      done("design"),
      finished("design", { kind: "skipped", phases: ["e2e"] }),
    ];
    const through = FULL_PHASES.slice(3, 7).map(done);
    // Without e2e the spec is through after its review.
    expect(full([...skipped, ...through]).index).toBe(FULL_PHASES.length);
    // Back to design: its next run decides again, and e2e counts once more.
    const back = [
      ...skipped,
      ...through.slice(0, 2),
      finished("mutation", { kind: "redo", from: "design" }),
    ];
    expect(full(back).index).toBe(2);
    expect(full([...back, done("design"), ...FULL_PHASES.slice(3, 7).map(done)]).index).toBe(7);
  });

  it("goes back to impl on a No-Go, counts review rounds, and remembers the environments a plan named", () => {
    const g = gateMessage("g", spec("e1", "s1"), "G2");
    const all = FULL_PHASES.map(done);
    expect(full([...all, g, choice("g", "reject", "alice", "wrong")])).toEqual({
      index: 3,
      redoReason: "wrong",
    });
    const rounds = [
      ...FULL_PHASES.slice(0, 7).map(done),
      finished("review", { kind: "redo", from: "impl" }, "a finding"),
      ...FULL_PHASES.slice(3, 7).map(done),
      finished("review", { kind: "redo", from: "impl" }, "another"),
    ];
    expect(full(rounds)).toMatchObject({ index: 3, reviewRounds: 2, redoReason: "another" });
    // The last round's findings are fixed like any other, and the spec goes on to e2e without another review.
    const last = [
      ...rounds,
      ...FULL_PHASES.slice(3, 7).map(done),
      finished("review", { kind: "redo", from: "impl" }, "the last"),
    ];
    expect(full(last)).toMatchObject({ index: 3, reviewRounds: 3, redoReason: "the last" });
    expect(full([...last, ...FULL_PHASES.slice(3, 6).map(done)])).toMatchObject({
      index: 7,
      reviewRounds: 3,
    });
    // A base taken in sends the spec back to its tests; the rounds already used stay used.
    const based = [
      ...last,
      ...FULL_PHASES.slice(3, 6).map(done),
      done("e2e"),
      finished("base", { kind: "redo", from: "mutation" }, "the base moved"),
    ];
    expect(full([...based, done("mutation"), done("doc")]).index).toBe(7);
    const waiting = [
      ...FULL_PHASES.slice(0, 7).map(done),
      finished("e2e", { kind: "needs-resource", resources: ["api.staging"] }),
    ];
    expect(full(waiting)).toMatchObject({ index: 7, needs: ["api.staging"] });
    // Blocked afterwards keeps the plan; recorded done, it is spent.
    expect(full([...waiting, finished("e2e", { kind: "blocked" })]).needs).toEqual(["api.staging"]);
    expect(full([...waiting, done("e2e")]).needs).toBeUndefined();
  });
});
