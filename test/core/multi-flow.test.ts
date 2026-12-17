import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { forgetRemotes } from "../../src/git.js";
import {
  acceptEpic,
  commitWork,
  cupola,
  git,
  merge,
  mergeIn,
  NOTE,
  runPhases,
  S1,
  world,
} from "./world.js";

/**
 * Epics with several specs, on bare origins: specs merge into the epic's branch at G2, G3 merges
 * it into the default branch and is the release; a gate that needs several merges; the operations
 * a release creates. The test plays the human and the phase agents, as flow.test.ts does.
 */

beforeEach(() => forgetRemotes());

const front = (specs: string) => `---
kind: epic
method: 1
id: shop
title: "A shopper can pay and is migrated"
specs:
${specs}
---

# Shop

## Goals

### E1 Paying works
- verify: npm test
`;

describe("two specs in one repository, through G3", () => {
  it("merges specs into the epic's branch, releases with G3, and creates the operations", async () => {
    const w = world();
    const file = join(w.base, "shop.md");
    writeFileSync(
      file,
      front(`  - id: pay
    component: api
    goal: "A shopper can pay for the basket"
    mode: light
    delivery: deploy
  - id: migrate
    component: api
    goal: "Existing orders are moved to the new format"
    mode: light
    delivery: operation
    depends_on: [pay]
    operations:
      - runbook: .cupola/runbooks/migrate.md
        params: { tenant: all }`),
    );
    expect((await cupola(w, ["epic", "new", "shop", "--file", file])).code).toBe(0);
    merge(w, "epic/shop", "squash");
    await cupola(w, ["sync"]);

    // Independent specs run together; the dependent one waits for what it depends on.
    const next = await cupola(w, ["run", "next", "shop"]);
    expect(next.json).toMatchObject({ kind: "run", runnable: ["pay"] });
    expect(next.json.specs[1]).toMatchObject({ spec: "migrate", reason: "depends", on: ["pay"] });
    const waiting = await cupola(w, ["status"]);
    expect(waiting.json.steps.map((s: Record<string, string>) => [s.spec, s.who])).toEqual([
      ["pay", "ai"],
      ["migrate", "none"],
    ]);

    // The first spec is cut from the epic's branch, and its G2 targets that branch.
    await runPhases(w, ["note", "build", "verify", "review"], "shop/pay", {
      "src/pay.txt": "pay\n",
    });
    const gate = await cupola(w, ["run", "next", "shop/pay", ...S1]);
    expect(gate.json).toMatchObject({ reason: "gate", gate: "G2", opened: true });
    let st = await cupola(w, ["status"]);
    const g2 = Object.values<Record<string, string>>(st.json.changes).find((c) => c.gate === "G2");
    expect(g2).toMatchObject({ ref: "spec/shop/pay", base: "epic/shop", repo: "origin" });
    expect(st.json.steps[0].do).toMatch(/merge it into epic\/shop/);
    // G2 says what the spec delivers in a person's words, where to try it, and warns of a conflict.
    const g2text = st.json.open.find(
      (m: Record<string, string>) => m.id === gate.json.message,
    ).text;
    expect(g2text).toContain("This spec delivers: A shopper can pay for the basket");
    expect(g2text).toContain('follow "How to try" in');
    expect(g2text).toContain("on the branch spec/shop/pay");
    expect(g2text).toMatch(/may show a conflict, which the AI resolves/);
    expect(g2text).not.toMatch(/\blight\b|delivered by/);
    expect(st.json.labels["spec:shop/pay"]).toBe("waiting at G2");
    expect(st.json.labels["work:shop"]).toBe("waiting at G2 (pay)");

    // Merged into the epic's branch, not main: the spec is done, the epic is not released.
    merge(w, "spec/shop/pay", "squash", "epic/shop");
    await cupola(w, ["sync"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works.shop.state).toBe("running");
    expect(st.json.works.shop.specs.pay.state).toBe("done");
    expect(git(w.remote, "show", "main:README.md")).toBe("hello");
    expect(() => git(w.remote, "cat-file", "-e", "main:src/pay.txt")).toThrow();

    // The runbook spec starts from the epic's branch, so it sees the code it depends on.
    const phase = await cupola(w, ["run", "next", "shop/migrate", ...S1]);
    expect(phase.json).toMatchObject({ kind: "phase", phase: "note" });
    expect(phase.json.given).toMatchObject({ base: "epic/shop", repo: "origin" });
    expect(existsSync(join(phase.json.given.worktree, "src/pay.txt"))).toBe(true);
    commitWork(phase.json.given.worktree, phase.json.given.branch, phase.json.given.note, NOTE);
    await cupola(w, ["run", "record", "shop/migrate", ...S1], { stdin: { outcome: "done" } });
    await runPhases(w, ["build", "verify", "review"], "shop/migrate", {
      ".cupola/runbooks/migrate.md": "# Migrate\n",
    });
    expect((await cupola(w, ["run", "next", "shop/migrate", ...S1])).json.opened).toBe(true);
    merge(w, "spec/shop/migrate", "merge commit", "epic/shop");

    // Main moved on meanwhile, and touched what the epic touched: G3 reports the conflict.
    git(w.human, "fetch", "-q", "origin", "main");
    git(w.human, "checkout", "-q", "-B", "main", "origin/main");
    mkdirSync(join(w.human, "src"), { recursive: true });
    writeFileSync(join(w.human, "src/pay.txt"), "main's pay\n");
    git(w.human, "add", "-A");
    git(w.human, "commit", "-qm", "main moves");
    git(w.human, "push", "-q", "origin", "HEAD:main");
    await cupola(w, ["sync"]);
    const ready = await cupola(w, ["run", "next", "shop"]);
    expect(ready.json).toMatchObject({ kind: "run", epic: { step: "accept" } });
    expect(ready.json.epic.why).toMatch(/checked as a whole/);
    st = await cupola(w, ["status"]);
    expect(st.json.labels["work:shop"]).toBe("being checked as a whole before G3");
    expect(st.json.steps[0].do).toMatch(/^Nothing for you; the AI is checking the epic as a whole/);
    expect(st.json.steps.map((s: Record<string, string>) => [s.spec, s.who])).toEqual([
      [undefined, "ai"],
    ]);

    // The accept phase checks the epic as it will be released: the default branch is taken in first.
    const conflict = await cupola(w, ["run", "accept", "shop", ...S1]);
    expect(conflict.json).toMatchObject({ kind: "conflict", files: ["src/pay.txt"] });
    // Not resolved yet: it is still the same conflict.
    expect((await cupola(w, ["run", "sync", "shop", ...S1])).json.kind).toBe("conflict");
    writeFileSync(join(conflict.json.worktree, "src/pay.txt"), "resolved\n");
    git(conflict.json.worktree, "add", "src/pay.txt");
    expect((await cupola(w, ["run", "sync", "shop", ...S1])).json.kind).toBe("synced");
    const accept = await acceptEpic(w, "shop");
    expect(accept.phase).toMatchObject({
      phase: "accept",
      skill: "cupola-phase-accept",
      worker: "judge",
    });
    expect(accept.phase.given.trees).toHaveLength(1);
    expect(accept.phase.given.trees[0].worktree).toMatch(/hub\.worktrees\/epic-shop$/);
    expect(accept.rec.next).toMatchObject({ kind: "run", step: "open-g3" });

    // G3 opens: one change, the epic's branch into main; merging it is the release.
    const g3 = await cupola(w, ["run", "gate", "shop", ...S1]);
    expect(g3.json).toMatchObject({ reason: "gate", gate: "G3", opened: true });
    expect(g3.json.changes).toHaveLength(1);
    st = await cupola(w, ["status"]);
    expect(st.json.labels["work:shop"]).toBe("waiting at G3");
    expect(st.json.steps[0]).toMatchObject({ who: "person" });
    expect(st.json.steps[0].do).toMatch(/release the epic/);
    // G3 says what it releases: each spec, its merged G2 change, where to try it, and what merging does.
    const g3text = st.json.open.find((m: Record<string, string>) => m.id === g3.json.message).text;
    expect(g3text).toMatch(/holds 2 specs/);
    expect(g3text).toContain("- pay (api): A shopper can pay for the basket. How to try it: ");
    expect(g3text).toContain("- migrate (api): Existing orders are moved to the new format. ");
    expect(g3text).toContain("on the branch epic/shop");
    expect(g3text).not.toMatch(/light|delivered by|G2 merged/);
    expect(g3text).toMatch(/shop\/pay\/note\.md|shop\/pay\/notes\/impl\.md/);
    expect(g3text).toMatch(/After you merge: the epic is released\./);
    expect(st.json.works.shop.state).toBe("running");
    // Asking again opens nothing new.
    expect((await cupola(w, ["run", "gate", "shop", ...S1])).json).toMatchObject({
      kind: "waiting",
      reason: "gate",
    });
    expect(
      Object.values<Record<string, string>>(st.json.changes).filter((c) => c.gate === "G3"),
    ).toHaveLength(1);

    merge(w, "epic/shop", "merge commit");
    await cupola(w, ["sync"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works.shop.state).toBe("done");
    expect(st.json.rejected).toEqual([]);
    // The branches the host did not delete stay on origin: the run says which can be deleted there.
    const released = await cupola(w, ["run", "next", "shop"]);
    expect(released.json.kind).toBe("done");
    expect(released.json.finish.remoteBranches).toEqual(
      expect.arrayContaining(["epic/shop", "spec/shop/pay", "spec/shop/migrate"]),
    );
    expect(released.json.finish.hint).toMatch(/can be deleted on the host: /);
    expect(readFileSync(join(w.human, "src/pay.txt"), "utf8")).toBe("resolved\n");

    // The release created the operation, ready for a person; a second read creates nothing more.
    expect(st.json.works["shop-migrate-1"]).toMatchObject({
      kind: "operation",
      state: "running",
      runbook: ".cupola/runbooks/migrate.md",
      params: { tenant: "all" },
    });
    expect(Object.keys(st.json.works).filter((k) => k.startsWith("shop-"))).toHaveLength(1);
    expect(
      st.json.steps.find((s: Record<string, string>) => s.work === "shop-migrate-1").do,
    ).toMatch(/operation ready: \.cupola\/runbooks\/migrate\.md \(tenant=all\)/);

    // Tidying up after the release removes the specs' and the epic's trees.
    expect(existsSync(join(w.base, "hub.worktrees", "shop--pay"))).toBe(true);
    await cupola(w, ["run", "finish", "shop"]);
    expect(existsSync(join(w.base, "hub.worktrees", "shop--pay"))).toBe(false);
    expect(existsSync(join(w.base, "hub.worktrees", "epic-shop"))).toBe(false);
    st = await cupola(w, ["status"]);
    expect(st.json.steps.find((s: Record<string, string>) => s.work === "shop")).toBeUndefined();
  }, 180_000);

  it("a refused G3 sends a named spec back, and G3 opens again once it is through", async () => {
    const w = world();
    const file = join(w.base, "shop.md");
    writeFileSync(
      file,
      front(`  - id: pay
    component: api
    mode: light
    delivery: deploy
  - id: tax
    component: api
    mode: light
    delivery: deploy`),
    );
    await cupola(w, ["epic", "new", "shop", "--file", file]);
    merge(w, "epic/shop", "fast-forward");
    await cupola(w, ["sync"]);
    expect((await cupola(w, ["run", "next", "shop"])).json.runnable).toEqual(["pay", "tax"]);
    for (const id of ["pay", "tax"]) {
      await runPhases(w, ["note", "build", "verify", "review"], `shop/${id}`, {
        [`src/${id}.txt`]: `${id}\n`,
      });
      await cupola(w, ["run", "next", `shop/${id}`, ...S1]);
      merge(w, `spec/shop/${id}`, "squash", "epic/shop");
    }
    await cupola(w, ["sync"]);
    // A failing goal sends the spec at fault back, and the epic waits for it like for any spec.
    expect((await cupola(w, ["run", "gate", "shop", ...S1])).json).toMatchObject({
      kind: "run",
      step: "accept",
    });
    // It names no environment the project lacks, and a block waits for a person's fix.
    expect((await cupola(w, ["run", "accept", "shop", ...S1])).json.kind).toBe("phase");
    const unknown = await cupola(w, ["run", "record", "shop", ...S1], {
      stdin: { outcome: "needs-resource", resources: ["api.nowhere"] },
    });
    expect(unknown.code).toBe(1);
    const blocked = await cupola(w, ["run", "record", "shop", ...S1], {
      stdin: { outcome: "blocked", note: "E1 has no verify that runs" },
    });
    expect(blocked.json).toMatchObject({ outcome: "blocked", next: { reason: "blocked" } });
    expect((await cupola(w, ["status"])).json.locks["run:shop"]).toBeUndefined();
    await cupola(w, ["choose", blocked.json.message, "fixed", "--by", "alice"]);
    const failed = await acceptEpic(w, "shop", {
      outcome: "redo",
      note: "E1 fails",
      specs: [{ spec: "pay", from: "verify", note: "E1 fails: no header" }],
    });
    expect(failed.rec.next).toMatchObject({ kind: "specs" });
    const again0 = await cupola(w, ["run", "next", "shop/pay", ...S1]);
    expect(again0.json).toMatchObject({ kind: "phase", phase: "verify" });
    expect(again0.json.given.redoReason).toBe("E1 fails: no header");
    commitWork(again0.json.given.worktree, again0.json.given.branch, "src/pay.txt", "pay v2\n");
    await cupola(w, ["run", "record", "shop/pay", ...S1], { stdin: { outcome: "done" } });
    await runPhases(w, ["review"], "shop/pay");
    expect((await cupola(w, ["run", "next", "shop/pay", ...S1])).json.opened).toBe(true);
    merge(w, "spec/shop/pay", "squash", "epic/shop");
    await cupola(w, ["sync"]);
    // The specs passed again: the goals are checked again before G3 opens.
    await acceptEpic(w, "shop");
    expect((await cupola(w, ["run", "gate", "shop", ...S1])).json).toMatchObject({ gate: "G3" });
    const gate = (await cupola(w, ["status"])).json.turn.persons[0];
    await cupola(w, ["choose", gate.id, "reject", "--by", "alice", "--why", "tax is wrong"]);
    let st = await cupola(w, ["status"]);
    expect(st.json.steps[0]).toMatchObject({ who: "ai" });
    expect(st.json.steps[0].do).toMatch(/tax is wrong/);
    expect((await cupola(w, ["run", "next", "shop"])).json.epic).toMatchObject({
      kind: "run",
      step: "redo",
      reason: "tax is wrong",
    });

    const noReason = await cupola(w, ["run", "redo", "shop/tax"]);
    expect(noReason.code).toBe(1);
    const redo = await cupola(w, [
      "run",
      "redo",
      "shop/tax",
      "--from",
      "build",
      "--reason",
      "tax is wrong",
    ]);
    expect(redo.code, redo.err).toBe(0);
    st = await cupola(w, ["status"]);
    expect(st.json.works.shop.specs.tax.state).toBe("running");
    expect(st.json.works.shop.specs.pay.state).toBe("done");
    const again = await cupola(w, ["run", "next", "shop/tax", ...S1]);
    expect(again.json).toMatchObject({ kind: "phase", phase: "build" });
    expect(again.json.given.redoReason).toBe("tax is wrong");
    commitWork(again.json.given.worktree, again.json.given.branch, "src/tax.txt", "tax v2\n");
    await cupola(w, ["run", "record", "shop/tax", ...S1], { stdin: { outcome: "done" } });
    await runPhases(w, ["verify", "review"], "shop/tax");
    expect((await cupola(w, ["run", "next", "shop/tax", ...S1])).json.opened).toBe(true);
    merge(w, "spec/shop/tax", "squash", "epic/shop");
    await cupola(w, ["sync"]);
    await acceptEpic(w, "shop");
    const g3 = await cupola(w, ["run", "gate", "shop", ...S1]);
    expect(g3.json).toMatchObject({ gate: "G3", opened: true });
    merge(w, "epic/shop", "squash");
    await cupola(w, ["sync"]);
    expect((await cupola(w, ["status"])).json.works.shop.state).toBe("done");
  }, 180_000);
});

/** A second repository: a bare origin, the human's clone, and the clone under the hub. */
function withService(w: ReturnType<typeof world>) {
  const remote = join(w.base, "svc.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const human = join(w.base, "svc-human");
  execFileSync("git", ["clone", "-q", remote, human], { stdio: "ignore" });
  git(human, "config", "user.email", "t@example.test");
  git(human, "config", "user.name", "t");
  writeFileSync(join(human, "README.md"), "svc\n");
  git(human, "add", "-A");
  git(human, "commit", "-qm", "init");
  git(human, "push", "-q", "origin", "HEAD:main");
  // The clone the CLI works in sits under the hub, named after the repository.
  const mine = join(w.hub, "svc");
  execFileSync("git", ["clone", "-q", remote, mine], { stdio: "ignore" });
  git(mine, "config", "user.email", "t@example.test");
  git(mine, "config", "user.name", "t");
  git(mine, "config", "cupola.repo", "acme/svc");
  git(mine, "config", "cupola.hub", w.hub);
  git(w.hub, "config", "cupola.repo", "acme/hub");
  mkdirSync(join(w.hub, ".cupola"), { recursive: true });
  writeFileSync(
    join(w.hub, ".cupola/config.json"),
    JSON.stringify({
      version: 1,
      language: "en",
      hub: "acme/hub",
      components: [
        { name: "web", role: "ui", path: "." },
        { name: "svc", role: "service", repo: "acme/svc", path: "." },
      ],
      host: { kind: "git" },
      tracker: { kind: "files" },
    }),
  );
  return { remote, human, mine };
}

describe("two specs in two repositories", () => {
  it("opens one change per repository for G3, and releases only when both are merged", async () => {
    const w = world();
    const svc = withService(w);
    const file = join(w.base, "shop.md");
    writeFileSync(
      file,
      front(`  - id: ui
    component: web
    mode: light
    delivery: deploy
  - id: backend
    component: svc
    mode: light
    delivery: deploy`),
    );
    expect((await cupola(w, ["epic", "new", "shop", "--file", file])).code).toBe(0);
    let st = await cupola(w, ["status"]);
    expect(Object.values<Record<string, string>>(st.json.changes)[0]?.repo).toBe("acme/hub");
    merge(w, "epic/shop", "squash");
    await cupola(w, ["sync"]);

    for (const [id, files] of [
      ["ui", { "src/ui.txt": "ui\n" }],
      ["backend", { "src/api.txt": "api\n" }],
    ] as const) {
      await runPhases(w, ["note", "build", "verify", "review"], `shop/${id}`, files);
      expect((await cupola(w, ["run", "next", `shop/${id}`, ...S1])).json.opened).toBe(true);
    }
    // Each spec works in its component's repository, and its change says which.
    st = await cupola(w, ["status"]);
    const g2 = Object.values<Record<string, string>>(st.json.changes).filter(
      (c) => c.gate === "G2",
    );
    expect(g2.map((c) => [c.ref, c.repo]).sort()).toEqual([
      ["spec/shop/backend", "acme/svc"],
      ["spec/shop/ui", "acme/hub"],
    ]);
    expect(existsSync(join(w.base, "hub.worktrees", "shop--ui"))).toBe(true);
    expect(existsSync(join(w.hub, "svc.worktrees", "shop--backend"))).toBe(true);
    // The service repository got an epic branch of its own, from its default branch.
    expect(git(svc.remote, "rev-parse", "--verify", "refs/heads/epic/shop")).toMatch(
      /^[0-9a-f]{40}$/,
    );

    merge(w, "spec/shop/ui", "squash", "epic/shop");
    mergeIn(svc.human, "spec/shop/backend", "squash", "epic/shop");
    await cupola(w, ["sync"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works.shop.specs.ui.state).toBe("done");
    expect(st.json.works.shop.specs.backend.state).toBe("done");
    expect(st.json.works.shop.state).toBe("running");

    // G3: a change in each repository, opened together; the gate is answered by both merges.
    await acceptEpic(w, "shop");
    const g3 = await cupola(w, ["run", "gate", "shop", ...S1]);
    expect(g3.json).toMatchObject({ gate: "G3", opened: true });
    expect(g3.json.changes.map((c: Record<string, string>) => c.repo).sort()).toEqual([
      "acme/hub",
      "acme/svc",
    ]);
    merge(w, "epic/shop", "squash");
    await cupola(w, ["sync"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works.shop.state).toBe("running");
    mergeIn(svc.human, "epic/shop", "merge commit");
    await cupola(w, ["sync"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works.shop.state).toBe("done");
    expect(st.json.rejected).toEqual([]);

    await cupola(w, ["run", "finish", "shop"]);
    expect(existsSync(join(w.hub, "svc.worktrees", "shop--backend"))).toBe(false);
    expect(git(svc.mine, "branch", "--list", "spec/*")).toBe("");
  }, 240_000);
});

describe("a spec at G2 whose base moved", () => {
  /** Two independent light specs, both through their phases and at G2; the first one is merged into the epic's branch. */
  async function twoAtG2(taxFile: string) {
    const w = world();
    const file = join(w.base, "shop.md");
    writeFileSync(
      file,
      front(`  - id: pay
    component: api
    mode: light
    delivery: deploy
  - id: tax
    component: api
    mode: light
    delivery: deploy`),
    );
    expect((await cupola(w, ["epic", "new", "shop", "--file", file])).code).toBe(0);
    merge(w, "epic/shop", "squash");
    await cupola(w, ["sync"]);
    const phases = ["note", "build", "verify", "review"];
    await runPhases(w, phases, "shop/pay", { "src/pay.txt": "pay\n", "src/shared.txt": "pay\n" });
    await runPhases(w, phases, "shop/tax", { [taxFile]: "tax\n" });
    for (const spec of ["pay", "tax"])
      expect((await cupola(w, ["run", "next", `shop/${spec}`, ...S1])).json.opened).toBe(true);
    merge(w, "spec/shop/pay", "squash", "epic/shop");
    await cupola(w, ["sync"]);
    return w;
  }

  it("shows the hint in status, takes a clean base in, verifies again and reopens the gate", async () => {
    const w = await twoAtG2("src/tax.txt");
    const st = await cupola(w, ["status"]);
    const step = st.json.steps.find((s: Record<string, string>) => s.spec === "tax");
    expect(step.do).toMatch(/The base moved: `cupola-run` will take it in/);

    // The base is taken in and pushed; the spec goes back to verify, with what came in as the reason.
    const next = await cupola(w, ["run", "next", "shop/tax", ...S1]);
    expect(next.json).toMatchObject({ kind: "phase", phase: "verify" });
    expect(next.json.given.redoReason).toMatch(/base epic\/shop moved.*src\/pay\.txt/);
    expect(existsSync(join(next.json.given.worktree, "src/pay.txt"))).toBe(true);
    expect(git(w.remote, "show", "spec/shop/tax:src/pay.txt")).toBe("pay");
    expect(git(w.remote, "log", "-1", "--format=%s", "spec/shop/tax")).toBe(
      "Take in epic/shop (done by the AI; no behavior of this spec changed except where the notes say)",
    );
    const after = await cupola(w, ["status"]);
    expect(after.json.steps.find((s: Record<string, string>) => s.spec === "tax").do).not.toMatch(
      /base moved/,
    );

    await cupola(w, ["run", "record", "shop/tax", ...S1], { stdin: { outcome: "done" } });
    await runPhases(w, ["review"], "shop/tax");
    const gate = await cupola(w, ["run", "next", "shop/tax", ...S1]);
    expect(gate.json).toMatchObject({ reason: "gate", gate: "G2", opened: true });
    // The reopened gate says what came in with the base, in the subject lines of its commits.
    const text = (await cupola(w, ["status", "--json"])).json.open.find(
      (m: { id: string }) => m.id === gate.json.message,
    ).text;
    expect(text).toMatch(/Changed since you last saw it: .*\S/);
    expect(text).not.toMatch(/since the refusal/);
    // Nothing is ahead any more: the gate waits.
    expect((await cupola(w, ["run", "next", "shop/tax", ...S1])).json).toMatchObject({
      kind: "waiting",
      reason: "gate",
    });
  }, 180_000);

  it("returns a conflict at the gate, finishes with run sync, then verifies again", async () => {
    const w = await twoAtG2("src/shared.txt");
    const conflict = await cupola(w, ["run", "next", "shop/tax", ...S1]);
    expect(conflict.json).toMatchObject({
      kind: "conflict",
      files: ["src/shared.txt"],
      from: "epic/shop",
    });
    // Not resolved yet: still the same conflict, and the spec stays at its gate.
    expect((await cupola(w, ["run", "sync", "shop/tax", ...S1])).json.kind).toBe("conflict");
    writeFileSync(join(conflict.json.worktree, "src/shared.txt"), "pay and tax\n");
    git(conflict.json.worktree, "add", "src/shared.txt");
    const synced = await cupola(w, ["run", "sync", "shop/tax", ...S1]);
    expect(synced.json).toMatchObject({ kind: "synced", redo: "verify" });
    // Running sync again changes nothing more.
    expect((await cupola(w, ["run", "sync", "shop/tax", ...S1])).json.redo).toBeUndefined();

    const next = await cupola(w, ["run", "next", "shop/tax", ...S1]);
    expect(next.json).toMatchObject({ kind: "phase", phase: "verify" });
    expect(next.json.given.redoReason).toMatch(/moved and was taken in at G2/);
    expect(next.json.given.redoReason).toMatch(/refresh every note that cites test counts/);
    expect(next.json.given.baseMoved).toMatch(/refresh every note/);
    expect(git(w.remote, "show", "spec/shop/tax:src/shared.txt")).toBe("pay and tax");
    await cupola(w, ["run", "record", "shop/tax", ...S1], { stdin: { outcome: "done" } });
    await runPhases(w, ["review"], "shop/tax");
    expect((await cupola(w, ["run", "next", "shop/tax", ...S1])).json).toMatchObject({
      reason: "gate",
      gate: "G2",
      opened: true,
    });
  }, 180_000);
});
