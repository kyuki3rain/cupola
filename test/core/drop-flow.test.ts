import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { forgetRemotes } from "../../src/git.js";
import { commitWork, cupola, git, merge, runPhases, S1, type World, world } from "./world.js";

/**
 * A rethink drops one of two specs (docs/model.md, "Rethink"): the spec ends, the revised epic
 * does not list it, and the epic that is left has one spec, so that spec's G2 is the release and
 * there is no G3. The test plays the person (`alice`) and the AI.
 */

beforeEach(() => forgetRemotes());

const doc = (specs: string[]) => `---
kind: epic
method: 1
id: shop
title: "A shopper can pay and keep a wish list"
specs:
${specs.join("\n")}
---

# Shop

## Goals

### E1 Paying works
- verify: npm test
`;

const PAY = `  - id: pay
    component: api
    goal: "A shopper can pay for the basket"
    mode: light
    delivery: deploy`;
const WISH = `  - id: wish
    component: api
    goal: "A shopper can keep a wish list"
    mode: light
    delivery: deploy`;

async function rethink(w: World) {
  const said = await cupola(w, ["say", "work:shop", "--by", "alice", "--text", "wait, rethink"]);
  const shown = await cupola(w, ["interpret", said.json.id], {
    stdin: { reading: "hold", text: "Recorded as a hold on shop." },
  });
  expect((await cupola(w, ["choose", shown.json.message, "confirm", "--by", "alice"])).code).toBe(
    0,
  );
  const asked = await cupola(w, ["ask", "work:shop", "--kind", "hold-question"], {
    stdin: { recommendation: "rethink" },
  });
  const chosen = await cupola(w, ["choose", asked.json.message, "rethink", "--by", "alice"]);
  expect(chosen.code, chosen.err).toBe(0);
}

describe("a rethink drops a spec", () => {
  it("ends the spec, tidies its branch, and leaves the other spec as the release", async () => {
    const w = world();
    const file = join(w.base, "shop.md");
    writeFileSync(file, doc([PAY, WISH]));
    expect((await cupola(w, ["epic", "new", "shop", "--file", file])).code).toBe(0);
    merge(w, "epic/shop", "squash");
    await cupola(w, ["sync"]);

    // pay reaches its G2 (into the epic's branch); wish has only started.
    await runPhases(w, ["note", "build", "verify", "review"], "shop/pay", { "src/pay.txt": "p\n" });
    const g2 = await cupola(w, ["run", "next", "shop/pay", ...S1]);
    expect(g2.json).toMatchObject({ reason: "gate", gate: "G2", opened: true });
    const wish = await cupola(w, ["run", "next", "shop/wish", ...S1]);
    commitWork(wish.json.given.worktree, wish.json.given.branch, wish.json.given.note, "# note\n");
    await cupola(w, ["run", "record", "shop/wish", ...S1], { stdin: { outcome: "done" } });
    const wishTree = wish.json.given.worktree as string;
    expect(existsSync(wishTree)).toBe(true);

    await rethink(w);
    let st = await cupola(w, ["status"]);
    expect(st.json.works.shop).toMatchObject({ state: "before-g1", rethinking: true });

    // Dropping needs the spec out of the revised document, and every spec a decision.
    writeFileSync(file, doc([PAY, WISH]));
    const still = await cupola(w, [
      "epic",
      "revise",
      "shop",
      "--file",
      file,
      "--spec",
      "pay=keep,wish=drop",
    ]);
    expect(still.out + still.err).toMatch(/spec wish is dropped but still in the revised epic/);
    writeFileSync(file, doc([PAY]));
    git(w.hub, "pull", "-q", "origin", "main");
    const revised = await cupola(w, [
      "epic",
      "revise",
      "shop",
      "--file",
      file,
      "--spec",
      "pay=keep,wish=drop",
    ]);
    expect(revised.json, revised.err).toMatchObject({ reopened: true });
    // The new start gate does not claim a refusal: it says it replaces the plan after the pause.
    const g1 = (await cupola(w, ["status"])).json.open.find(
      (m: { id: string }) => m.id === revised.json.gate,
    );
    expect(g1.text).not.toMatch(/attempt|refused/);
    expect(g1.text).toContain("This replaces the earlier plan after your pause");
    expect(g1.text).toContain(
      "Plan: A shopper can pay and keep a wish list; specs: pay (A shopper can pay for the basket).",
    );

    st = await cupola(w, ["status"]);
    expect(st.json.rejected).toEqual([]);
    expect(st.json.works.shop.specs.wish.state).toBe("dropped");
    // pay's G2 change was against the epic's branch; with one spec left it is sent back to be opened against main.
    const changes = Object.values<Record<string, string>>(st.json.changes);
    expect(changes.filter((c) => c.gate === "G2" && c.status === "open")).toEqual([]);

    merge(w, "epic/shop", "merge commit");
    await cupola(w, ["sync"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works.shop.state).toBe("running");
    // wish is no part of the epic's plan: only pay runs.
    const next = await cupola(w, ["run", "next", "shop"]);
    expect(next.json).toMatchObject({ kind: "run", runnable: ["pay"] });
    expect(next.json.specs.map((s: { spec: string }) => s.spec)).toEqual(["pay"]);
    expect(st.json.steps.map((s: Record<string, string>) => s.spec)).toEqual(["pay"]);
    expect(st.json.labels["work:shop"] ?? "running").not.toMatch(/wish/);

    // pay goes on: verify again, then G2 against main, and its merge is the release (no G3).
    expect((await cupola(w, ["run", "next", "shop/pay", ...S1])).json).toMatchObject({
      kind: "phase",
      phase: "verify",
    });
    await cupola(w, ["run", "record", "shop/pay", ...S1], { stdin: { outcome: "done" } });
    await runPhases(w, ["review"], "shop/pay");
    const gate = await cupola(w, ["run", "next", "shop/pay", ...S1]);
    expect(gate.json).toMatchObject({ reason: "gate", gate: "G2", opened: true });
    st = await cupola(w, ["status"]);
    const open = Object.values<Record<string, string>>(st.json.changes).find(
      (c) => c.gate === "G2" && c.status === "open",
    );
    expect(open?.base).toBeUndefined();
    merge(w, "spec/shop/pay", "squash");
    await cupola(w, ["sync"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works.shop.state).toBe("done");
    expect(st.json.works.shop.specs.wish.state).toBe("dropped");
    expect(
      Object.values<Record<string, string>>(st.json.changes).some((c) => c.gate === "G3"),
    ).toBe(false);

    // run finish removes the dropped spec's worktree and branch, with the rest.
    const finished = await cupola(w, ["run", "finish", "shop"]);
    expect(finished.code, finished.err).toBe(0);
    expect(finished.json.removed.join("\n")).toContain("spec/shop/wish");
    expect(existsSync(wishTree)).toBe(false);
  }, 180_000);

  it("refuses to drop an accepted spec, and an accepted spec left alone on the epic's branch", async () => {
    const w = world();
    const file = join(w.base, "shop.md");
    writeFileSync(file, doc([PAY, WISH]));
    await cupola(w, ["epic", "new", "shop", "--file", file]);
    merge(w, "epic/shop", "squash");
    await cupola(w, ["sync"]);
    await runPhases(w, ["note", "build", "verify", "review"], "shop/pay", { "src/pay.txt": "p\n" });
    await cupola(w, ["run", "next", "shop/pay", ...S1]);
    merge(w, "spec/shop/pay", "squash", "epic/shop");
    await cupola(w, ["sync"]);
    await rethink(w);
    writeFileSync(file, doc([WISH]));
    git(w.hub, "pull", "-q", "origin", "main");
    const accepted = await cupola(w, [
      "epic",
      "revise",
      "shop",
      "--file",
      file,
      "--spec",
      "pay=drop,wish=keep",
    ]);
    expect(accepted.out + accepted.err).toMatch(/spec pay is accepted.*keep it, or redo it/);
    // Kept, the accepted spec would be left on the epic's branch with no G3 to release it.
    writeFileSync(file, doc([PAY]));
    const alone = await cupola(w, [
      "epic",
      "revise",
      "shop",
      "--file",
      file,
      "--spec",
      "pay=keep,wish=drop",
    ]);
    expect(alone.out + alone.err).toMatch(/spec pay is accepted into the epic's branch.*redo it/);
  }, 180_000);
});
