import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";
import { initSpecJson, readBlock, reassertBlock } from "../src/spec.js";
import { fakeHost } from "./fake-host.js";

const EPIC = `---
kind: epic
method: 1
id: shared-lists
title: Owners share lists by email
cases: [lists-cannot-be-shared]
compatibility: not-required
specs:
  - component: api
---

# Owners share lists by email

## U1 Share a list

### X1 Share with someone who has an account
- given: Ana owns "Groceries"
- when: Ana shares it with sam@example.com
- then: Sam has it
- verify: acceptance api

### E1 An owner can share a list by email
- examples: X1
- covers: lists-cannot-be-shared#S1
- verify: acceptance api

<!-- precise layer -->
`;

const INIT = `{
  "feature_name": "{{FEATURE_NAME}}",
  "created_at": "{{TIMESTAMP}}",
  "updated_at": "{{TIMESTAMP}}",
  "language": "ja",
  "phase": "initialized",
  "approvals": { "requirements": { "generated": false, "approved": false } },
  "ready_for_implementation": false
}
`;

const BLOCK = { method: 1, epic: "shared-lists", component: "api", contracts: {} };

describe("a spec's spec.json", () => {
  it("is the engine's template with the language and Cupola's block", () => {
    const json = JSON.parse(
      initSpecJson(INIT, "shared-lists-api", "en", "2026-11-20T00:00:00Z", BLOCK),
    );
    expect(json).toMatchObject({
      feature_name: "shared-lists-api",
      created_at: "2026-11-20T00:00:00Z",
      language: "en",
      phase: "initialized",
      cupola: BLOCK,
    });
  });

  it("gets its block back when an engine skill drops or changes it", () => {
    const written = initSpecJson(INIT, "shared-lists-api", "en", "t", {
      ...BLOCK,
      contracts: { C1: 2 },
    });
    expect(reassertBlock("spec.json", written, BLOCK)).toBeUndefined();
    const { cupola: _, ...dropped } = JSON.parse(written);
    const restored = reassertBlock("spec.json", JSON.stringify(dropped), {
      ...BLOCK,
      contracts: { C1: 3 },
    });
    expect(readBlock("spec.json", restored ?? "")).toEqual({ ...BLOCK, contracts: { C1: 3 } });
    // A changed block is put back, keeping the revisions the spec was created with.
    const changed = JSON.stringify({
      ...JSON.parse(written),
      cupola: { ...BLOCK, component: "web", contracts: { C1: 2 } },
    });
    expect(readBlock("spec.json", reassertBlock("spec.json", changed, BLOCK) ?? "")).toEqual({
      ...BLOCK,
      contracts: { C1: 2 },
    });
  });

  it("leaves a block alone whose keys an engine skill only reordered", () => {
    const written = initSpecJson(INIT, "shared-lists-api", "en", "t", {
      ...BLOCK,
      contracts: { C1: 1, C2: 2 },
    });
    const json = JSON.parse(written);
    const reordered = JSON.stringify({
      ...json,
      cupola: { contracts: { C2: 2, C1: 1 }, component: "api", epic: "shared-lists", method: 1 },
    });
    expect(reassertBlock("spec.json", reordered, BLOCK)).toBeUndefined();
  });

  it("keeps the method of work in flight", () => {
    const written = initSpecJson(INIT, "shared-lists-api", "en", "t", BLOCK);
    const changed = JSON.stringify({
      ...JSON.parse(written),
      cupola: { ...BLOCK, component: "web" },
    });
    const restored = reassertBlock("spec.json", changed, { ...BLOCK, method: 2 });
    expect(readBlock("spec.json", restored ?? "")?.method).toBe(1);
  });

  it("is not Cupola's without a block, and an invalid block is an error", () => {
    expect(readBlock("spec.json", INIT)).toBeUndefined();
    expect(() => readBlock("spec.json", JSON.stringify({ cupola: { epic: "x" } }))).toThrow(
      /cupola block is invalid/,
    );
  });
});

describe("an epic with one spec", () => {
  it("is created after the start gate, runs as its spec, and takes the spec's statuses", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const base = mkdtempSync(join(tmpdir(), "cupola-spec-"));
    const remote = join(base, "remote.git");
    const dir = join(base, "app");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    execFileSync("git", ["clone", "-q", remote, dir], { stdio: "ignore" });
    git(dir, "config", "user.email", "ana@example.com");
    git(dir, "config", "user.name", "Ana");
    mkdirSync(join(dir, ".cupola"));
    writeFileSync(
      join(dir, ".cupola", "config.json"),
      JSON.stringify({
        version: 1,
        language: "en",
        hub: "acme/app",
        components: [{ name: "api", role: "API" }],
        host: { kind: "github" },
        tracker: { kind: "files" },
        engine: { kind: "cc-sdd" },
        review: { reviewer: "subagent" },
      }),
    );
    mkdirSync(join(dir, ".kiro", "settings", "templates", "specs"), { recursive: true });
    writeFileSync(join(dir, ".kiro", "settings", "templates", "specs", "init.json"), INIT);
    mkdirSync(join(dir, ".cupola/epics", "shared-lists"), { recursive: true });
    writeFileSync(join(dir, ".cupola/epics", "shared-lists", "epic.md"), EPIC);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "init, and the agreed epic");
    git(dir, "push", "-q", "origin", "HEAD:main");
    git(dir, "remote", "set-head", "origin", "main");
    const host = fakeHost();
    const cupola = async (cwd: string, ...argv: string[]) => {
      const out: string[] = [];
      const code = await main([...argv, "--json"], {
        out: (l) => out.push(l),
        err: (l) => out.push(l),
        cwd,
        env: { CUPOLA_SESSION: "s1" },
        host: () => host,
        now: () => new Date("2026-11-20T09:00:00Z"),
      });
      if (code !== 0) throw new Error(out.join("\n"));
      return JSON.parse(out.join("\n"));
    };

    // Agreed, no spec yet: the epic run creates it.
    expect(await cupola(dir, "status", "shared-lists")).toMatchObject({
      work: { kind: "epic", id: "shared-lists" },
      status: "ai-working",
      next: { command: "cupola-epic-run shared-lists" },
    });

    const w = (await cupola(dir, "worktree", "shared-lists-api")).path as string;
    await expect(
      cupola(w, "spec", "init", "shared-lists-web", "--epic", "shared-lists"),
    ).rejects.toThrow(/is created on cupola\/shared-lists-web/);
    await expect(cupola(w, "spec", "init", "shared-lists-api", "--epic", "lists")).rejects.toThrow(
      /epics\/lists\/epic.md is not on this branch/,
    );
    expect(
      await cupola(w, "spec", "init", "shared-lists-api", "--epic", "shared-lists"),
    ).toMatchObject({ spec: "shared-lists-api", component: "api", created: true });
    expect(
      await cupola(w, "spec", "init", "shared-lists-api", "--epic", "shared-lists"),
    ).toMatchObject({ created: false });
    const specJson = join(w, ".kiro", "specs", "shared-lists-api", "spec.json");
    expect(JSON.parse(readFileSync(specJson, "utf8")).cupola).toEqual({ ...BLOCK, revision: 1 });
    expect(git(w, "log", "-1", "--format=%s", "origin/cupola/shared-lists-api")).toBe(
      "spec: init shared-lists-api",
    );

    // The epic now takes its spec's status, and names the spec.
    expect(await cupola(dir, "status", "shared-lists")).toMatchObject({
      work: { kind: "epic", id: "shared-lists" },
      spec: "shared-lists-api",
      status: "ai-working",
      next: { command: "cupola-spec-run shared-lists-api" },
    });
    expect(await cupola(dir, "status", "shared-lists-api")).toMatchObject({
      work: { kind: "spec", id: "shared-lists-api", component: "api" },
      status: "ai-working",
    });

    // The run: full mode, with the acceptance check of an epic with one spec.
    const next = await cupola(w, "run", "next", "shared-lists-api");
    expect(next).toMatchObject({
      phase: "acceptance",
      skill: "cupola-spec-design",
      given: {
        work: { kind: "spec", mode: "full", epic: "shared-lists", component: "api" },
        document: ".kiro/specs/shared-lists-api/spec.json",
        epic: ".cupola/epics/shared-lists/epic.md",
        spec: ".kiro/specs/shared-lists-api",
        notes: ".cupola/runs/shared-lists-api/notes",
      },
    });
    expect(next.given.templates["changes/spec"]).toMatch(/changes\/spec\.md$/);
    const record = JSON.parse(
      readFileSync(join(w, ".cupola", "runs", "shared-lists-api", "record.json"), "utf8"),
    );
    expect(record.phases.map((p: { name: string; state: string }) => p.state)).toEqual([
      "running",
      ...Array(8).fill("pending"),
    ]);

    // An engine skill rewrites spec.json without the block; recording puts it back.
    const { cupola: _, ...dropped } = JSON.parse(readFileSync(specJson, "utf8"));
    writeFileSync(specJson, JSON.stringify(dropped));
    git(w, "commit", "-qam", "engine rewrote spec.json");
    git(w, "push", "-q");
    writeFileSync(
      join(w, next.given.outcome),
      JSON.stringify({ phase: "acceptance", result: "done", note: "1 test from X1" }),
    );
    expect(
      await cupola(w, "run", "record", "shared-lists-api", "--outcome", next.given.outcome),
    ).toEqual({ continue: true });
    expect(JSON.parse(readFileSync(specJson, "utf8")).cupola).toEqual({ ...BLOCK, revision: 1 });
    expect(git(w, "status", "--porcelain")).toBe("");

    // Acceptance tests carry the epic's IDs, which must exist.
    writeFileSync(
      join(w, "share.test.ts"),
      [
        "// @req shared-lists#X1",
        'it("shares with an account", () => {});',
        "// @req shared-lists#X9",
        'it("shares nothing", () => {});',
        "// @req lists#E1",
        'it("lists", () => {});',
      ].join("\n"),
    );
    git(w, "add", "share.test.ts");
    const checked = await cupola(w, "check").catch((e: Error) => JSON.parse(e.message));
    expect(checked.problems.map((p: { message: string }) => p.message)).toEqual([
      "@req shared-lists#X9: epic shared-lists has no X9",
      "@req lists#E1: no .cupola/epics/lists/epic.md",
    ]);
    git(w, "rm", "-q", "--cached", "share.test.ts");

    // A phase that broke spec.json stops the record before anything is written.
    const design = await cupola(w, "run", "next", "shared-lists-api");
    expect(design.phase).toBe("design");
    const recordFile = join(w, ".cupola", "runs", "shared-lists-api", "record.json");
    const before = readFileSync(recordFile, "utf8");
    writeFileSync(specJson, "{ broken");
    writeFileSync(
      join(w, design.given.outcome),
      JSON.stringify({ phase: "design", result: "done", note: "3 tasks" }),
    );
    await expect(
      cupola(w, "run", "record", "shared-lists-api", "--outcome", design.given.outcome),
    ).rejects.toThrow(/repair it before recording the outcome/);
    expect(readFileSync(recordFile, "utf8")).toBe(before);
    expect(readFileSync(join(w, design.given.outcome), "utf8")).toContain('"design"');

    // Released: once the spec's change is merged, the epic is done, wherever its branch is.
    host.changes.set("cupola/shared-lists-api", {
      number: 9,
      url: "https://example.com/9",
      state: "merged",
      draft: false,
      base: "main",
      title: "",
      body: "",
    });
    expect(await cupola(dir, "status", "shared-lists")).toMatchObject({
      spec: "shared-lists-api",
      status: "done",
    });

    // Merged into main with its branch gone, the spec is found on origin's main, which the
    // main checkout has not pulled.
    git(w, "checkout", "-q", "--", ".");
    git(w, "push", "-q", "origin", "HEAD:main");
    git(w, "push", "-q", "origin", "--delete", "cupola/shared-lists-api");
    git(dir, "worktree", "remove", "--force", w);
    git(dir, "branch", "-q", "-D", "cupola/shared-lists-api");
    expect(await cupola(dir, "status", "shared-lists-api")).toMatchObject({
      work: { kind: "spec", id: "shared-lists-api" },
      status: "done",
    });
  });
});
