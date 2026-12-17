import { describe, expect, it } from "vitest";
import { parseCaseDoc } from "../../src/core/case-doc.js";
import { candidatesOf, catalogId, catalogSummary, parseDecisions } from "../../src/core/catalog.js";
import { catalogRequestsOf, catalogsLeft } from "../../src/core/catalog-locks.js";
import { candidateCase } from "../../src/core/cli-case.js";
import { derive } from "../../src/core/derive.js";
import { type EpicDoc, parseEpicDoc } from "../../src/core/epic-doc.js";
import { type Event, METHOD } from "../../src/core/events.js";
import { CATALOG_PHASES, progress, REJECT_RESTART, skillOf } from "../../src/core/phases.js";
import { planCatalog } from "../../src/core/plan.js";
import type { State } from "../../src/core/state.js";
import { stepsOf } from "../../src/core/steps.js";
import { choice, createEpic, ev, gateMessage, merged, openChange, work } from "./builders.js";

/** A catalog is a work that starts running, has no spec, and passes only G2. */

const create = (id = "api-catalog", component = "api") =>
  ev("work.created", work(id), {
    work: id,
    workKind: "catalog",
    component,
    from: "test",
    cases: [],
  });
const done = (phase: string, id = "api-catalog") =>
  ev("phase.finished", work(id), { phase, outcome: { kind: "done" } });

function state(events: Event[], docs: EpicDoc[] = []): State {
  const derived = derive(events, { trusted: () => true });
  return {
    events: [],
    plain: events,
    derived,
    docs: new Map(docs.map((d) => [d.id, d])),
    ingested: [],
  };
}

describe("the phases of a catalog", () => {
  it("run in the order draft, pin, mutation, review, with the shared skills for mutation and review", () => {
    let events: Event[] = [create()];
    const seen: [string, string][] = [];
    for (let i = 0; i < CATALOG_PHASES.length; i++) {
      const plan = planCatalog(state(events), "api-catalog");
      expect(plan.kind).toBe("phase");
      if (plan.kind !== "phase") return;
      seen.push([plan.phase, plan.skill]);
      events = [...events, done(plan.phase)];
    }
    expect(seen).toEqual([
      ["draft", "cupola-phase-catalog"],
      ["pin", "cupola-phase-catalog"],
      ["mutation", "cupola-phase-mutation"],
      ["review", "cupola-phase-review"],
    ]);
    expect(planCatalog(state(events), "api-catalog")).toEqual({ kind: "open-gate" });
    expect(skillOf("catalog", "draft")).toBe("cupola-phase-catalog");
  });

  it("opens only G2, and goes back to pin when it is answered No-Go", () => {
    const g2 = [
      create(),
      ...CATALOG_PHASES.map((p) => done(p)),
      gateMessage("gate-api-catalog-g2-1", work("api-catalog"), "G2"),
      openChange("c1", work("api-catalog"), "G2"),
    ];
    expect(planCatalog(state(g2), "api-catalog").kind).toBe("gate");
    const refused = [
      ...g2,
      choice("gate-api-catalog-g2-1", "reject", "alice", "too thin", work("api-catalog")),
    ];
    const plan = planCatalog(state(refused), "api-catalog");
    expect(plan).toMatchObject({
      kind: "phase",
      phase: REJECT_RESTART.catalog,
      redoReason: "too thin",
    });
    expect(REJECT_RESTART.catalog).toBe("pin");
  });

  it("is done once its G2 is merged, with no G1 before it", () => {
    const events = [
      create(),
      gateMessage("g", work("api-catalog"), "G2"),
      openChange("c1", work("api-catalog"), "G2"),
      merged("c1", work("api-catalog")),
    ];
    expect(state(events).derived.works["api-catalog"]?.state).toBe("done");
    expect(planCatalog(state(events), "api-catalog").kind).toBe("done");
  });

  it("counts the review rounds, and redo goes back to a catalog phase", () => {
    const all = [create(), done("draft"), done("pin"), done("mutation")];
    const events = [
      ...all,
      ev("phase.finished", work("api-catalog"), {
        phase: "review",
        outcome: { kind: "redo", from: "pin" },
        note: "an entry is vague",
      }),
    ];
    const d = derive(events, { trusted: () => true });
    expect(progress(events, d, { kind: "work", id: "api-catalog" }, "catalog")).toEqual({
      index: 1,
      redoReason: "an entry is vague",
      reviewRounds: 1,
    });
  });
});

describe("catalog requests left in a log by an earlier version", () => {
  const request = (id: string, about = work("api-catalog"), component = "api") =>
    ev("lock.requested", about, { id, resource: `catalog:${component}` });

  it("serves a catalog and a spec that changes the same catalog one after the other", () => {
    const events = [create(), createEpic("e1"), request("r-cat"), request("r-spec", work("e1"))];
    const l = derive(events, { trusted: () => true }).locks["catalog:api"];
    expect(l?.holder.id).toBe("r-cat");
    expect(l?.waiting.map((r) => r.id)).toEqual(["r-spec"]);
    // The next in line holds it once the first is released (the work ended).
    const after = derive(
      [...events, ev("lock.released", work("api-catalog"), { request: "r-cat" })],
      { trusted: () => true },
    );
    expect(after.locks["catalog:api"]?.holder.id).toBe("r-spec");
  });

  it("is per component: another component's catalog is not in the way", () => {
    const d = derive(
      [
        create(),
        create("web-catalog", "web"),
        request("r1"),
        request("r2", work("web-catalog"), "web"),
      ],
      {
        trusted: () => true,
      },
    );
    expect(d.locks["catalog:api"]?.holder.id).toBe("r1");
    expect(d.locks["catalog:web"]?.holder.id).toBe("r2");
  });

  it("are left to tidy up until the work ends", () => {
    const events = [create(), request("r1"), createEpic("e1")];
    const d = derive(events, { trusted: () => true });
    expect(catalogsLeft(d, "api-catalog")).toBe(true);
    expect(catalogRequestsOf(d, work("api-catalog"))).toHaveLength(1);
  });

  it("hold no spec back: a spec that changes the catalog runs while another work holds one", async () => {
    const d = parseEpicDoc(`---
kind: epic
method: ${METHOD}
id: e1
title: "Change"
specs:
  - id: api
    component: api
    mode: light
    delivery: deploy
    changes_catalog: true
---
`);
    expect(d.specs[0]?.changes_catalog).toBe(true);
    const events = [
      create(),
      request("r-cat"),
      createEpic("e1"),
      gateMessage("g1", work("e1"), "G1"),
      openChange("c-g1", work("e1"), "G1"),
      merged("c-g1", work("e1")),
    ];
    const steps = await stepsOf({} as never, state(events, [d]));
    const step = steps.find((x) => x.spec === "api");
    expect(step?.do).toMatch(/Run phase note of api/);
    expect(step?.do).not.toMatch(/catalog/);
  });
});

describe("the status of a catalog", () => {
  it("has one next step: the run, then a person's merge at G2", async () => {
    const events = [create(), request0()];
    const first = (await stepsOf({ main: "/x" } as never, state(events))).filter(
      (s) => s.work === "api-catalog",
    );
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ who: "ai", skill: "cupola-run api-catalog" });
    expect(first[0]?.do).toMatch(/phase draft of catalog api-catalog/);
    const gate = [
      create(),
      ...CATALOG_PHASES.map((p) => done(p)),
      gateMessage("gate-api-catalog-g2-1", work("api-catalog"), "G2"),
      openChange("c1", work("api-catalog"), "G2"),
    ];
    const [step] = await stepsOf({ main: "/x" } as never, state(gate));
    expect(step).toMatchObject({ who: "person" });
    expect(step?.do).toMatch(/merge it into the default branch to accept G2/);
  });
});

function request0(): Event {
  return ev("lock.requested", work("api-catalog"), { id: "r0", resource: "catalog:api" });
}

describe("the decisions a catalog is given", () => {
  const text = (extra = "") => `---
kind: catalog-decisions
method: ${METHOD}
component: api
---

# Decisions

### D1 export header
- where: export.header
- decision: catalog
- why: the code is the truth

### D2 old form
- catalog says: the old form is gone
- code does: the old form is still accepted
- decision: candidate
${extra}`;

  it("reads the front matter and the decision of each entry, with its fields", () => {
    expect(parseDecisions(text())).toMatchObject({
      component: "api",
      entries: [
        { id: "D1", title: "export header", decision: "catalog" },
        { id: "D2", title: "old form", decision: "candidate" },
      ],
    });
  });

  it("refuses an entry whose decision is not catalog or candidate (epic and nothing are gone)", () => {
    for (const d of ["maybe", "epic", "nothing"])
      expect(() => parseDecisions(text().replace("decision: candidate", `decision: ${d}`))).toThrow(
        new RegExp(d),
      );
    expect(() => parseDecisions(text().replace("kind: catalog-decisions", "kind: epic"))).toThrow(
      /kind/,
    );
  });

  it("names a catalog by its component, and a later one by a number", () => {
    expect(catalogId("api", () => false)).toBe("api-catalog");
    expect(catalogId("api", (id) => id === "api-catalog")).toBe("api-catalog-2");
  });
});

const CANDIDATE = {
  id: "negative-total",
  title: "A negative total is accepted",
  observed: "An order with a negative total is saved.",
  why: "The docs say totals are never negative.",
  expected: "An order with a negative total is refused with an error.",
  entries: ["orders.negative-total-saved"],
};

describe("a case candidate is a case in the backlog, which says Cupola filed it", () => {
  it("is a valid case: who filed it and that nothing is decided, today, why, and what it may be", () => {
    const text = candidateCase("api-catalog", "api", CANDIDATE);
    const doc = parseCaseDoc(text);
    expect(doc).toMatchObject({ id: "api-catalog-negative-total", title: CANDIDATE.title });
    expect(doc.criteria).toEqual([
      { id: "C1", text: "An order with a negative total is refused with an error." },
    ]);
    expect(text).toMatch(
      /Filed by Cupola while recording the catalog api-catalog of api: a case candidate, in the backlog\. Nobody has decided anything about it yet\./,
    );
    expect(text).toMatch(/if it is as intended|If what it describes is as intended, withdraw it/);
    expect(text).toContain("Today: An order with a negative total is saved.");
    expect(text).toContain("records it as it is: orders.negative-total-saved");
    expect(text).toContain(
      "Why it may not be what was meant: The docs say totals are never negative.",
    );
  });

  it("says a structure candidate is nothing users see", () => {
    const text = candidateCase("api-catalog", "api", { ...CANDIDATE, kind: "structure" });
    expect(text).toMatch(/Users of api see nothing of this: it is how the code is built/);
  });
});

describe("the catalog's acceptance gate says what it records", () => {
  it("counts the entries, points to each area's human layer, and lists the cases it filed", () => {
    const [records, intro, line] = catalogSummary(
      ".cupola/behavior/api",
      [
        { file: "orders.md", entries: 3 },
        { file: "users.md", entries: 1 },
      ],
      [{ case: "api-catalog-negative-total", candidate: CANDIDATE }],
    );
    expect(records).toMatch(/^It records 4 entries in 2 areas, each as the code does it today\./);
    expect(records).toContain(
      ".cupola/behavior/api/orders.md (3), .cupola/behavior/api/users.md (1)",
    );
    expect(records).toContain(".cupola/behavior/api/README.md");
    expect(intro).toMatch(/filed as a case in the backlog, where nobody has decided anything yet/);
    expect(intro).toMatch(/Accepting this catalog decides none of them\./);
    expect(line).toMatch(/^- api-catalog-negative-total: A negative total is accepted\. Today:/);
    expect(catalogSummary("b", [{ file: "a.md", entries: 1 }], [])).toHaveLength(1);
  });

  it("takes the candidates from the decisions and the phases, a later report of an id replacing an earlier one", () => {
    const decisions = `---
kind: catalog-decisions
method: ${METHOD}
component: api
---

### D1 old form
- where: forms.old
- catalog says: the old form is gone
- code does: the old form is still accepted
- decision: candidate
- why: an agreed entry says so

### D2 header
- decision: catalog
`;
    const events = [
      {
        kind: "work.created",
        about: { kind: "work", id: "api-catalog" },
        work: "api-catalog",
        decisions,
      },
      {
        kind: "phase.finished",
        about: { kind: "work", id: "api-catalog" },
        candidates: [{ ...CANDIDATE, why: "first" }],
      },
      {
        kind: "phase.finished",
        about: { kind: "work", id: "other-catalog" },
        candidates: [{ ...CANDIDATE, id: "elsewhere" }],
      },
      {
        kind: "phase.finished",
        about: { kind: "work", id: "api-catalog" },
        candidates: [{ ...CANDIDATE, why: "second" }],
      },
    ] as never as Event[];
    expect(candidatesOf(events, "api-catalog")).toEqual([
      {
        id: "d1",
        title: "old form",
        observed: "the old form is still accepted",
        why: "an agreed entry says so",
        expected: "the old form is gone",
        entries: ["forms.old"],
      },
      { ...CANDIDATE, why: "second" },
    ]);
  });
});
