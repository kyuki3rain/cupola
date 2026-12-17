import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { forgetRemotes } from "../../src/git.js";
import { commitWork, cupola, EPIC, git, merge, NOTE, runPhases, S1, world } from "./world.js";

/**
 * One full spec on a bare origin: the cc-sdd route, the shared phases (a review that sends it back
 * once, e2e on shared environments that someone else holds until a person frees one), and G2.
 * The test plays the human and the phase agents, as flow.test.ts does.
 */

beforeEach(() => forgetRemotes());

const PROFILE = `---
kind: e2e
method: 1
components: [api]
---

# E2E

<!-- precise layer -->

### api.stg-1
- kind: shared
- pool: stg

### api.stg-2
- kind: shared
- pool: stg

### api.local
- kind: emulator
`;

/** A project whose main has an e2e profile, and a full spec of one epic. */
async function started() {
  const w = world();
  commitWork(w.human, "main", ".kiro/steering/e2e.md", PROFILE);
  const file = join(w.base, "full.md");
  writeFileSync(file, EPIC.replace("mode: light", "mode: full"));
  expect((await cupola(w, ["epic", "new", "csv-export", "--file", file])).code).toBe(0);
  merge(w, "epic/csv-export", "squash");
  await cupola(w, ["sync"]);
  return w;
}

const T = "csv-export/api";

describe("one epic with one full spec", () => {
  it("runs the cc-sdd route and the shared phases, sends review findings back, and waits for an environment", async () => {
    const w = await started();
    const order: [string, string][] = [];
    const step = async (outcome: Record<string, unknown> = { outcome: "done" }) => {
      const next = await cupola(w, ["run", "next", T, ...S1]);
      expect(next.json.kind, next.out + next.err).toBe("phase");
      order.push([next.json.phase, next.json.skill]);
      if (next.json.phase === "impl") {
        const { worktree, branch } = next.json.given;
        commitWork(worktree, branch, "src/export.txt", `csv ${order.length}\n`);
        commitWork(worktree, branch, `${next.json.given.notes}/impl.md`, NOTE);
      }
      const rec = await cupola(w, ["run", "record", T, ...S1, "--with-next"], { stdin: outcome });
      expect(rec.code, rec.err).toBe(0);
      // The result already carries what the next phase is given: nobody has to ask again.
      if (rec.json.next.kind === "phase")
        expect(rec.json.next.given.worktree).toBe(next.json.given.worktree);
      return { next: next.json, rec: rec.json };
    };

    const first = await step();
    expect(first.next.given).toMatchObject({
      feature: "csv-export-api",
      notes: ".cupola/epics/csv-export/api/notes",
    });
    await step(); // model
    await step(); // design: nothing is skipped
    await step(); // impl
    await step(); // mutation
    await step(); // doc
    // The review's findings send the spec back to impl, with the findings as the reason.
    const round1 = await step({ outcome: "redo", from: "impl", note: "the header is missing" });
    expect(round1.next.given.review).toEqual({ round: 1, maxRounds: 3, of: 3 });
    const again = await cupola(w, ["run", "next", T, ...S1]);
    expect(again.json).toMatchObject({
      phase: "impl",
      skill: "cupola-phase-spec",
      worker: "builder",
    });
    expect(again.json.given.redoReason).toBe("the header is missing");
    await cupola(w, ["run", "record", T, ...S1], { stdin: { outcome: "done" } });
    await step(); // mutation
    await step(); // doc
    const round2 = await step(); // review, round 2
    expect(round2.next.given.review).toEqual({ round: 2, maxRounds: 3, of: 3 });
    expect(order.map(([phase]) => phase)).toEqual([
      "acceptance",
      "model",
      "design",
      "impl",
      "mutation",
      "doc",
      "review",
      "mutation",
      "doc",
      "review",
    ]);
    expect(Object.fromEntries(order)).toEqual({
      acceptance: "cupola-phase-spec",
      model: "cupola-phase-model",
      design: "cupola-phase-spec",
      impl: "cupola-phase-spec",
      mutation: "cupola-phase-mutation",
      doc: "cupola-phase-doc",
      review: "cupola-phase-review",
    });

    // e2e: the plan names a pool; both its environments are held by others, so the phase waits.
    const plan = await cupola(w, ["run", "next", T, ...S1]);
    expect(plan.json).toMatchObject({
      phase: "e2e",
      skill: "cupola-phase-e2e",
      worker: "operator",
    });
    expect(plan.json.given.locks).toBeUndefined();
    expect(plan.json.given.e2e.profile).toBe(".kiro/steering/e2e.md");
    const unknown = await cupola(w, ["run", "record", T, ...S1], {
      stdin: { outcome: "needs-resource", resources: ["api.nowhere"] },
    });
    expect(unknown.code).toBe(1);
    expect(unknown.out + unknown.err).toMatch(/neither an environment nor a pool/);
    const needs = await cupola(w, ["run", "record", T, ...S1], {
      stdin: { outcome: "needs-resource", resources: ["pool:stg"], note: "plan written" },
    });
    expect(needs.json.next).toMatchObject({ kind: "phase", phase: "e2e" });
    for (const [id, env] of [
      ["bob-1", "api.stg-1"],
      ["bob-2", "api.stg-2"],
    ] as const)
      await cupola(w, ["append", "--by", "bob"], {
        stdin: { kind: "lock.requested", about: { kind: "project" }, id, resource: `e2e:${env}` },
      });

    const waiting = await cupola(w, ["run", "next", T, ...S1]);
    expect(waiting.json).toMatchObject({
      kind: "waiting",
      reason: "environment",
      holder: "bob",
    });
    let st = await cupola(w, ["status"]);
    // Nothing of the spec stays requested or held while it waits.
    expect(Object.keys(st.json.locks).sort()).toEqual(["e2e:api.stg-1", "e2e:api.stg-2"]);
    expect(st.json.locks["e2e:api.stg-1"].waiting).toEqual([]);
    expect(st.json.locks["run:csv-export/api"]).toBeUndefined();

    // A person frees one of them, with a reason; the phase takes it and is given again with it.
    const denied = await cupola(w, [
      "run",
      "release",
      T,
      "--resource",
      "e2e:api.stg-1",
      "--reason",
      "",
    ]);
    expect(denied.code).toBe(1);
    const freed = await cupola(w, [
      "run",
      "release",
      T,
      "--resource",
      "e2e:api.stg-1",
      "--reason",
      "bob's session is gone",
    ]);
    expect(freed.json.released).toEqual(["bob-1"]);
    const checks = await cupola(w, ["run", "next", T, ...S1]);
    expect(checks.json).toMatchObject({ kind: "phase", phase: "e2e" });
    expect(checks.json.given.locks).toEqual(["api.stg-1"]);
    st = await cupola(w, ["status"]);
    expect(st.json.locks["e2e:api.stg-1"].holder).toMatchObject({ by: { session: "s1" } });
    expect(st.json.requests["bob-1"].released.reason).toBe("bob's session is gone");
    // Needing environments again while holding them is refused; recording the result frees them.
    const again2 = await cupola(w, ["run", "record", T, ...S1], {
      stdin: { outcome: "needs-resource", resources: ["pool:stg"] },
    });
    expect(again2.code).toBe(1);
    const done = await cupola(w, ["run", "record", T, ...S1], {
      stdin: { outcome: "done", note: "1 check passed on api.stg-1" },
    });
    expect(done.json.next).toMatchObject({ kind: "run" });
    st = await cupola(w, ["status"]);
    expect(st.json.locks["e2e:api.stg-1"]).toBeUndefined();
    expect(st.json.locks["e2e:api.stg-2"].holder.id).toBe("bob-2");

    // Every phase is done: G2 opens, and merging it releases the epic.
    const gate = await cupola(w, ["run", "next", T, ...S1]);
    expect(gate.json).toMatchObject({ reason: "gate", gate: "G2", opened: true });
    merge(w, "spec/csv-export/api", "squash");
    await cupola(w, ["sync"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works["csv-export"].state).toBe("done");
    expect(git(w.remote, "show", "main:README.md")).toBe("hello");
  }, 180_000);

  it("passes over the phases a design says do not apply, and refuses a skip it cannot make", async () => {
    const w = await started();
    const seen = await runPhases(
      w,
      ["acceptance", "model", "design", "impl", "mutation", "doc", "review"],
      T,
      undefined,
      { design: { outcome: "done", skip: ["e2e"] } },
    );
    expect(seen).toEqual(["acceptance", "model", "design", "impl", "mutation", "doc", "review"]);
    // No e2e phase: the next thing is the gate.
    const gate = await cupola(w, ["run", "next", T, ...S1]);
    expect(gate.json).toMatchObject({ reason: "gate", gate: "G2", opened: true });
  }, 120_000);

  it("refuses to skip a phase that is not skippable or not later", async () => {
    const w = await started();
    await cupola(w, ["run", "next", T, ...S1]);
    const bad = await cupola(w, ["run", "record", T, ...S1], {
      stdin: { outcome: "done", skip: ["review"] },
    });
    expect(bad.code).toBe(1);
    expect(bad.out + bad.err).toMatch(/cannot be skipped/);
  }, 60_000);

  it("refuses a change to the tests written blind unless the implementation note says why", async () => {
    const w = await started();
    const next = async (phase: string) => {
      const n = await cupola(w, ["run", "next", T, ...S1]);
      expect(n.json.phase, n.out + n.err).toBe(phase);
      return n.json.given;
    };
    const record = () => cupola(w, ["run", "record", T, ...S1], { stdin: { outcome: "done" } });
    const TEST = "test/export.test.txt";

    const acc = await next("acceptance");
    commitWork(acc.worktree, acc.branch, TEST, "it exports csv\n  expect header\n");
    commitWork(acc.worktree, acc.branch, `${acc.notes}/acceptance.md`, "# Acceptance\n");
    expect((await record()).code).toBe(0);
    await next("model");
    expect((await record()).code).toBe(0);
    await next("design");
    expect((await record()).code).toBe(0);

    const impl = await next("impl");
    commitWork(impl.worktree, impl.branch, "src/export.txt", "csv\n");
    commitWork(impl.worktree, impl.branch, `${impl.notes}/impl.md`, NOTE);
    commitWork(impl.worktree, impl.branch, TEST, "it exports csv\n  expect no header\n");
    const changed = await record();
    expect(changed.code).toBe(1);
    expect(changed.out).toMatch(
      /tests written blind changed .*test\/export\.test\.txt.*Acceptance tests changed/,
    );
    const why = `${NOTE}\n## Acceptance tests changed\n\n- ${TEST}: the goal has no header line; the test assumed one.\n`;
    commitWork(impl.worktree, impl.branch, `${impl.notes}/impl.md`, why);
    expect((await record()).code).toBe(0);

    // Tests added around the blind ones change nothing: the mutation phase records as usual.
    const mutation = await next("mutation");
    commitWork(
      mutation.worktree,
      mutation.branch,
      TEST,
      "it exports csv\n  expect no header\nit exports tsv\n",
    );
    expect((await record()).code).toBe(0);
  }, 60_000);
});
