import { describe, expect, it } from "vitest";
import { aboutKey, EVENT_KINDS, parseAboutKey, parseEvent } from "../../src/core/events.js";
import { ai, caseOf, ev, person, project, spec, work } from "./builders.js";

/** One valid event of every kind. */
const SAMPLES = [
  ev("case.opened", caseOf("c1"), { tracker: { adapter: "files", ref: "c1" }, from: "a person" }),
  ev("case.readied", caseOf("c1"), {}, person("alice")),
  ev("case.unreadied", caseOf("c1"), {}, person("alice")),
  ev("case.linked", caseOf("c1"), { work: "e1" }),
  ev("work.held", work("e1"), {}, person("alice")),
  ev("case.unlinked", caseOf("c1"), { work: "e1" }),
  ev("case.resolved", caseOf("c1"), { outcome: "met", reason: "seen" }),
  ev("work.created", work("o1"), {
    work: "o1",
    workKind: "operation",
    component: "api",
    from: "e1",
    cases: ["c1"],
    runbook: "rb",
    params: { tenant: "t1" },
  }),
  ev("spec.mode-raised", spec("e1", "s1"), { reason: "harder than thought" }),
  ev("spec.dropped", spec("e1", "s1"), { reason: "the epic was rethought" }),
  ev("phase.started", spec("e1", "s1"), { phase: "design", session: "s1" }),
  ev("phase.finished", spec("e1", "s1"), {
    phase: "review",
    outcome: { kind: "redo", from: "build" },
    note: "n",
  }),
  ev("outside.created", work("e1"), { id: "o", what: "a bucket", cleanup: "delete it" }),
  ev("outside.cleaned", work("e1"), { outside: "o" }),
  ev("step.recorded", work("o1"), { step: "1", result: "ok", checks: ["x"], last: true }),
  ev("words.received", work("e1"), { id: "w1", text: "hello" }),
  ev("words.interpreted", work("e1"), {
    words: "w1",
    reading: { kind: "answer", message: "m", option: "a" },
  }),
  ev("message.opened", project, {
    id: "m",
    messageKind: "question",
    text: "?",
    blocking: false,
    options: [{ key: "a", label: "A" }],
  }),
  ev("choice.made", project, { message: "m", option: "a" }),
  ev("change.opened", work("e1"), { change: "p1", repo: "r", ref: "#1", gate: "G1" }),
  ev("change.merged", work("e1"), { change: "p1" }),
  ev("change.closed", work("e1"), { change: "p1" }),
  ev("lock.requested", project, { id: "l1", resource: "e2e" }),
  ev("lock.released", project, { request: "l1", reason: "gone" }),
];

describe("event schema", () => {
  it("accepts one event of every kind, and the samples cover all kinds", () => {
    expect(SAMPLES.map((e) => e.kind).sort()).toEqual([...EVENT_KINDS].sort());
    expect(EVENT_KINDS).toHaveLength(24);
    for (const e of SAMPLES) expect(parseEvent(JSON.parse(JSON.stringify(e)))).toEqual(e);
  });

  it("rejects an unknown kind, an unknown field, and a missing envelope part", () => {
    const e = ev("case.resolved", caseOf("c1"), { outcome: "met", reason: "r" });
    expect(() => parseEvent({ ...e, kind: "case.invented" })).toThrow();
    expect(() => parseEvent({ ...e, extra: 1 })).toThrow();
    const { by: _by, ...noBy } = e;
    expect(() => parseEvent(noBy)).toThrow();
    const { method: _m, ...noMethod } = e;
    expect(() => parseEvent(noMethod)).toThrow();
  });

  it("checks the payload of its kind", () => {
    const resolved = { ...ev("case.resolved", caseOf("c1")), outcome: "maybe", reason: "r" };
    expect(() => parseEvent(resolved)).toThrow();
    const redo = ev("phase.finished", work("e1"), { phase: "p", outcome: { kind: "redo" } });
    expect(() => parseEvent(redo)).toThrow();
  });

  it("takes a person or an AI session as author, a session or an adapter as route", () => {
    const e = ev("case.resolved", caseOf("c1"), { outcome: "met", reason: "r" });
    expect(parseEvent({ ...e, by: ai }).by).toEqual(ai);
    expect(
      parseEvent({ ...e, via: { kind: "adapter", adapter: "gh", hostId: "42" } }).via.kind,
    ).toBe("adapter");
    expect(() => parseEvent({ ...e, by: { kind: "ai", session: "s" } })).toThrow();
    expect(() => parseEvent({ ...e, at: "yesterday" })).toThrow();
  });

  it("names things by about keys that read back", () => {
    for (const a of [project, caseOf("c1"), work("e1"), spec("e1", "s1")])
      expect(parseAboutKey(aboutKey(a))).toEqual(a);
    expect(parseAboutKey("work:")).toBeUndefined();
    expect(parseAboutKey("nonsense")).toBeUndefined();
  });
});
