import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { forgetRemotes } from "../../src/git.js";
import { acceptEpic, commitWork, cupola, EPIC, git, merge, runPhases, S1, world } from "./world.js";

/**
 * A catalog end to end on a bare origin, with a scripted agent for each phase: its decisions given
 * beforehand, behavior that looks wrong recorded as it is and filed as a case in the backlog, the
 * catalog not locked (a spec that changes the same component runs at once), the entries checked
 * again when the default branch moved before the merge, and G2 by merge.
 */

beforeEach(() => forgetRemotes());

const DECISIONS = `---
kind: catalog-decisions
method: 1
component: api
---

### D1 the legacy form
- where: forms.legacy
- catalog says: the legacy form is gone
- code does: the legacy form is still accepted
- decision: candidate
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

const CANDIDATE = {
  id: "negative-total",
  title: "A negative total is accepted",
  observed: "An order with a negative total is saved.",
  why: "The docs say a total is never negative.",
  expected: "An order with a negative total is refused.",
};

describe("a catalog of one component", () => {
  it("runs draft, pin, mutation and review, files what looks wrong in the backlog, and checks its entries again when an epic merged meanwhile", async () => {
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
      expect(next.json.worker).toBe(next.json.phase === "draft" ? "judge" : "builder");
      if (next.json.phase === "draft")
        commitWork(worktree, branch, ".cupola/behavior/api/export.md", AREA);
      if (next.json.phase === "pin")
        commitWork(worktree, branch, "test/export.test.txt", "// @req export.header\n");
      return cupola(w, ["run", "record", "api-catalog", ...S1], { stdin: outcome });
    };
    // Behavior that looks wrong is recorded as it is, and filed as a case in the backlog: the
    // decisions' candidate and the phase's, each once. No epic is created.
    const drafted = await step({ outcome: "done", note: "1 entry", candidates: [CANDIDATE] });
    expect(drafted.code, drafted.err).toBe(0);
    expect(drafted.json.cases).toEqual(["api-catalog-d1", "api-catalog-negative-total"]);
    st = await cupola(w, ["status"]);
    expect(Object.keys(st.json.works).sort()).toEqual(["api-catalog", "csv-export"]);
    for (const id of ["api-catalog-d1", "api-catalog-negative-total"])
      expect(st.json.caseSteps.find((c: { case: string }) => c.case === id)).toMatchObject({
        phase: "backlog",
        who: "none",
      });
    const filed = await cupola(w, ["case", "show", "api-catalog-negative-total"]);
    expect(filed.json.text).toMatch(/Filed by Cupola while recording the catalog api-catalog/);
    // The same candidate met again is not filed twice.
    expect((await step({ outcome: "done", candidates: [CANDIDATE, CANDIDATE] })).code).toBe(0);
    expect(
      (await cupola(w, ["status"])).json.caseSteps.filter((c: { case: string }) =>
        c.case.startsWith("api-catalog-"),
      ),
    ).toHaveLength(2);

    await step(); // mutation
    await step(); // review
    expect(phases.map(([p]) => p)).toEqual(["draft", "pin", "mutation", "review"]);
    expect(phases.map(([, s]) => s)).toEqual([
      "cupola-phase-catalog",
      "cupola-phase-catalog",
      "cupola-phase-mutation",
      "cupola-phase-review",
    ]);

    // G2 opens, and the right to run is not held meanwhile.
    const gate = await cupola(w, ["run", "next", "api-catalog", ...S1]);
    expect(gate.json).toMatchObject({ reason: "gate", gate: "G2", opened: true });
    expect(
      (await cupola(w, ["status"])).json.steps.find(
        (s: { work: string }) => s.work === "api-catalog",
      ),
    ).toMatchObject({ who: "person" });

    // The catalog is not locked: a spec that changes the same component runs at once, and its G2
    // (the release of its one-spec epic) is merged first.
    st = await cupola(w, ["status"]);
    expect(st.json.locks["catalog:api"]).toBeUndefined();
    expect(await runPhases(w, undefined, "csv-export/api", { "src/export.txt": "csv;\n" })).toEqual(
      ["note", "build", "verify", "review"],
    );
    const specGate = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(specGate.json).toMatchObject({ reason: "gate", gate: "G2", opened: true });
    merge(w, "spec/csv-export/api", "squash");
    await cupola(w, ["sync"]);

    // The catalog waiting at its G2 changed entries, and the default branch moved: it is taken in,
    // and the catalog goes back to its mutation check, told which entries to check again.
    const again = await cupola(w, ["run", "next", "api-catalog", ...S1]);
    expect(again.json.kind, again.out + again.err).toBe("phase");
    expect(again.json.phase).toBe("mutation");
    expect(again.json.given.redoReason).toMatch(
      /changed on this branch: export\.header \(added, verified: test\)/,
    );
    expect(again.json.given.baseMoved).toBeDefined();
    expect(git(w.remote, "show", "catalog/api-catalog:src/export.txt")).toBe("csv;");
    expect(
      (await cupola(w, ["run", "record", "api-catalog", ...S1], { stdin: { outcome: "done" } }))
        .code,
    ).toBe(0);
    await step(); // review

    // G2 opens again, and the human's merge records the catalog.
    const reopened = await cupola(w, ["run", "next", "api-catalog", ...S1]);
    expect(reopened.json).toMatchObject({ reason: "gate", gate: "G2", opened: true });
    merge(w, "catalog/api-catalog", "squash");
    await cupola(w, ["sync"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works["api-catalog"].state).toBe("done");
    expect(git(w.remote, "show", "main:.cupola/behavior/api/export.md")).toMatch(/export.header/);
    expect(st.json.locks["catalog:api"]).toBeUndefined();
    const finished = await cupola(w, ["run", "finish", "api-catalog"]);
    expect(finished.code, finished.err).toBe(0);
  }, 180_000);

  it("is not run for an operation, and a person can free a catalog request an earlier version left", async () => {
    const w = world();
    await cupola(w, ["catalog", "new", "api"]);
    await cupola(w, ["append"], {
      stdin: {
        kind: "lock.requested",
        about: { kind: "work", id: "api-catalog" },
        id: "catalog-old",
        resource: "catalog:api",
      },
    });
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
    const held = await cupola(w, ["status"]);
    expect(held.json.locks["catalog:api"].holder.id).toBe("catalog-old");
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

  it("sends a one-spec epic waiting at G2 back to verify when a catalog of its component was merged meanwhile, and not for a move that touches no entry", async () => {
    const w = world();
    const file = join(w.base, "epic.md");
    writeFileSync(file, EPIC);
    expect((await cupola(w, ["epic", "new", "csv-export", "--file", file])).code).toBe(0);
    merge(w, "epic/csv-export", "squash");
    await cupola(w, ["sync"]);
    await runPhases(w);
    const gate = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(gate.json).toMatchObject({ reason: "gate", gate: "G2", opened: true });

    // The default branch moves without touching the catalog on either side: the spec keeps waiting.
    commitWork(w.human, "main", "README.txt", "hello\n");
    const still = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(still.json).toMatchObject({ kind: "waiting", reason: "gate" });

    // A catalog of the same component runs meanwhile (no lock) and is merged first.
    await cupola(w, ["catalog", "new", "api"]);
    for (const phase of ["draft", "pin", "mutation", "review"]) {
      const next = await cupola(w, ["run", "next", "api-catalog", ...S1]);
      expect(next.json.phase, next.out + next.err).toBe(phase);
      const { worktree, branch } = next.json.given;
      if (phase === "draft") commitWork(worktree, branch, ".cupola/behavior/api/export.md", AREA);
      await cupola(w, ["run", "record", "api-catalog", ...S1], { stdin: { outcome: "done" } });
    }
    expect((await cupola(w, ["run", "next", "api-catalog", ...S1])).json).toMatchObject({
      gate: "G2",
      opened: true,
    });
    merge(w, "catalog/api-catalog", "squash");
    await cupola(w, ["sync"]);

    // The spec at its G2 takes the default branch in and verifies again: the entry may describe
    // behavior it changed.
    const again = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(again.json.kind, again.out + again.err).toBe("phase");
    expect(again.json.phase).toBe("verify");
    expect(again.json.given.redoReason).toMatch(
      /Changed on the base that came in: export\.header \(added, verified: test\)/,
    );
    expect(git(w.remote, "show", "spec/csv-export/api:.cupola/behavior/api/export.md")).toMatch(
      /export\.header/,
    );
  }, 180_000);

  it("checks an epic as a whole again when a catalog of its component was merged while G3 waited", async () => {
    const w = world();
    const file = join(w.base, "epic.md");
    writeFileSync(
      file,
      EPIC.replace(
        `  - id: api
    component: api
    mode: light
    delivery: deploy`,
        `  - id: api
    component: api
    mode: light
    delivery: deploy
  - id: more
    component: api
    mode: light
    delivery: deploy`,
      ),
    );
    expect((await cupola(w, ["epic", "new", "csv-export", "--file", file])).code).toBe(0);
    merge(w, "epic/csv-export", "squash");
    await cupola(w, ["sync"]);
    for (const spec of ["api", "more"]) {
      await runPhases(w, undefined, `csv-export/${spec}`, { [`src/${spec}.txt`]: `${spec}\n` });
      expect((await cupola(w, ["run", "next", `csv-export/${spec}`, ...S1])).json.opened).toBe(
        true,
      );
      merge(w, `spec/csv-export/${spec}`, "squash", "epic/csv-export");
      await cupola(w, ["sync"]);
    }
    await acceptEpic(w, "csv-export");
    const g3 = await cupola(w, ["run", "gate", "csv-export", ...S1]);
    expect(g3.json).toMatchObject({ gate: "G3", opened: true });
    // Looked at again while G3 waits, with nothing new on the default branch: it keeps waiting.
    expect((await cupola(w, ["run", "gate", "csv-export", ...S1])).json).toMatchObject({
      kind: "waiting",
      gate: "G3",
    });

    // A catalog of the same component is merged while G3 waits.
    await cupola(w, ["catalog", "new", "api"]);
    for (const phase of ["draft", "pin", "mutation", "review"]) {
      const next = await cupola(w, ["run", "next", "api-catalog", ...S1]);
      const { worktree, branch } = next.json.given;
      if (phase === "draft") commitWork(worktree, branch, ".cupola/behavior/api/export.md", AREA);
      await cupola(w, ["run", "record", "api-catalog", ...S1], { stdin: { outcome: "done" } });
    }
    await cupola(w, ["run", "next", "api-catalog", ...S1]);
    merge(w, "catalog/api-catalog", "squash");
    await cupola(w, ["sync"]);

    // The run takes it in, closes G3, and the epic is checked as a whole again before G3 reopens.
    const back = await cupola(w, ["run", "gate", "csv-export", ...S1]);
    expect(back.json, back.out + back.err).toMatchObject({ kind: "run", step: "accept" });
    expect(git(w.remote, "show", "epic/csv-export:.cupola/behavior/api/export.md")).toMatch(
      /export\.header/,
    );
    const { phase } = await acceptEpic(w, "csv-export");
    expect(phase.given.redoReason).toMatch(/Changed on the base that came in: export\.header/);
    const reopened = await cupola(w, ["run", "gate", "csv-export", ...S1]);
    expect(reopened.json).toMatchObject({ gate: "G3", opened: true });
  }, 240_000);
});
