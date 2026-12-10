import { describe, expect, it } from "vitest";
import { derive } from "../../src/core/derive.js";
import { type EpicDoc, parseEpicDoc } from "../../src/core/epic-doc.js";
import { type Event, METHOD } from "../../src/core/events.js";
import {
  checkStep,
  expectedStep,
  findRelease,
  type OperationView,
  runbookName,
  startRefusal,
  viewOf,
} from "../../src/core/operation.js";
import { fill, paramProblems, parseRunbook } from "../../src/core/runbook-doc.js";
import type { State } from "../../src/core/state.js";
import { stepsOf } from "../../src/core/steps.js";
import {
  choice,
  createEpic,
  ev,
  gateMessage,
  merged,
  openChange,
  person,
  work,
} from "./builders.js";

const RUNBOOK = `---
kind: runbook
method: ${METHOD}
id: migrate
title: "Move the tenants to the new schema"
params:
  - name: tenant
    meaning: "which tenant"
---

<!-- ### R9 a step in a comment is never read -->

# Move the tenants

## Before

- the new code is deployed

## Steps

### R1 Take a backup
- do: backup <tenant>
- check: the backup file exists
- stop when: the disk is full
- undo: delete the backup

### R2 Migrate
- do: migrate <tenant>
- check: the row counts match
- stop when: the counts differ
- undo: restore <tenant>

### R3 Switch over
- do: switch <tenant>
- check: the health check passes
- stop when: it does not pass
- undo: none
- confirm: yes

## Rehearsal

- rehearsed: staging, tenant=demo, passed
`;

const rb = parseRunbook(RUNBOOK, "migrate.md");

const epicDoc = (ops: string): EpicDoc =>
  parseEpicDoc(`---
kind: epic
method: ${METHOD}
id: e1
title: "Migrate"
specs:
  - id: job
    component: api
    mode: light
    delivery: operation
    operations:
${ops}
---
`);

const two = epicDoc(`      - runbook: .cupola/runbooks/migrate.md
        params: { tenant: a }
      - runbook: .cupola/runbooks/migrate.md
        params: { tenant: b }`);

const released = (): Event[] => [
  createEpic("e1"),
  gateMessage("g1", work("e1"), "G1"),
  openChange("c1", work("e1"), "G1"),
  merged("c1", work("e1")),
  gateMessage("g2", { kind: "spec", work: "e1", spec: "job" }, "G2"),
  openChange("c2", { kind: "spec", work: "e1", spec: "job" }, "G2"),
  merged("c2", { kind: "spec", work: "e1", spec: "job" }),
];

const operation = (id: string, tenant: string, runbook = ".cupola/runbooks/migrate.md") =>
  ev("work.created", work(id), {
    work: id,
    workKind: "operation",
    component: "api",
    from: "the release of epic e1",
    cases: [],
    runbook,
    params: { tenant },
  });

const started = (id: string) =>
  ev("phase.started", work(id), { phase: "operate", session: "s" }, person("alice"));
const step = (id: string, s: string, result = "ok", extra: Record<string, unknown> = {}) =>
  ev("step.recorded", work(id), { step: s, result, ...extra });

function state(events: Event[], docs: EpicDoc[] = [two]): State {
  const derived = derive(events, {
    trusted: () => true,
    specs: (w) => docs.find((d) => d.id === w)?.specs.map((s) => s.id),
  });
  return {
    events: [],
    plain: events,
    derived,
    docs: new Map(docs.map((d) => [d.id, d])),
    ingested: [],
  };
}

const view = (events: Event[], id = "e1-job-1", docs?: EpicDoc[]): OperationView =>
  viewOf(state(events, docs), id);

describe("the runbook", () => {
  it("is read from its front matter and its ID-led steps, and nothing else", () => {
    expect(rb.id).toBe("migrate");
    expect(rb.params).toEqual([{ name: "tenant", meaning: "which tenant" }]);
    expect(rb.steps.map((s) => s.id)).toEqual(["R1", "R2", "R3"]);
    expect(rb.steps[2]).toMatchObject({
      stopWhen: "it does not pass",
      undo: "none",
      confirm: true,
    });
    expect(rb.steps[0]?.confirm).toBe(false);
  });

  it("puts the parameters in, and says what does not fit", () => {
    expect(fill(rb.steps[0]?.do ?? "", { tenant: "acme" })).toBe("backup acme");
    expect(paramProblems(rb, { tenant: "a" })).toEqual([]);
    expect(paramProblems(rb, {})).toEqual(["parameter tenant is not given"]);
    expect(paramProblems(rb, { tenant: "a", color: "red" })[0]).toMatch(/color is not a parameter/);
  });

  it("refuses a runbook with no step, or a step that says nothing of how to stop", () => {
    expect(() => parseRunbook(RUNBOOK.replace(/### R\d.*\n(- .*\n)+\n?/g, ""))).toThrow(/no step/);
    expect(() => parseRunbook(RUNBOOK.replace("- stop when: the disk is full\n", ""))).toThrow(
      /stop when/,
    );
  });

  it("is named by its file whether it is given as a name or a path", () => {
    expect(runbookName(".cupola/runbooks/migrate.md")).toBe("migrate");
    expect(runbookName("migrate")).toBe("migrate");
  });
});

describe("what an operation stands at", () => {
  it("is ready until a person starts it, then in progress", () => {
    const events = [...released(), operation("e1-job-1", "a")];
    expect(view(events).status).toBe("ready");
    expect(view([...events, started("e1-job-1")]).status).toBe("in-progress");
    // A step recorded counts as the start too.
    expect(view([...events, step("e1-job-1", "R1")]).status).toBe("in-progress");
  });

  it("waits for the one before it, in the order its epic's release created them", () => {
    const events = [...released(), operation("e1-job-1", "a"), operation("e1-job-2", "b")];
    expect(view(events, "e1-job-2")).toMatchObject({ status: "waiting", waitingFor: "e1-job-1" });
    expect(view(events, "e1-job-1").status).toBe("ready");
    const first = [
      ...events,
      started("e1-job-1"),
      step("e1-job-1", "R1"),
      step("e1-job-1", "R2"),
      step("e1-job-1", "R3", "ok", { last: true }),
    ];
    expect(view(first, "e1-job-1").status).toBe("done");
    expect(view(first, "e1-job-2").status).toBe("ready");
  });

  it("is blocked while a failure waits for a person, and carries on once it is fixed", () => {
    const base = [
      ...released(),
      operation("e1-job-1", "a"),
      started("e1-job-1"),
      step("e1-job-1", "R1"),
    ];
    const failed = [
      ...base,
      step("e1-job-1", "R2", "failed"),
      ev("message.opened", work("e1-job-1"), {
        id: "b1",
        messageKind: "blocked",
        text: "R2 failed",
        blocking: true,
        options: [{ key: "fixed" }],
      }),
    ];
    expect(view(failed).status).toBe("blocked");
    const fixed = [...failed, choice("b1", "fixed", "alice", undefined, work("e1-job-1"))];
    expect(view(fixed).status).toBe("in-progress");
  });

  it("ends when the last step is recorded ok, and when it is stopped through the hold question", () => {
    const base = [...released(), operation("e1-job-1", "a"), started("e1-job-1")];
    expect(view([...base, step("e1-job-1", "R3", "failed", { last: true })]).status).toBe(
      "in-progress",
    );
    const stopped = [
      ...base,
      ev("words.received", work("e1-job-1"), { id: "w", text: "stop" }, person("alice")),
      ev("words.interpreted", work("e1-job-1"), { words: "w", reading: { kind: "hold" } }),
      ev("message.opened", work("e1-job-1"), {
        id: "c",
        messageKind: "confirmation",
        text: "hold?",
        blocking: true,
        options: [{ key: "confirm" }, { key: "cancel" }],
        proposal: { kind: "hold" },
      }),
      choice("c", "confirm", "alice", undefined, work("e1-job-1")),
      ev("message.opened", work("e1-job-1"), {
        id: "h",
        messageKind: "hold-question",
        text: "?",
        blocking: true,
        options: [{ key: "go-on" }, { key: "stop" }],
      }),
      choice("h", "stop", "alice", "not needed", work("e1-job-1")),
    ];
    expect(view(stopped).status).toBe("stopped");
  });
});

describe("the status of operations", () => {
  const events = [...released(), operation("e1-job-1", "a"), operation("e1-job-2", "b")];
  const steps = async (e: Event[]) =>
    (await stepsOf({} as never, state(e))).filter((s) => s.work.startsWith("e1-job"));

  it("says ready (a person starts it), waiting for the previous, in progress, blocked and done", async () => {
    const [first, second] = await steps(events);
    expect(first).toMatchObject({ who: "person", skill: "cupola-operate e1-job-1" });
    expect(first?.do).toMatch(/operation ready: .*migrate\.md \(tenant=a\)/);
    expect(second).toMatchObject({ who: "none" });
    expect(second?.do).toMatch(/waits for e1-job-1/);
    const going = await steps([...events, started("e1-job-1"), step("e1-job-1", "R1")]);
    expect(going[0]?.do).toMatch(/under way \(1 step recorded\)/);
    const blocked = await steps([
      ...events,
      started("e1-job-1"),
      step("e1-job-1", "R1", "failed"),
      ev("message.opened", work("e1-job-1"), {
        id: "b1",
        messageKind: "blocked",
        text: "R1 failed",
        blocking: true,
        options: [{ key: "fixed" }],
      }),
    ]);
    expect(blocked[0]).toMatchObject({ who: "person" });
    expect(blocked[0]?.do).toMatch(/blocked.*fixed.*stop it/);
    const ended = await steps([
      ...events,
      started("e1-job-1"),
      step("e1-job-1", "R3", "ok", { last: true }),
    ]);
    // A done operation shows no step: only the one still to start.
    expect(ended.map((s) => s.do)).toEqual([expect.stringMatching(/operation ready/)]);
  });
});

describe("starting needs a released runbook", () => {
  it("is refused for a runbook no epic declares, and for one whose epic is not released", () => {
    expect(findRelease(state([]), "other")).toBeUndefined();
    const draft = state([createEpic("e1")]);
    const rel = findRelease(draft, "migrate");
    expect(rel).toMatchObject({ epic: "e1", released: false });
    const v = viewOf(state([createEpic("e1"), operation("e1-job-1", "a")]), "e1-job-1");
    expect(startRefusal(v, rel)).toMatch(/has not been released/);
    expect(startRefusal(v, undefined)).toMatch(/no epic's operations declare/);
  });

  it("is allowed for a released runbook, refused while it waits for the previous, and once it ended", () => {
    const events = [...released(), operation("e1-job-1", "a"), operation("e1-job-2", "b")];
    const rel = findRelease(state(events), ".cupola/runbooks/migrate.md");
    expect(rel).toMatchObject({ epic: "e1", released: true });
    expect(startRefusal(view(events), rel)).toBeUndefined();
    expect(startRefusal(view(events, "e1-job-2"), rel)).toMatch(/waits for e1-job-1/);
    const done = [...events, started("e1-job-1"), step("e1-job-1", "R3", "ok", { last: true })];
    expect(startRefusal(view(done), rel)).toMatch(/is done/);
  });
});

describe("recording a step", () => {
  const events = [...released(), operation("e1-job-1", "a")];
  const go = [...events, started("e1-job-1")];
  const check = (e: Event[], given: Parameters<typeof checkStep>[2]) =>
    checkStep(view(e), rb, given);

  it("needs the operation to have been started by a person", () => {
    expect(() => check(events, { step: "R1", result: "ok" })).toThrow(/was not started/);
  });

  it("follows the runbook's order, and sets last on its final step", () => {
    expect(check(go, { step: "R1", result: "ok", checks: ["backup exists"] })).toEqual({
      step: "R1",
      result: "ok",
      checks: ["backup exists"],
    });
    const late = [...go, step("e1-job-1", "R1"), step("e1-job-1", "R2")];
    expect(check(late, { step: "R3", result: "ok" })).toMatchObject({ step: "R3", last: true });
    expect(check(late, { step: "R3", result: "failed" })).not.toHaveProperty("last");
    expect(expectedStep(rb, view(late).recorded)).toBe("R3");
    // A failed step is done again.
    expect(expectedStep(rb, [{ step: "R2", result: "failed" }])).toBe("R2");
  });

  it("refuses a step not in the runbook, an unknown one, and a departure with no reason", () => {
    expect(() => check(go, { step: "R9", result: "ok" })).toThrow(/not a step of migrate/);
    expect(() => check(go, { step: "R2", result: "ok" })).toThrow(/R1 is next.*say why/);
    expect(() => check(go, { step: "X1", result: "ok" })).toThrow(/added step X1 is a departure/);
    expect(() => check(go, { step: "R1", result: "ok", last: true })).toThrow(
      /ending before.*departure/,
    );
    expect(() => check(go, { step: "R1", result: "failed", last: true })).toThrow(
      /only a step recorded ok/,
    );
  });

  it("allows a departure that says why, and an added step", () => {
    expect(
      check(go, { step: "R2", result: "ok", departure: "R1 was done by hand earlier" }),
    ).toMatchObject({
      departure: "R1 was done by hand earlier",
    });
    expect(
      check(go, { step: "X1", result: "ok", departure: "extra check asked for" }),
    ).toMatchObject({
      step: "X1",
    });
    expect(
      check(go, { step: "R1", result: "ok", last: true, departure: "nothing left to do" }),
    ).toMatchObject({
      last: true,
    });
  });

  it("is refused while the operation is blocked, held, over, or the parameters do not fit", () => {
    const blocked = [
      ...go,
      ev("message.opened", work("e1-job-1"), {
        id: "b1",
        messageKind: "blocked",
        text: "x",
        blocking: true,
        options: [{ key: "fixed" }],
      }),
    ];
    expect(() => check(blocked, { step: "R1", result: "ok" })).toThrow(/is blocked/);
    const done = [...go, step("e1-job-1", "R3", "ok", { last: true })];
    expect(() => check(done, { step: "R1", result: "ok" })).toThrow(/is done/);
    const wrong = [...released(), operation("e1-job-1", "a"), started("e1-job-1")];
    wrong[wrong.length - 2] = ev("work.created", work("e1-job-1"), {
      work: "e1-job-1",
      workKind: "operation",
      component: "api",
      from: "x",
      cases: [],
      runbook: "migrate",
      params: { color: "red" },
    });
    expect(() => check(wrong, { step: "R1", result: "ok" })).toThrow(/do not fit the runbook/);
  });
});
