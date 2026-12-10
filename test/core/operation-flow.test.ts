import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { forgetRemotes } from "../../src/git.js";
import { cupola, merge, runPhases, world } from "./world.js";

/**
 * An operation created by an epic's release, and walked to its end by a person, on a bare origin:
 * the release creates the epic's operations in order, a person starts the first, a failure blocks it
 * until it is fixed, a departure keeps its reason, and the second one follows. A person can also create
 * one from a released runbook, and never from one that was not released.
 */

beforeEach(() => forgetRemotes());

const RUNBOOK = `---
kind: runbook
method: 1
id: migrate
title: "Move a tenant to the new schema"
params:
  - name: tenant
    meaning: "which tenant"
---

## Steps

### R1 Back up
- do: backup <tenant>
- check: the file exists
- stop when: the disk is full
- undo: delete the backup

### R2 Migrate
- do: migrate <tenant>
- check: the counts match
- stop when: the counts differ
- undo: restore <tenant>

### R3 Switch
- do: switch <tenant>
- check: the health check passes
- stop when: it fails
- undo: none
`;

const EPIC = (id: string, runbook: string, extra = "") => `---
kind: epic
method: 1
id: ${id}
title: "Migrate the tenants"
specs:
  - id: job
    component: api
    mode: light
    delivery: operation
    operations:
      - runbook: .cupola/runbooks/${runbook}.md
        params: { tenant: a }
${extra}---

# Migrate

## Goals

### E1 A tenant is migrated
- verify: npm test
`;

const STEP = (step: string, result = "ok", extra: Record<string, unknown> = {}) => ({
  stdin: { step, result, ...extra },
});

describe("an operation, from the release to its end", () => {
  it("is created by the release in order, started by a person, blocked by a failure, and ended by its last step", async () => {
    const w = world();
    const file = join(w.base, "migrate.md");
    writeFileSync(
      file,
      EPIC(
        "migrate-tenants",
        "migrate",
        "      - runbook: .cupola/runbooks/migrate.md\n        params: { tenant: b }\n",
      ),
    );
    expect((await cupola(w, ["epic", "new", "migrate-tenants", "--file", file])).code).toBe(0);
    merge(w, "epic/migrate-tenants", "squash");
    await cupola(w, ["sync"]);
    await runPhases(w, undefined, "migrate-tenants/job", {
      ".cupola/runbooks/migrate.md": RUNBOOK,
    });
    const gate = await cupola(w, ["run", "next", "migrate-tenants/job", "--session", "s1"]);
    expect(gate.json).toMatchObject({ gate: "G2", opened: true });
    // Nothing is run before the release: the epic is not released, so there is no operation yet.
    expect((await cupola(w, ["status"])).json.works["migrate-tenants-job-1"]).toBeUndefined();
    merge(w, "spec/migrate-tenants/job", "squash");
    let st = await cupola(w, ["status"]);
    const [first, second] = ["migrate-tenants-job-1", "migrate-tenants-job-2"];
    expect(st.json.works[first as string]).toMatchObject({ kind: "operation", state: "running" });
    const op = (id: string) =>
      st.json.steps.find((s: { work: string }) => s.work === id) as {
        who: string;
        do: string;
        skill?: string;
      };
    expect(op(first as string)).toMatchObject({ who: "person", skill: `cupola-operate ${first}` });
    expect(op(first as string).do).toMatch(/operation ready/);
    expect(op(second as string)).toMatchObject({ who: "none" });
    expect(op(second as string).do).toMatch(new RegExp(`waits for ${first}`));

    // Starting is a person's, and the second waits for the first.
    expect((await cupola(w, ["operation", "start", first as string])).out).toMatch(/--by <person>/);
    const early = await cupola(w, ["operation", "start", second as string, "--by", "alice"]);
    expect(early.out).toMatch(/waits for migrate-tenants-job-1/);
    expect((await cupola(w, ["operation", "step", first as string], STEP("R1"))).out).toMatch(
      /was not started/,
    );
    expect((await cupola(w, ["operation", "start", first as string, "--by", "alice"])).code).toBe(
      0,
    );

    const shown = await cupola(w, ["operation", "show", first as string]);
    expect(shown.json).toMatchObject({ status: "in-progress", next: "R1", released: true });
    expect(shown.json.steps[0]).toMatchObject({ do: "backup a", undo: "delete the backup" });

    // Steps follow the runbook; a step out of order says why, or is refused.
    expect(
      (
        await cupola(
          w,
          ["operation", "step", first as string],
          STEP("R1", "ok", { checks: ["file exists"] }),
        )
      ).code,
    ).toBe(0);
    expect((await cupola(w, ["operation", "step", first as string], STEP("R3"))).out).toMatch(
      /R2 is next.*say why/,
    );
    const failed = await cupola(
      w,
      ["operation", "step", first as string],
      STEP("R2", "failed", { checks: ["counts differ"] }),
    );
    expect(failed.json).toMatchObject({ result: "failed", status: "blocked" });
    st = await cupola(w, ["status"]);
    expect(op(first as string).do).toMatch(/blocked.*fixed.*stop it/);
    expect(st.json.turn.persons.map((m: { id: string }) => m.id)).toEqual([failed.json.message]);
    expect((await cupola(w, ["operation", "step", first as string], STEP("R2"))).out).toMatch(
      /is blocked/,
    );
    expect((await cupola(w, ["choose", failed.json.message, "fixed", "--by", "alice"])).code).toBe(
      0,
    );
    // R2 again, then R3 with a departure and a proposed change to the runbook; it is the last step.
    expect((await cupola(w, ["operation", "step", first as string], STEP("R2"))).code).toBe(0);
    const last = await cupola(
      w,
      ["operation", "step", first as string],
      STEP("R3", "ok", {
        departure: "switched during the quiet hour, not at once",
        propose: "say when to switch",
      }),
    );
    expect(last.json).toMatchObject({ status: "done", next: null });
    st = await cupola(w, ["status"]);
    expect(st.json.works[first as string].state).toBe("done");
    const question = st.json.open.find((m: { id: string }) => m.id === last.json.proposal);
    expect(question).toMatchObject({ blocking: false, recommendation: "epic" });
    expect(question.text).toMatch(/switched during the quiet hour/);
    // The departure is evidence, and the second operation is ready.
    expect(op(second as string).do).toMatch(/operation ready/);
    const evidence = await cupola(w, ["operation", "show", first as string]);
    expect(evidence.json.departures).toEqual([
      { step: "R3", why: "switched during the quiet hour, not at once" },
    ]);
    // Stopped by the hold question is the only other end; here the second one carries on and ends early, with a reason.
    await cupola(w, ["operation", "start", second as string, "--by", "alice"]);
    expect(
      (await cupola(w, ["operation", "step", second as string], STEP("R1", "ok", { last: true })))
        .out,
    ).toMatch(/ending before.*departure/);
    expect(
      (
        await cupola(
          w,
          ["operation", "step", second as string],
          STEP("R1", "ok", { last: true, departure: "nothing else to do for tenant b" }),
        )
      ).json,
    ).toMatchObject({ status: "done" });

    // A person creates an operation from the released runbook, with its parameters.
    const bad = await cupola(w, [
      "operation",
      "new",
      "migrate",
      "--by",
      "alice",
      "--param",
      "color=red",
    ]);
    expect(bad.out).toMatch(/parameter tenant is not given; color is not a parameter/);
    expect((await cupola(w, ["operation", "new", "migrate", "--param", "tenant=c"])).out).toMatch(
      /--by <person>/,
    );
    const made = await cupola(w, [
      "operation",
      "new",
      "migrate",
      "--by",
      "alice",
      "--param",
      "tenant=c",
    ]);
    expect(made.json).toMatchObject({ work: "migrate-run-3", params: { tenant: "c" } });
    st = await cupola(w, ["status"]);
    expect(op("migrate-run-3")).toMatchObject({
      who: "person",
      skill: "cupola-operate migrate-run-3",
    });
  }, 240_000);

  it("refuses an operation from a runbook that was not released", async () => {
    const w = world();
    const file = join(w.base, "later.md");
    writeFileSync(file, EPIC("later-epic", "later"));
    expect((await cupola(w, ["epic", "new", "later-epic", "--file", file])).code).toBe(0);
    const refused = await cupola(w, [
      "operation",
      "new",
      "later",
      "--by",
      "alice",
      "--param",
      "tenant=a",
    ]);
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/epic later-epic, which has not been released/);
    const unknown = await cupola(w, ["operation", "new", "nowhere", "--by", "alice"]);
    expect(unknown.out).toMatch(/no epic's operations declare the runbook nowhere/);
  }, 120_000);
});
