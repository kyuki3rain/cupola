import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { judgedEpics, notSolvedMarker } from "../src/commands/status.js";
import { main } from "../src/main.js";
import { closeCase } from "../src/tracker/tracker.js";
import { fakeHost } from "./fake-host.js";

const CASE = `---
kind: case
method: 1
id: lists-cannot-be-shared
title: I can't share my grocery list with my partner
filed: 2026-11-17
impact: confirmed
closed:
---

## Problem

Ana wants Sam to see "Groceries", and cannot share it.

## Solved when

- S1 Sam sees "Groceries" once Ana shares it

## Log
`;

const epic = (id: string) => `---
kind: epic
method: 1
id: ${id}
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

describe("a case's Log", () => {
  it("names the epics resolution judged not enough, and a closed case says when", () => {
    const text = `${CASE}- 2026-12-01 not solved yet after shared-lists: Sam still sees nothing ${notSolvedMarker(["shared-lists"])}\n`;
    expect([...judgedEpics(text)]).toEqual(["shared-lists"]);
    expect(judgedEpics(`${CASE}- <!-- cupola:not-solved {broken} -->`).size).toBe(0);
    expect(closeCase(CASE, "2026-12-02")).toContain("\nclosed: 2026-12-02\n---\n");
    expect(closeCase(CASE.replace("closed:\n", ""), "2026-12-02")).toContain(
      "impact: confirmed\nclosed: 2026-12-02\n---",
    );
  });
});

describe("a case's status", () => {
  it("follows its agreed epics to resolution, and is resolved or open again by the judgment", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const base = mkdtempSync(join(tmpdir(), "cupola-case-"));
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
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "init");
    git(dir, "push", "-q", "origin", "HEAD:main");
    git(dir, "remote", "set-head", "origin", "main");
    const host = fakeHost();
    const cupola = async (...argv: string[]) => {
      const out: string[] = [];
      const code = await main([...argv, "--json"], {
        out: (l) => out.push(l),
        err: (l) => out.push(l),
        cwd: dir,
        env: {},
        host: () => host,
        now: () => new Date("2026-12-01T09:00:00Z"),
      });
      if (code !== 0) throw new Error(out.join("\n"));
      return JSON.parse(out.join("\n"));
    };
    const line = (text: string) => {
      const file = join(base, `line-${Math.random()}.txt`);
      writeFileSync(file, text);
      return file;
    };
    const merged = (spec: string) =>
      host.changes.set(`cupola/${spec}`, {
        number: host.changes.size + 1,
        url: `https://example.com/${spec}`,
        state: "merged",
        draft: false,
        base: "main",
        title: "",
        body: "",
      });

    writeFileSync(join(base, "case.md"), CASE);
    await cupola("work", "file", "--body-file", join(base, "case.md"));
    expect(await cupola("status", "lists-cannot-be-shared")).toMatchObject({
      work: { kind: "case", id: "lists-cannot-be-shared" },
      status: "open",
      next: { command: "cupola-epic-create lists-cannot-be-shared" },
    });

    // An epic under agreement works on it: the case follows it from the moment its change is open.
    git(dir, "checkout", "-qb", "cupola/shared-lists");
    mkdirSync(join(dir, ".cupola/epics", "shared-lists"), { recursive: true });
    writeFileSync(join(dir, ".cupola/epics", "shared-lists", "epic.md"), epic("shared-lists"));
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "epic: shared-lists (draft)");
    git(dir, "push", "-q", "origin", "HEAD:cupola/shared-lists");
    git(dir, "checkout", "-q", "main");
    // Pushed, but its change not open yet: no epic works on it.
    expect((await cupola("status", "lists-cannot-be-shared")).status).toBe("open");
    const opened = await host.openChange({
      branch: "cupola/shared-lists",
      base: "main",
      title: "epic: shared-lists",
      body: "",
      draft: false,
    });
    expect(await cupola("status", "lists-cannot-be-shared", "--case")).toMatchObject({
      status: "in-progress",
      turn: "none",
      epics: [{ id: "shared-lists", status: "awaiting-start", judged: false }],
      next: { text: "It follows its epics: shared-lists (awaiting-start)." },
    });
    // Abandoned: its change closed, the case is open again.
    await host.closeChange(opened.number, "not this way");
    expect(await cupola("status", "lists-cannot-be-shared")).toMatchObject({
      status: "open",
      epics: [],
      next: { command: "cupola-epic-create lists-cannot-be-shared" },
    });
    // Reopened and merged: agreed, and the case still follows it.
    const change = host.changes.get("cupola/shared-lists");
    if (!change) throw new Error("the epic change is gone");
    change.state = "open";
    expect((await cupola("status", "lists-cannot-be-shared")).status).toBe("in-progress");
    change.state = "merged";

    // An agreed epic works on it: the case follows it.
    mkdirSync(join(dir, ".cupola/epics", "shared-lists"), { recursive: true });
    writeFileSync(join(dir, ".cupola/epics", "shared-lists", "epic.md"), epic("shared-lists"));
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "epic: shared-lists");
    git(dir, "push", "-q", "origin", "HEAD:main");
    expect(await cupola("status", "lists-cannot-be-shared")).toMatchObject({
      status: "in-progress",
      turn: "none",
      epics: [{ id: "shared-lists", status: "ai-working", judged: false }],
    });
    await expect(
      cupola("work", "reopen", "lists-cannot-be-shared", "--body-file", line("no")),
    ).rejects.toThrow(/is in-progress: a case is judged at resolution/);
    await expect(
      cupola("work", "close", "lists-cannot-be-shared", "--body-file", line("done?")),
    ).rejects.toThrow(/is in-progress: a case is closed at resolution/);

    // Released: resolution.
    merged("shared-lists-api");
    expect(await cupola("status", "lists-cannot-be-shared")).toMatchObject({
      status: "awaiting-resolution",
      turn: "human",
      gate: "resolution",
      next: { command: "cupola-resolve lists-cannot-be-shared" },
    });
    // Resolution is the case's own lifecycle, judged later: nothing waits on it.
    expect(await cupola("wait", "lists-cannot-be-shared")).toMatchObject({
      waited: false,
      changed: false,
      status: { gate: "resolution" },
    });

    // Not solved: the epic no longer counts, and the case is open again.
    expect(
      await cupola(
        "work",
        "reopen",
        "lists-cannot-be-shared",
        "--body-file",
        line("Sam still sees nothing"),
      ),
    ).toEqual({ reopened: "lists-cannot-be-shared", epics: ["shared-lists"] });
    expect(await cupola("status", "lists-cannot-be-shared")).toMatchObject({
      status: "open",
      epics: [{ id: "shared-lists", status: "done", judged: true }],
    });
    // Run again after a lost answer: nothing more is written.
    expect(
      await cupola("work", "reopen", "lists-cannot-be-shared", "--body-file", line("again")),
    ).toEqual({ reopened: "lists-cannot-be-shared", epics: [] });

    // A second epic, released: resolution again, then resolved.
    mkdirSync(join(dir, ".cupola/epics", "shared-lists-invites"), { recursive: true });
    writeFileSync(
      join(dir, ".cupola/epics", "shared-lists-invites", "epic.md"),
      epic("shared-lists-invites"),
    );
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "epic: shared-lists-invites");
    git(dir, "push", "-q", "origin", "HEAD:main");
    merged("shared-lists-invites-api");
    expect((await cupola("status", "lists-cannot-be-shared")).status).toBe("awaiting-resolution");
    await cupola("work", "close", "lists-cannot-be-shared", "--body-file", line("Sam sees it now"));
    expect(await cupola("status", "lists-cannot-be-shared")).toMatchObject({ status: "resolved" });
    expect(
      await cupola("work", "close", "lists-cannot-be-shared", "--body-file", line("again")),
    ).toEqual({ closed: "lists-cannot-be-shared", already: true });
    await expect(
      cupola("work", "reopen", "lists-cannot-be-shared", "--body-file", line("no")),
    ).rejects.toThrow(/is resolved/);
    const shown = await cupola("work", "show", "lists-cannot-be-shared");
    expect(shown.text).toContain("closed: 2026-12-01");
    expect(shown.text).toContain("- 2026-12-01 resolved: Sam sees it now");
    expect(shown.text).not.toContain("again");
  }, 60_000); // many git and push operations: slower on CI
});
