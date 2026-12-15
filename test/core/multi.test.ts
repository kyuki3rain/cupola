import { describe, expect, it } from "vitest";
import { derive } from "../../src/core/derive.js";
import { type EpicDoc, parseEpicDoc } from "../../src/core/epic-doc.js";
import { type Event, METHOD } from "../../src/core/events.js";
import { planEpic, planSpec } from "../../src/core/plan.js";
import type { State } from "../../src/core/state.js";
import { stepsOf } from "../../src/core/steps.js";
import { createEpic, ev, gateMessage, merged, openChange, person, spec, work } from "./builders.js";

/** Several specs of one epic, read from the derivation and the plan alone. */

const doc = (specs: string): EpicDoc =>
  parseEpicDoc(`---
kind: epic
method: ${METHOD}
id: e1
title: "Shop"
specs:
${specs}
---
`);

const s = (id: string, extra = "", delivery = "deploy") =>
  `  - id: ${id}\n    component: ${id}\n    mode: light\n    delivery: ${delivery}${extra}\n`;

function state(events: Event[], d: EpicDoc): State {
  const derived = derive(events, {
    trusted: () => true,
    specs: () => d.specs.map((x) => x.id),
  });
  return { events: [], plain: events, derived, docs: new Map([[d.id, d]]), ingested: [] };
}

/** G1 merged: the epic is running. */
const started = (): Event[] => [
  createEpic("e1"),
  gateMessage("g-e1-g1", work("e1"), "G1"),
  openChange("c-g1", work("e1"), "G1"),
  merged("c-g1", work("e1")),
];

const passG2 = (id: string): Event[] => [
  openChange(`c-${id}`, spec("e1", id), "G2"),
  merged(`c-${id}`, spec("e1", id)),
];

const acceptDone = () =>
  ev("phase.finished", work("e1"), { phase: "accept", outcome: { kind: "done" } });

const kinds = (st: State, d: EpicDoc) => d.specs.map((x) => planSpec(st, "e1", x).kind);

describe("several specs: order", () => {
  const d = doc(s("api") + s("web", "\n    depends_on: [api]"));

  it("runs independent specs together, and a dependent one after what it depends on", () => {
    const free = doc(s("api") + s("web"));
    expect(kinds(state(started(), free), free)).toEqual(["phase", "phase"]);
    const st = state(started(), d);
    expect(kinds(st, d)).toEqual(["phase", "depends"]);
    expect(planSpec(st, "e1", d.specs[1] as never)).toEqual({ kind: "depends", on: ["api"] });
  });

  it("starts the dependent spec once the one it depends on passed G2", () => {
    const st = state([...started(), ...passG2("api")], d);
    expect(kinds(st, d)).toEqual(["done", "phase"]);
  });

  it("does not start anything before G1", () => {
    const st = state([createEpic("e1")], d);
    expect(kinds(st, d)).toEqual(["g1", "g1"]);
  });

  it("a full spec starts with the cc-sdd route, whatever the others wait for", () => {
    const full = doc(s("api").replace("light", "full") + s("web", "\n    depends_on: [api]"));
    const st = state(started(), full);
    expect(planSpec(st, "e1", full.specs[0] as never)).toMatchObject({
      kind: "phase",
      phase: "acceptance",
      skill: "cupola-phase-spec",
    });
    expect(planSpec(st, "e1", full.specs[1] as never).kind).toBe("depends");
  });
});

describe("several specs: G3 and the release", () => {
  const d = doc(s("api") + s("job", "", "operation"));

  it("opens G3 only after every spec passed G2 and the accept phase, whatever they deliver", () => {
    expect(planEpic(state(started(), d), "e1", d).kind).toBe("specs");
    const one = state([...started(), ...passG2("api")], d);
    expect(planEpic(one, "e1", d).kind).toBe("specs");
    const both = state([...started(), ...passG2("api"), ...passG2("job")], d);
    expect(both.derived.works.e1?.state).toBe("running");
    expect(planEpic(both, "e1", d).kind).toBe("accept");
    const accepted = state([...both.plain, acceptDone()], d);
    expect(planEpic(accepted, "e1", d).kind).toBe("open-g3");
  });

  it("runs the accept phase again once a spec was sent back since it passed", () => {
    const passed = [...started(), ...passG2("api"), ...passG2("job"), acceptDone()];
    expect(planEpic(state(passed, d), "e1", d).kind).toBe("open-g3");
    // A blocked or redone accept is not accepted; needs it named are kept until it is recorded again.
    const needs = [
      ...started(),
      ...passG2("api"),
      ...passG2("job"),
      ev("phase.finished", work("e1"), {
        phase: "accept",
        outcome: { kind: "needs-resource", resources: ["api.staging"] },
      }),
    ];
    expect(planEpic(state(needs, d), "e1", d)).toEqual({ kind: "accept", needs: ["api.staging"] });
    const sentBack = [
      ...passed,
      ev("phase.finished", spec("e1", "api"), {
        phase: "accept",
        outcome: { kind: "redo", from: "build" },
        note: "E1 fails",
      }),
      ...passG2("api"),
    ];
    expect(planEpic(state(sentBack, d), "e1", d).kind).toBe("accept");
  });

  it("has no accept phase for an epic with one spec", () => {
    const one = doc(s("api"));
    expect(planEpic(state([...started(), ...passG2("api")], one), "e1", one).kind).toBe("specs");
  });

  it("is released by the merge of every change of G3, and by nothing before", () => {
    const events = [
      ...started(),
      ...passG2("api"),
      ...passG2("job"),
      acceptDone(),
      gateMessage("g-e1-g3", work("e1"), "G3"),
      openChange("c-g3a", work("e1"), "G3"),
      openChange("c-g3b", work("e1"), "G3"),
    ];
    let st = state(events, d);
    expect(planEpic(st, "e1", d).kind).toBe("g3");
    st = state([...events, merged("c-g3a", work("e1"))], d);
    expect(st.derived.works.e1?.state).toBe("running");
    st = state([...events, merged("c-g3a", work("e1")), merged("c-g3b", work("e1"))], d);
    expect(st.derived.works.e1?.state).toBe("done");
  });

  it("an epic with one spec has no G3: its G2 releases it", () => {
    const one = doc(s("api"));
    const st = state([...started(), ...passG2("api")], one);
    expect(st.derived.works.e1?.state).toBe("done");
    expect(planEpic(st, "e1", one).kind).toBe("specs");
  });

  it("a refused G3 sends the epic back to the AI, and a redone spec is not done any more", () => {
    const events = [
      ...started(),
      ...["note", "build", "verify", "review"].map((phase) =>
        ev("phase.finished", spec("e1", "api"), { phase, outcome: { kind: "done" } }),
      ),
      ...passG2("api"),
      ...passG2("job"),
      acceptDone(),
      gateMessage("gate-e1-g3-1", work("e1"), "G3"),
      openChange("c-g3", work("e1"), "G3"),
      ev(
        "choice.made",
        work("e1"),
        { message: "gate-e1-g3-1", option: "reject", why: "slow" },
        person("alice"),
      ),
    ];
    let st = state(events, d);
    expect(planEpic(st, "e1", d)).toEqual({ kind: "g3-refused", reason: "slow" });
    st = state(
      [
        ...events,
        ev("phase.finished", spec("e1", "api"), {
          phase: "release",
          outcome: { kind: "redo", from: "build" },
          note: "slow",
        }),
      ],
      d,
    );
    expect(st.derived.works.e1?.specs.api?.state).toBe("running");
    expect(planEpic(st, "e1", d).kind).toBe("specs");
    expect(planSpec(st, "e1", d.specs[0] as never)).toMatchObject({
      kind: "phase",
      phase: "build",
    });
  });

  it("gives exactly one next step per item at each stage", async () => {
    const ctx = {} as never;
    const only = async (events: Event[]) =>
      (await stepsOf(ctx, state(events, d))).filter((x) => x.work === "e1");
    // The treeLeft checks only run for ended epics; these stages are running.
    expect(
      (
        await only([
          createEpic("e1"),
          gateMessage("g-e1-g1", work("e1"), "G1"),
          openChange("c-g1", work("e1"), "G1"),
        ])
      ).map((x) => x.who),
    ).toEqual(["person"]);
    expect((await only(started())).map((x) => [x.spec, x.who])).toEqual([
      ["api", "ai"],
      ["job", "ai"],
    ]);
    const atG2 = [
      ...started(),
      gateMessage("g-api", spec("e1", "api"), "G2"),
      openChange("c-api", spec("e1", "api"), "G2"),
    ];
    const steps = await only(atG2);
    expect(steps.map((x) => [x.spec, x.who])).toEqual([
      ["api", "person"],
      ["job", "ai"],
    ]);
    expect(steps[0]?.do).toMatch(/merge it into epic\/e1/);
    const through = [...started(), ...passG2("api"), ...passG2("job")];
    expect((await only(through)).map((x) => [x.spec, x.who])).toEqual([[undefined, "ai"]]);
    expect((await only(through))[0]?.do).toMatch(/accept phase/);
    const accepted = [...through, acceptDone()];
    expect((await only(accepted))[0]?.do).toMatch(/open G3/);
    const g3 = [
      ...accepted,
      gateMessage("gate-e1-g3-1", work("e1"), "G3"),
      openChange("c-g3", work("e1"), "G3"),
    ];
    expect((await only(g3)).map((x) => [x.spec, x.who])).toEqual([[undefined, "person"]]);
  });
});

describe("operations created by the release", () => {
  it("are operation works, ready for a person, and say so in the status", async () => {
    const d = doc(s("api"));
    const events = [
      ...started(),
      ev("work.created", work("e1-job-1"), {
        work: "e1-job-1",
        workKind: "operation",
        component: "api",
        from: "the release",
        cases: [],
        runbook: ".cupola/runbooks/migrate.md",
        params: { tenant: "all" },
      }),
    ];
    const st = state(events, d);
    expect(st.derived.works["e1-job-1"]).toMatchObject({
      kind: "operation",
      state: "running",
      runbook: ".cupola/runbooks/migrate.md",
    });
    const steps = await stepsOf({} as never, st);
    const op = steps.find((x) => x.work === "e1-job-1");
    expect(op).toMatchObject({ who: "person", skill: "cupola-operate e1-job-1" });
    expect(op?.do).toMatch(/operation ready: .*migrate\.md \(tenant=all\)/);
    // Once a step is recorded it is not "ready" any more.
    const started2 = state(
      [...events, ev("step.recorded", work("e1-job-1"), { step: "s1", result: "ok" })],
      d,
    );
    const under = (await stepsOf({} as never, started2)).find((x) => x.work === "e1-job-1");
    expect(under?.do).toMatch(/under way/);
    expect(under?.do).not.toMatch(/operation ready/);
  });
});

describe("a full spec waiting for an environment", () => {
  const d = doc(s("api").replace("light", "full"));
  const phases = ["acceptance", "model", "design", "impl", "mutation", "doc", "review"];

  it("is still one step for the AI, which says who has the environment and since when", async () => {
    const events = [
      ...started(),
      ...phases.map((phase) =>
        ev("phase.finished", spec("e1", "api"), { phase, outcome: { kind: "done" } }),
      ),
      ev("phase.finished", spec("e1", "api"), {
        phase: "e2e",
        outcome: { kind: "needs-resource", resources: ["api.solo"] },
      }),
      ev(
        "lock.requested",
        spec("e1", "other"),
        { id: "r1", resource: "e2e:api.solo" },
        person("bob"),
      ),
    ];
    const steps = (await stepsOf({} as never, state(events, d))).filter((x) => x.work === "e1");
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ who: "ai", skill: "cupola-run e1" });
    expect(steps[0]?.do).toMatch(
      /Run phase e2e of api; it waits for the environment: e2e:api.solo is held by bob/,
    );
    // Once it holds it itself, there is nothing to wait for.
    const mine = [...events, ev("lock.released", spec("e1", "other"), { request: "r1" })];
    expect((await stepsOf({} as never, state(mine, d)))[0]?.do).toBe("Run phase e2e of api");
  });
});
