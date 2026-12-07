import { describe, expect, it } from "vitest";
import { derive } from "../../src/core/derive.js";
import { LIGHT_PHASES, progress } from "../../src/core/phases.js";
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
    expect(at(events)).toEqual({ index: 1, redoReason: "no header" });
    expect(at([...events, done("build")])).toEqual({ index: 2 });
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
