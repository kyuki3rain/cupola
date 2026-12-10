import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { forgetRemotes } from "../../src/git.js";
import { commitWork, cupola, EPIC, git, merge, S1, world } from "./world.js";

/**
 * A catalog end to end on a bare origin, with a scripted agent for each phase: its decisions given
 * beforehand, behavior that looks wrong left out and an epic opened for it (stopping at G1), the
 * component's catalog taken exclusively (a spec that changes it waits), G2 by merge, and the
 * catalog freed once it is done.
 */

beforeEach(() => forgetRemotes());

const DECISIONS = `---
kind: catalog-decisions
method: 1
component: api
---

### D1 the legacy form
- decision: epic
- why: it was meant to be removed
`;

const AREA = `---
kind: behavior-area
method: 1
area: export
component: api
summary: "Users export lists"
---

# Export

## What users do here

Users export a list.

<!-- precise layer -->

## Entries

### export.header
When a list is exported, api writes a header row first, so that columns have names.
- origin: catalog api-catalog
- verified: test
`;

const FINDING = {
  id: "negative-total",
  title: "A negative total is accepted",
  observed: "An order with a negative total is saved.",
  expected: "An order with a negative total is refused.",
  verify: "npm test -- orders",
};

describe("a catalog of one component", () => {
  it("runs draft, pin, mutation and review, leaves out what looks wrong, and frees the catalog when it is merged", async () => {
    const w = world();
    // A spec of another epic that changes the same catalog; its G1 is merged.
    const changing = join(w.base, "changing.md");
    writeFileSync(
      changing,
      EPIC.replace("delivery: deploy", "delivery: deploy\n    changes_catalog: true"),
    );
    expect((await cupola(w, ["epic", "new", "csv-export", "--file", changing])).code).toBe(0);
    merge(w, "epic/csv-export", "squash");
    await cupola(w, ["sync"]);

    const decisions = join(w.base, "decisions.md");
    writeFileSync(decisions, DECISIONS);
    const bad = join(w.base, "wrong.md");
    writeFileSync(bad, DECISIONS.replace("component: api", "component: web"));
    expect((await cupola(w, ["catalog", "new", "api", "--decisions", bad])).out).toMatch(
      /for web, not api/,
    );
    const created = await cupola(w, ["catalog", "new", "api", "--decisions", decisions]);
    expect(created.json).toMatchObject({ work: "api-catalog", decisions: 1 });
    expect((await cupola(w, ["catalog", "new", "api"])).out).toMatch(/under way already/);
    let st = await cupola(w, ["status"]);
    // A catalog passes no G1: it runs at once, and its one next step is the run.
    expect(st.json.works["api-catalog"]).toMatchObject({ kind: "catalog", state: "running" });
    expect(st.json.steps.find((s: { work: string }) => s.work === "api-catalog")).toMatchObject({
      who: "ai",
      skill: "cupola-run api-catalog",
    });

    // The phases, in the CLI's order; the agent is given the decisions, never asks.
    const phases: [string, string][] = [];
    const step = async (outcome: Record<string, unknown> = { outcome: "done" }) => {
      const next = await cupola(w, ["run", "next", "api-catalog", ...S1]);
      expect(next.json.kind, next.out + next.err).toBe("phase");
      phases.push([next.json.phase, next.json.skill]);
      expect(next.json.given.decisions).toMatch(/the legacy form/);
      expect(next.json.given.catalog).toMatchObject({
        component: "api",
        folder: ".cupola/behavior/api",
      });
      const { worktree, branch } = next.json.given;
      if (next.json.phase === "draft")
        commitWork(worktree, branch, ".cupola/behavior/api/export.md", AREA);
      if (next.json.phase === "pin")
        commitWork(worktree, branch, "test/export.test.txt", "// @req export.header\n");
      return cupola(w, ["run", "record", "api-catalog", ...S1], { stdin: outcome });
    };
    // Behavior met that was not decided and looks wrong: left out, and an epic is opened for it.
    const drafted = await step({ outcome: "done", note: "1 entry", findings: [FINDING] });
    expect(drafted.code, drafted.err).toBe(0);
    expect(drafted.json.epics).toEqual(["api-catalog-negative-total"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works["api-catalog-negative-total"]).toMatchObject({
      kind: "epic",
      state: "before-g1",
    });
    expect(
      st.json.turn.persons.map((m: { gate: string; about: { id: string } }) => [
        m.gate,
        m.about.id,
      ]),
    ).toContainEqual(["G1", "api-catalog-negative-total"]);
    expect(
      git(
        w.remote,
        "show",
        "epic/api-catalog-negative-total:.cupola/epics/api-catalog-negative-total/epic.md",
      ),
    ).toMatch(/### E1 An order with a negative total is refused/);
    // The same finding met again is not opened twice.
    expect((await step({ outcome: "done", findings: [FINDING, FINDING] })).code).toBe(0);

    await step(); // mutation
    await step(); // review
    expect(phases.map(([p]) => p)).toEqual(["draft", "pin", "mutation", "review"]);
    expect(phases.map(([, s]) => s)).toEqual([
      "cupola-phase-catalog",
      "cupola-phase-catalog",
      "cupola-phase-mutation",
      "cupola-phase-review",
    ]);

    // The catalog of api is this work's while it runs: the spec that changes it waits for its turn.
    const waiting = await cupola(w, ["run", "next", "csv-export/api", "--session", "s2"]);
    expect(waiting.json).toMatchObject({
      kind: "waiting",
      reason: "catalog",
      resource: "catalog:api",
      holder: "s1",
    });
    st = await cupola(w, ["status"]);
    expect(st.json.locks["catalog:api"].holder.about).toEqual({ kind: "work", id: "api-catalog" });
    expect(st.json.locks["catalog:api"].waiting).toEqual([]);

    // G2 opens, and the human's merge records the catalog; the right to run is not held meanwhile.
    const gate = await cupola(w, ["run", "next", "api-catalog", ...S1]);
    expect(gate.json).toMatchObject({ reason: "gate", gate: "G2", opened: true });
    expect(
      (await cupola(w, ["status"])).json.steps.find(
        (s: { work: string }) => s.work === "api-catalog",
      ),
    ).toMatchObject({ who: "person" });
    merge(w, "catalog/api-catalog", "squash");
    await cupola(w, ["sync"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works["api-catalog"].state).toBe("done");
    expect(git(w.remote, "show", "main:.cupola/behavior/api/export.md")).toMatch(/export.header/);
    // Done, but the catalog is still held until it is tidied up: that is the AI's next step.
    expect(st.json.locks["catalog:api"]).toBeDefined();
    expect(st.json.steps.find((s: { work: string }) => s.work === "api-catalog")).toMatchObject({
      who: "ai",
      skill: "cupola-run api-catalog",
    });
    const finished = await cupola(w, ["run", "finish", "api-catalog"]);
    expect(finished.code, finished.err).toBe(0);
    st = await cupola(w, ["status"]);
    expect(st.json.locks["catalog:api"]).toBeUndefined();
    const request = Object.entries(st.json.requests).find(([k]) => k.startsWith("catalog-s1"));
    const released = (request?.[1] as { released?: { reason?: string } } | undefined)?.released;
    expect(released?.reason).toMatch(/done/);

    // Now the spec has the catalog and starts; it keeps it until its epic ends.
    const running = await cupola(w, ["run", "next", "csv-export/api", "--session", "s2"]);
    expect(running.json).toMatchObject({ kind: "phase", phase: "note" });
    st = await cupola(w, ["status"]);
    expect(st.json.locks["catalog:api"].holder.about).toEqual({ kind: "work", id: "csv-export" });
  }, 180_000);

  it("is not run for an operation, and a person can free a catalog whose session is gone", async () => {
    const w = world();
    await cupola(w, ["catalog", "new", "api"]);
    await cupola(w, ["append"], {
      stdin: {
        kind: "work.created",
        about: { kind: "work", id: "op-1" },
        work: "op-1",
        workKind: "operation",
        component: "api",
        from: "test",
        cases: [],
        runbook: "migrate",
        params: {},
      },
    });
    const op = await cupola(w, ["run", "next", "op-1", ...S1]);
    expect(op.code).toBe(1);
    expect(op.out + op.err).toMatch(/operation.*cupola-operate/);
    await cupola(w, ["run", "next", "api-catalog", ...S1]);
    const held = await cupola(w, ["status"]);
    expect(held.json.locks["catalog:api"].holder.by.session).toBe("s1");
    const refused = await cupola(w, ["run", "release", "api-catalog", "--resource", "catalog:api"]);
    expect(refused.code).toBe(1);
    const freed = await cupola(w, [
      "run",
      "release",
      "api-catalog",
      "--resource",
      "catalog:api",
      "--reason",
      "the session is gone",
    ]);
    expect(freed.code, freed.err).toBe(0);
    expect((await cupola(w, ["status"])).json.locks["catalog:api"]).toBeUndefined();
  }, 120_000);
});
