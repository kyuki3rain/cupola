import { describe, expect, it } from "vitest";
import {
  catalogId,
  catalogSummary,
  findingEpic,
  openedFindings,
  parseDecisions,
} from "../../src/core/catalog.js";
import { catalogRequestsOf, catalogsLeft } from "../../src/core/catalog-locks.js";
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
- decision: epic
${extra}`;

  it("reads the front matter and the decision of each entry, and nothing else", () => {
    expect(parseDecisions(text())).toEqual({
      component: "api",
      entries: [
        { id: "D1", title: "export header", decision: "catalog" },
        { id: "D2", title: "old form", decision: "epic" },
      ],
    });
  });

  it("refuses an entry whose decision is not one of catalog, epic, nothing", () => {
    expect(() => parseDecisions(text().replace("decision: epic", "decision: maybe"))).toThrow(
      /maybe/,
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

describe("a finding becomes an epic that stops at G1", () => {
  it("is a valid minimal epic of the catalog's component, with one goal and the finding as the point to judge", () => {
    const { id, text } = findingEpic("api-catalog", "api", {
      id: "negative-total",
      title: "A negative total is accepted",
      observed: "An order with a negative total is saved.",
      expected: "An order with a negative total is refused with an error.",
      verify: "npm test -- orders",
    });
    expect(id).toBe("api-catalog-negative-total");
    const doc = parseEpicDoc(text);
    expect(doc.id).toBe(id);
    expect(doc.specs).toMatchObject([
      { id: "check", component: "api", mode: "light", delivery: "deploy" },
    ]);
    // Named and planned by what it would deliver, in plain words: the gates show these.
    expect(doc.title).toBe("An order with a negative total is refused with an error.");
    expect(doc.specs[0]?.goal).toBe("An order with a negative total is refused with an error.");
    expect(text).not.toMatch(/Settle/);
    expect(text).toMatch(/### E1 An order with a negative total is refused/);
    expect(text).toMatch(/verify: npm test -- orders/);
    expect(text).toMatch(/To judge at G1/);
    expect(text).toContain("Today: An order with a negative total is saved.");
    expect(text).toContain("Proposed: An order with a negative total is refused with an error.");
    // The reason is not the symptom said again, and how to stop is a comment the AI confirms.
    expect(text).not.toMatch(/because An order/);
    expect(text).toMatch(/say so in a comment: the AI asks you to confirm, then the work stops/);
  });

  it("says a structure finding changes nothing users see", () => {
    const { text } = findingEpic("api-catalog", "api", {
      id: "tangled-handler",
      kind: "structure",
      title: "The logic is tangled into the handler",
      observed: "Validation lives in the HTTP handler.",
      expected: "Validation is a pure function the handler calls.",
      verify: "npm test",
    });
    expect(text).toMatch(/Users of api see no change/);
    expect(text).toMatch(/Whether to change the code's structure at all/);
    expect(text).not.toMatch(/looks wrong/);
    expect(parseEpicDoc(text).specs).toHaveLength(1);
    expect(parseEpicDoc(text).specs[0]?.goal).toBe(
      "No change for users: Validation is a pure function the handler calls.",
    );
  });
});

describe("the catalog's acceptance gate says what it records", () => {
  it("counts the entries, points to each area's human layer, and names the epics it opened", () => {
    const [records, left] = catalogSummary(
      ".cupola/behavior/api",
      [
        { file: "orders.md", entries: 3 },
        { file: "users.md", entries: 1 },
      ],
      ["api-catalog-negative-total"],
    );
    expect(records).toMatch(/^It records 4 entries in 2 areas\./);
    expect(records).toContain(
      ".cupola/behavior/api/orders.md (3), .cupola/behavior/api/users.md (1)",
    );
    expect(records).toContain(".cupola/behavior/api/README.md");
    expect(left).toMatch(
      /in any order \(this catalog does not wait for them\): api-catalog-negative-total\.$/,
    );
    expect(catalogSummary("b", [{ file: "a.md", entries: 1 }], [])).toHaveLength(1);
  });

  it("finds the epics a catalog opened from their creation, not another catalog's", () => {
    const created = (work: string, from: string) =>
      ({
        kind: "work.created",
        work,
        workKind: "epic",
        component: "api",
        from,
        cases: [],
      }) as never;
    expect(
      openedFindings(
        [
          created("api-catalog-a", "catalog api-catalog: behavior left out of the catalog of api"),
          created(
            "api-catalog-2-b",
            "catalog api-catalog-2: behavior left out of the catalog of api",
          ),
          created("other", "a person"),
        ],
        "api-catalog",
      ),
    ).toEqual(["api-catalog-a"]);
  });
});
