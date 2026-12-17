import { describe, expect, it } from "vitest";
import { casePhase, caseStep, workEvidence } from "../../src/core/case.js";
import { CaseDocError, criteriaOfText, parseCaseDoc } from "../../src/core/case-doc.js";
import { type CaseState, derive } from "../../src/core/derive.js";
import type { Event } from "../../src/core/events.js";
import { caseOf, ev, person, work } from "./builders.js";

const DOC = `---
kind: case
method: 1
id: lists-cannot-be-shared
title: "I can't share my list"
---

## Need

Ana wants Sam to see her list.

## Solved when

<!-- - C9 an example in a guidance comment is not a criterion -->
- C1 Sam sees the list once Ana shares it
- C2 Ana can tell who sees it
`;

describe("the case document", () => {
  it("reads the front matter and the ID-led criteria", () => {
    const doc = parseCaseDoc(DOC);
    expect(doc).toMatchObject({ id: "lists-cannot-be-shared", method: 1 });
    expect(doc.criteria.map((c) => c.id)).toEqual(["C1", "C2"]);
    expect(criteriaOfText(DOC)).toEqual(doc.criteria);
  });

  it.each([
    ["a leftover placeholder", DOC.replace("Sam sees", "{{x}} sees"), /placeholders/],
    ["no criteria", DOC.replace(/- C\d.*\n/g, ""), /no criteria/],
    ["no need", DOC.replace("## Need", "## Problem"), /## Need/],
    ["a repeated criterion", DOC.replace("C2", "C1"), /C1 is given twice/],
    ["an id that is a number", DOC.replace("lists-cannot-be-shared", "123"), /kebab-case/],
    ["another method", DOC.replace("method: 1", "method: 9"), /method must be/],
  ])("refuses %s", (_name, text, message) => {
    expect(() => parseCaseDoc(text)).toThrow(CaseDocError);
    expect(() => parseCaseDoc(text)).toThrow(message);
  });
});

const opened = ev("case.opened", caseOf("c1"), {
  tracker: { adapter: "files", ref: "r" },
  from: "x",
});
const created = (id: string, cases: string[] = ["c1"]) =>
  ev("work.created", work(id), {
    work: id,
    workKind: "operation",
    component: "api",
    from: "t",
    cases,
  });
/** An operation ends when its last step is recorded. */
const finish = (id: string) =>
  ev("step.recorded", work(id), { step: "P1", result: "ok", last: true });
const judge = (outcome: string, who = "alice") =>
  ev("case.resolved", caseOf("c1"), { outcome, reason: "why" }, person(who));

const d = (events: Event[], trusted = (_: string) => true) => derive(events, { trusted });
const c1 = (x: ReturnType<typeof d>) => x.cases.c1 as CaseState;

describe("where a case stands", () => {
  const ready = (who = "alice") => ev("case.readied", caseOf("c1"), {}, person(who));
  const unready = ev("case.unreadied", caseOf("c1"), {}, person("alice"));

  it("is in the backlog until a person makes it ready, and only then is the AI's to work on", () => {
    const x = d([opened]);
    expect(caseStep(x, c1(x))).toMatchObject({ phase: "backlog", who: "none" });
    expect(caseStep(x, c1(x)).skill).toBeUndefined();
    const r = d([opened, ready()]);
    expect(caseStep(r, c1(r))).toMatchObject({
      phase: "ready",
      who: "ai",
      skill: "cupola-epic c1",
    });
    const back = d([opened, ready(), unready]);
    expect(casePhase(back, c1(back))).toBe("backlog");
  });

  it("is made ready by a trusted person only, never by the AI", () => {
    const ai = d([opened, ev("case.readied", caseOf("c1"), {})]);
    expect(casePhase(ai, c1(ai))).toBe("backlog");
    expect(ai.rejected[0]?.reason).toMatch(/trusted person/);
    const mallory = d([opened, ready("mallory")], (p) => p === "alice");
    expect(casePhase(mallory, c1(mallory))).toBe("backlog");
  });

  it("goes back to ready when its works were only stopped or unlinked: there is nothing to judge", () => {
    const x = d([opened, ready(), created("o1")]);
    (x.works.o1 as { state: string }).state = "stopped";
    expect(casePhase(x, c1(x))).toBe("ready");
    const done = d([opened, ready(), created("o1"), created("o2"), finish("o2")]);
    (done.works.o1 as { state: string }).state = "stopped";
    expect(casePhase(done, c1(done))).toBe("awaiting-resolution");
    const unlinked = d([
      opened,
      ready(),
      created("o1"),
      ev("case.unlinked", caseOf("c1"), { work: "o1" }),
    ]);
    expect(casePhase(unlinked, c1(unlinked))).toBe("ready");
  });

  it("is in progress while a work runs, and awaits resolution when all its works ended", () => {
    const running = d([opened, created("o1"), created("o2")]);
    expect(caseStep(running, c1(running))).toMatchObject({ phase: "in-progress", who: "none" });
    const half = d([opened, created("o1"), created("o2"), finish("o1")]);
    expect(casePhase(half, c1(half))).toBe("in-progress");
    const all = d([opened, created("o1"), created("o2"), finish("o1"), finish("o2")]);
    expect(caseStep(all, c1(all))).toMatchObject({
      phase: "awaiting-resolution",
      who: "person",
      skill: "cupola-resolve c1",
    });
  });

  it("is linked later by an event, and unlinked", () => {
    const linked = d([opened, created("o1", []), ev("case.linked", caseOf("c1"), { work: "o1" })]);
    expect(c1(linked).works).toEqual(["o1"]);
    expect(linked.works.o1?.cases).toEqual(["c1"]);
    const unlinked = d([opened, created("o1"), ev("case.unlinked", caseOf("c1"), { work: "o1" })]);
    expect(c1(unlinked).works).toEqual([]);
  });

  it("resolves when a person says met, and nothing waits then", () => {
    const x = d([opened, created("o1"), finish("o1"), judge("met")]);
    expect(x.cases.c1).toMatchObject({ state: "resolved", outcome: "met" });
    expect(caseStep(x, c1(x)).phase).toBe("resolved");
  });

  it("stays open when judged not met, until work that was not judged ends", () => {
    const base = [opened, created("o1"), finish("o1"), judge("not-met")];
    const x = d(base);
    expect(x.cases.c1).toMatchObject({ state: "open", outcome: "not-met" });
    expect(caseStep(x, c1(x))).toMatchObject({ phase: "ready", skill: "cupola-epic c1" });
    const more = d([...base, created("o2")]);
    expect(casePhase(more, c1(more))).toBe("in-progress");
    const done = d([...base, created("o2"), finish("o2")]);
    expect(casePhase(done, c1(done))).toBe("awaiting-resolution");
    expect(d([...base, judge("withdrawn")]).cases.c1?.state).toBe("resolved");
  });
});

describe("events that do not count", () => {
  it("rejects a judgment by the AI, by someone not trusted, of a case that is not there, and twice", () => {
    const ai = ev("case.resolved", caseOf("c1"), { outcome: "met", reason: "r" });
    expect(d([opened, ai]).rejected[0]?.reason).toMatch(/trusted person/);
    expect(d([opened, ai]).cases.c1?.state).toBe("open");
    const mallory = d([opened, judge("met", "mallory")], (p) => p === "alice");
    expect(mallory.cases.c1?.state).toBe("open");
    expect(d([judge("met")]).rejected[0]?.reason).toMatch(/no such case/);
    const twice = d([opened, judge("met"), judge("not-met")]);
    expect(twice.rejected.map((r) => r.reason)).toEqual(["the case is resolved already"]);
    expect(twice.cases.c1?.outcome).toBe("met");
  });

  it("rejects a case opened twice and a link to a case that is not there", () => {
    expect(d([opened, opened]).rejected).toHaveLength(1);
    expect(d([ev("case.linked", caseOf("zz"), { work: "o1" })]).rejected[0]?.reason).toMatch(
      /no such case/,
    );
  });
});

describe("the evidence of a work", () => {
  it("is what its steps and choices recorded", () => {
    const events = [
      created("o1"),
      ev("step.recorded", work("o1"), { step: "P1", result: "ok", checks: ["rows match"] }),
      ev("step.recorded", work("o1"), { step: "P2", result: "ok", departure: "ran twice" }),
    ];
    expect(workEvidence(events, "o1")).toEqual([
      "step P1 ok [rows match]",
      "step P2 ok (departure: ran twice)",
    ]);
  });
});
