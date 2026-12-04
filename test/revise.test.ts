import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseEpic } from "../src/epic.js";
import { main } from "../src/main.js";
import { revisionsOf, specNamesOf } from "../src/spec.js";
import { fakeHost } from "./fake-host.js";

const epic = (revisions = "") => `---
kind: epic
method: 1
id: shared-lists
title: Owners share lists by email
cases: [lists-cannot-be-shared]
compatibility: not-required
specs:
  - component: api
  - component: web
    after: [api]
---

# Owners share lists by email

<!-- precise layer -->

## Revisions
${revisions}`;

const R2 = `
### R2 Sharing answers with the share's status
- changed: C1
- from: card shared-lists-api#1
- api: redesign
- web: continue
`;
const R3 = `
### R3 The web part moves to a later epic
- changed: E2
- api: continue
- web: drop
`;

const INIT = `{
  "feature_name": "{{FEATURE_NAME}}",
  "language": "en",
  "approvals": { "tasks": { "approved": false } }
}
`;

const CASE = `---
kind: case
method: 1
id: lists-cannot-be-shared
title: I can't share my grocery list
filed: 2026-11-17
impact: confirmed
---

## Problem

Ana cannot share "Groceries".

## Solved when

- S1 Sam sees "Groceries"

## Log
`;

describe("revisions of an epic", () => {
  it("are read with each component's plan, and follow-up specs are named in order", () => {
    const revisions = revisionsOf(parseEpic(epic(R2 + R3)));
    expect(revisions.map((r) => [r.n, r.from, Object.fromEntries(r.plans)])).toEqual([
      [2, "shared-lists-api#1", { api: "redesign", web: "continue" }],
      [3, undefined, { api: "continue", web: "drop" }],
    ]);
    expect(
      specNamesOf("e", [{ component: "api" }, { component: "web" }, { component: "api" }]),
    ).toEqual([
      { name: "e-api", component: "api" },
      { name: "e-web", component: "web" },
      { name: "e-api-2", component: "api" },
    ]);
  });
});

describe("a running epic", () => {
  it("waits for a revision under agreement, takes it in once agreed, and can be aborted", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const base = mkdtempSync(join(tmpdir(), "cupola-revise-"));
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
        components: [
          { name: "api", role: "API" },
          { name: "web", path: "web", role: "Web" },
        ],
        host: { kind: "github" },
        tracker: { kind: "files" },
        engine: { kind: "cc-sdd" },
        review: { reviewer: "subagent" },
      }),
    );
    mkdirSync(join(dir, ".kiro", "settings", "templates", "specs"), { recursive: true });
    writeFileSync(join(dir, ".kiro", "settings", "templates", "specs", "init.json"), INIT);
    mkdirSync(join(dir, ".cupola/epics", "shared-lists"), { recursive: true });
    writeFileSync(join(dir, ".cupola/epics", "shared-lists", "epic.md"), epic());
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
    const file = (name: string, text: string) => {
      const path = join(base, name);
      writeFileSync(path, text);
      return path;
    };
    writeFileSync(join(base, "case.md"), CASE);
    await cupola(dir, "work", "file", "--body-file", join(base, "case.md"));

    await cupola(dir, "epic", "branch", "shared-lists");
    const paths: Record<string, string> = {};
    for (const c of ["api", "web"]) {
      const spec = `shared-lists-${c}`;
      paths[c] = (await cupola(dir, "worktree", spec, "--from", "origin/epic/shared-lists"))
        .path as string;
      await cupola(paths[c] as string, "spec", "init", spec, "--epic", "shared-lists");
      await cupola(
        paths[c] as string,
        "change",
        "open",
        spec,
        "--title",
        spec,
        "--body-file",
        file("body.md", "In progress.\n"),
      );
    }
    const api = paths.api as string;
    const runPhase = async (phase: string) => {
      const next = await cupola(api, "run", "next", "shared-lists-api");
      expect(next.phase).toBe(phase);
      writeFileSync(
        join(api, next.given.outcome),
        JSON.stringify({ phase, result: "done", note: phase }),
      );
      await cupola(api, "run", "record", "shared-lists-api", "--outcome", next.given.outcome);
    };
    await runPhase("acceptance");
    await runPhase("design");

    // impl finds the contract cannot hold: a card, answered "revise the epic".
    const cards = join(api, ".cupola", "runs", "shared-lists-api", "cards");
    mkdirSync(cards, { recursive: true });
    writeFileSync(
      join(cards, "1-contract.md"),
      "---\nkind: card\nmethod: 1\ncard: 1\ntype: direction\noptions:\n  A: revise-epic\n  B: abort\nanswer: A\n---\n\n# Revise?\n",
    );
    git(api, "add", ".");
    git(api, "commit", "-qm", "decide: card 1");
    git(api, "push", "-q");
    expect((await cupola(api, "run", "next", "shared-lists-api")).stopped).toBe("blocked");

    // The revision is drafted and its epic change is open: the api spec waits; the web spec goes on.
    const draft = (await cupola(dir, "worktree", "shared-lists")).path as string;
    writeFileSync(join(draft, ".cupola/epics", "shared-lists", "epic.md"), epic(R2));
    git(draft, "commit", "-qam", "epic: shared-lists R2");
    await cupola(
      draft,
      "change",
      "open",
      "shared-lists",
      "--title",
      "Epic revision",
      "--body-file",
      file("revise.md", "## To agree\n\n- R2\n"),
      "--ready",
    );
    // Only a human agreeing the revision moves it: their turn, at the epic's change.
    const waits = await cupola(dir, "status", "shared-lists-api");
    expect(waits).toMatchObject({
      status: "waiting",
      turn: "human",
      next: { kind: "gate", command: "cupola-epic-run shared-lists" },
    });
    expect(waits.next.text).toContain("R2 of shared-lists plans to redesign it");
    expect(waits.next.text).toContain("merge its change to agree");
    expect((await cupola(dir, "status", "shared-lists-web")).status).not.toBe("waiting");
    expect(await cupola(api, "run", "next", "shared-lists-api")).toMatchObject({
      stopped: "waiting",
      note: "R2 of shared-lists, under agreement, plans to redesign it",
    });

    // Agreed: the api spec takes R2 in and goes back to its design.
    git(draft, "push", "-q", "origin", "HEAD:main");
    const change = host.changes.get("cupola/shared-lists");
    if (change) change.state = "merged";
    // Before the run takes R2 in, its status already shows where it will resume.
    const before = await cupola(dir, "status", "shared-lists-api");
    expect(before).toMatchObject({ status: "ai-working", run: { phase: "acceptance" } });
    expect(before.next.text).toContain("R2 of shared-lists, agreed, redesigns it");
    const redo = await cupola(api, "run", "next", "shared-lists-api");
    expect(redo.phase).toBe("acceptance");
    const record = JSON.parse(
      readFileSync(join(api, ".cupola", "runs", "shared-lists-api", "record.json"), "utf8"),
    );
    expect(record.phases.map((p: { state: string }) => p.state).slice(0, 3)).toEqual([
      "running",
      "redo",
      "pending",
    ]);
    expect(record.events.find((e: { what: string }) => e.what === "revised")).toMatchObject({
      note: "R2: redesign",
    });
    const block = JSON.parse(
      readFileSync(join(api, ".kiro", "specs", "shared-lists-api", "spec.json"), "utf8"),
    ).cupola;
    expect(block.revision).toBe(2);
    expect(readFileSync(join(api, ".cupola/epics", "shared-lists", "epic.md"), "utf8")).toContain(
      "### R2",
    );
    expect(git(api, "status", "--porcelain")).toBe("");

    // R3 drops the web spec: its run stops, and its change is closed by hand of the epic's run.
    writeFileSync(join(draft, ".cupola/epics", "shared-lists", "epic.md"), epic(R2 + R3));
    git(draft, "commit", "-qam", "epic: shared-lists R3");
    git(draft, "push", "-q", "origin", "HEAD:main");
    expect(await cupola(paths.web as string, "run", "next", "shared-lists-web")).toMatchObject({
      stopped: "blocked",
      note: "R3 of shared-lists drops it; it does not run",
    });
    // The epic's run is told to take R3 in: the dropped spec's change is still open.
    const dropping = await cupola(dir, "status", "shared-lists");
    expect(dropping.specs[1]).toMatchObject({
      id: "shared-lists-web",
      status: "dropped",
      movable: false,
      takeIn: "close",
    });
    expect(dropping.next).toMatchObject({ kind: "run", command: "cupola-epic-run shared-lists" });
    expect(dropping.next.text).toMatch(/^Close the change of shared-lists-web/);
    await cupola(
      paths.web as string,
      "change",
      "close",
      "shared-lists-web",
      "--body-file",
      file("drop.md", "Dropped by R3.\n"),
    );
    expect((await cupola(dir, "status", "shared-lists-web")).status).toBe("dropped");
    // Taken in once: the next loop of the epic's run finds nothing more to do for it.
    expect((await cupola(dir, "status", "shared-lists")).specs[1]).not.toHaveProperty("takeIn");

    // Abort: the epic's open changes close, and its case records it and opens again.
    expect(
      await cupola(
        dir,
        "epic",
        "abort",
        "shared-lists",
        "--body-file",
        file("why.md", "Not worth it.\n"),
      ),
    ).toEqual({
      epic: "shared-lists",
      closed: [host.changes.get("cupola/shared-lists-api")?.url],
      logged: ["lists-cannot-be-shared"],
      filed: [],
      cupolaIssues: [],
    });
    // A phase running when the epic was aborted stops at its record: the outcome is not kept.
    const kept = readFileSync(
      join(api, ".cupola", "runs", "shared-lists-api", "record.json"),
      "utf8",
    );
    writeFileSync(
      join(api, redo.given.outcome),
      JSON.stringify({ phase: "acceptance", result: "done", note: "acceptance" }),
    );
    expect(
      await cupola(api, "run", "record", "shared-lists-api", "--outcome", redo.given.outcome),
    ).toEqual({
      continue: false,
      result: {
        spec: "shared-lists-api",
        stopped: "blocked",
        note: "epic shared-lists is aborted; it does not run",
      },
    });
    expect(
      readFileSync(join(api, ".cupola", "runs", "shared-lists-api", "record.json"), "utf8"),
    ).toBe(kept);
    // The aborted epic's specs no longer run.
    expect((await cupola(api, "run", "next", "shared-lists-api")).note).toBe(
      "epic shared-lists is aborted; it does not run",
    );
    expect((await cupola(dir, "status", "shared-lists-api")).status).toBe("dropped");
    expect((await cupola(dir, "status", "shared-lists")).status).toBe("aborted");
    expect(await cupola(dir, "status", "lists-cannot-be-shared", "--case")).toMatchObject({
      status: "open",
    });
    expect(
      await cupola(dir, "epic", "abort", "shared-lists", "--body-file", file("why.md", "Again.\n")),
    ).toMatchObject({ epic: "shared-lists", closed: [], logged: [] });
  }, 60_000); // many git and push operations: slower on CI

  it("does not take a spec whose change was closed by hand as dropped", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const base = mkdtempSync(join(tmpdir(), "cupola-closed-"));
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
        components: [
          { name: "api", role: "API" },
          { name: "web", path: "web", role: "Web" },
        ],
        host: { kind: "github" },
        tracker: { kind: "files" },
        engine: { kind: "cc-sdd" },
        review: { reviewer: "subagent" },
      }),
    );
    mkdirSync(join(dir, ".kiro", "settings", "templates", "specs"), { recursive: true });
    writeFileSync(join(dir, ".kiro", "settings", "templates", "specs", "init.json"), INIT);
    mkdirSync(join(dir, ".cupola/epics", "shared-lists"), { recursive: true });
    writeFileSync(join(dir, ".cupola/epics", "shared-lists", "epic.md"), epic());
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
      });
      if (code !== 0) throw new Error(out.join("\n"));
      return JSON.parse(out.join("\n"));
    };
    writeFileSync(join(base, "case.md"), CASE);
    await cupola(dir, "work", "file", "--body-file", join(base, "case.md"));
    writeFileSync(join(base, "body.md"), "In progress.\n");
    await cupola(dir, "epic", "branch", "shared-lists");
    for (const c of ["api", "web"]) {
      const spec = `shared-lists-${c}`;
      const path = (await cupola(dir, "worktree", spec, "--from", "origin/epic/shared-lists"))
        .path as string;
      await cupola(path, "spec", "init", spec, "--epic", "shared-lists");
      await cupola(
        path,
        "change",
        "open",
        spec,
        "--title",
        spec,
        "--body-file",
        join(base, "body.md"),
      );
    }

    // Someone closes the web spec's change on the host, and nothing records why.
    const web = host.changes.get("cupola/shared-lists-web");
    if (web) web.state = "closed";
    const spec = await cupola(dir, "status", "shared-lists-web");
    expect(spec).toMatchObject({
      status: "blocked",
      turn: "human",
      blocked: { blocker: expect.stringContaining("closed by hand") },
    });
    expect(spec.next.text).toContain("cupola-abort shared-lists");
    expect(spec.next.text).toContain("cupola-epic-revise shared-lists");
    expect(spec.next.text).toContain("reopen the change");

    // The other spec released into the epic branch: the epic still does not go on to accepting.
    const api = host.changes.get("cupola/shared-lists-api");
    if (api) api.state = "merged";
    const epicStatus = await cupola(dir, "status", "shared-lists");
    expect(epicStatus.status).toBe("in-progress");
    expect(epicStatus.specs).toEqual([
      expect.objectContaining({ id: "shared-lists-api", status: "done" }),
      expect.objectContaining({ id: "shared-lists-web", status: "blocked", movable: false }),
    ]);
    expect(epicStatus.next.text).toContain("closed by hand");
    // Nor does the case go back to open: it follows its epic.
    expect(await cupola(dir, "status", "lists-cannot-be-shared")).toMatchObject({
      status: "in-progress",
    });
  }, 60_000);
});
