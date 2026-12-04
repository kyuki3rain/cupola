import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkEpic } from "../src/epic.js";
import {
  arrangedSteps,
  checkExecution,
  deriveExecution,
  ExecutionFront,
  executionState,
  parseExecution,
} from "../src/execution.js";
import { main } from "../src/main.js";
import { checkRunbook, irreversible, parseRunbook } from "../src/runbook.js";
import { fakeHost } from "./fake-host.js";

const RUNBOOK = `---
kind: runbook
method: 1
id: backfill-list-owners
title: Fill in the owner of lists made before sharing
applies-to: [api]
params: {}
---

# Fill in the owner of lists made before sharing

Lists made before sharing have no owner; after this, every list has one.

- **When:** once, after the sharing release
- **Who:** someone with write access to the production database
- **Needs:** a backup from the same day

<!-- precise layer -->

### P1 Count the lists without an owner
- do: run \`select count(*) from lists where owner_id is null\`
- check: a number; write it down
- undo: nothing to undo

### P2 Fill in the owners
- do: run the backfill script with \`--apply\`
- check: the count of P1 is now 0
- stop-if: more than 1% of lists fail
- undo: none
`;

const ROTATE = `---
kind: runbook
method: 1
id: rotate-api-keys
title: Rotate a tenant's API keys
applies-to: [api]
params:
  tenant: the tenant whose keys are rotated
---

# Rotate a tenant's API keys

A tenant's keys are replaced; the old ones stop working.

<!-- precise layer -->

### P1 Issue new keys for <tenant>
- do: run the key tool for <tenant>
- check: two keys are listed
- undo: revoke the new key

### P2 Check the new key
- do: call the API with the new key
- check: 200
- stop-if: anything else
- undo: nothing to undo

### P3 Revoke the old key
- do: revoke it
- check: the old key gets 401
- undo: none
`;

const CASE = (id: string, title = "Old lists cannot be shared") => `---
kind: case
method: 1
id: ${id}
title: ${title}
filed: 2026-11-17
impact: confirmed
closed:
---

## Problem

Ana cannot share a list she made last year.

## Solved when

- S1 Ana can share any of her lists

## Log
`;

const EPIC = (id: string, specs: string, procedures = "  - runbook: backfill-list-owners\n") => `---
kind: epic
method: 1
id: ${id}
title: Every list has an owner
cases: [old-lists-unshareable]
compatibility: not-required
${specs}procedures:
${procedures}---

# Every list has an owner

### E1 Every list has an owner, so its owner can share it
- covers: old-lists-unshareable#S1
- verify: procedure backfill-list-owners

<!-- precise layer -->
`;

describe("the runbook format", () => {
  it("is a folder, reads steps after the precise layer, and lints what a step needs", () => {
    const book = parseRunbook(RUNBOOK);
    expect(book.steps.map((s) => s.id)).toEqual(["P1", "P2"]);
    expect(book.steps.map(irreversible)).toEqual([false, true]);
    const path = "runbooks/backfill-list-owners/runbook.md";
    expect(checkRunbook(path, RUNBOOK, ["api"])).toEqual([]);
    expect(checkRunbook("runbooks/rotate-api-keys/runbook.md", ROTATE, ["api"])).toEqual([]);
    const broken = RUNBOOK.replace("- check: a number; write it down\n", "")
      .replace("- undo: none\n", "- undo: none\n- owner: ops\n")
      .replace("applies-to: [api]", "applies-to: [db]");
    expect(checkRunbook(path, broken, ["api"]).map((p) => p.message)).toEqual([
      "applies-to: db is not a configured component",
      "P1 has no check",
      "P2: unknown key owner",
    ]);
    expect(
      checkRunbook("runbooks/other/runbook.md", RUNBOOK, ["api"]).map((p) => p.message),
    ).toEqual(["id is backfill-list-owners, but its folder is other"]);
    expect(
      checkRunbook(
        "runbooks/backfill-list-owners/runbook.md",
        RUNBOOK.replace("params: {}", "params:\n  Tenant: x"),
        ["api"],
      ).map((p) => p.message),
    ).toEqual(["front matter params.Tenant: Invalid key in record"]);
  });

  it("lets an epic run procedures with or without specs, from runbooks that exist, with their params", () => {
    const books = new Map([
      ["backfill-list-owners", []],
      ["rotate-api-keys", ["tenant"]],
    ]);
    const check = (text: string, runbooks = books) =>
      checkEpic("epics/list-owners/epic.md", text, ["api"], runbooks).map((p) => p.message);
    expect(check(EPIC("list-owners", ""))).toEqual([]);
    expect(check(EPIC("list-owners", "specs:\n  - component: api\n"))).toEqual([]);
    expect(check(EPIC("list-owners", ""), new Map())).toEqual([
      "procedures: no runbook backfill-list-owners",
    ]);
    expect(
      check(
        EPIC(
          "list-owners",
          "",
          "  - runbook: backfill-list-owners\n  - runbook: rotate-api-keys\n    params: {region: eu}\n",
        ),
      ),
    ).toEqual([
      "procedures: rotate-api-keys needs params tenant",
      "procedures: rotate-api-keys has no params region",
    ]);
    expect(
      check(
        EPIC(
          "list-owners",
          "",
          "  - runbook: backfill-list-owners\n  - runbook: rotate-api-keys\n    params: {tenant: acme}\n",
        ),
      ),
    ).toEqual([]);
    expect(
      check(
        EPIC("list-owners", "").replace(
          "verify: procedure backfill-list-owners",
          "verify: procedure other",
        ),
      ),
    ).toEqual(["E1: other is not one of the epic's procedures"]);
    expect(check(EPIC("list-owners", "").replace(/procedures:\n.*\n/, ""))).toContain(
      "front matter (root): an epic needs specs, procedures, or both",
    );
  });
});

const EXECUTION = `---
kind: execution
method: 1
id: rotate-api-keys-3
runbook: rotate-api-keys
version: abc123
for: rotate-acme-key
params: {"tenant":"acme"}
started: 2026-12-01
result:
---

# Rotate a tenant's API keys (rotate-api-keys-3)

## Arrangement

- X1 add after P1: tell the tenant the new key is coming; why: they asked to be told
- P3 skip: the old key expires by itself tomorrow

<!-- precise layer -->

## Steps

- P1 done (2026-12-01, Ana): two keys listed
- X1 done (2026-12-01, Ana): mailed them
- P2 stopped (2026-12-01, Ana): 403 from the API

<!-- cupola:next-step -->

## Runbook fixes

- F1 P2 needs the key's scope set first
`;

describe("an execution record", () => {
  it("reads its arrangement and steps from ID-led entries, and derives where it stands", () => {
    const doc = parseExecution(EXECUTION);
    const { steps, problems } = arrangedSteps(["P1", "P2", "P3"], doc.arrangement);
    expect(problems).toEqual([]);
    expect(steps).toEqual(["P1", "X1", "P2"]);
    const state = executionState(steps, doc.records);
    expect(state).toEqual({
      steps,
      done: ["P1", "X1"],
      stopped: { step: "P2", text: "403 from the API" },
      next: "P2",
    });
    const front = ExecutionFront.parse(doc.front);
    expect(front.params).toEqual({ tenant: "acme" });
    const change = (draft: boolean, state: "open" | "merged" = "open") => ({
      number: 1,
      url: "https://example.test/pr/1",
      state,
      draft,
    });
    expect(deriveExecution({ id: front.id, front, state, change: change(true) })).toMatchObject({
      status: "blocked",
      turn: "human",
      next: { kind: "run", command: "cupola-operate rotate-api-keys-3" },
    });
    expect(
      arrangedSteps(
        ["P1"],
        [
          { step: "P2", how: "skip", line: 1 },
          { step: "X1", how: "add", after: "P9", line: 2 },
          { step: "X2", how: "add", line: 3 },
          { step: "X3", how: "add", after: "first", line: 4 },
        ],
      ),
    ).toEqual({
      steps: ["X3", "P1"],
      problems: [
        { message: "P2 is not a step of the runbook", line: 1 },
        { message: "X1: no step P9 to add it after", line: 2 },
        { message: "X2: say where it goes: `add after <step>` or `add first`", line: 3 },
      ],
    });
    const ended = { ...front, result: "finished" as const };
    const all = executionState(["P1"], [{ step: "P1", result: "done", text: "", line: 1 }]);
    expect(
      deriveExecution({ id: front.id, front: ended, state: all, change: change(false) }),
    ).toMatchObject({ status: "awaiting-acceptance", gate: "acceptance" });
    expect(
      deriveExecution({
        id: front.id,
        front: ended,
        state: all,
        change: change(false),
        gate: { reactions: [{ id: "review:1", kind: "no-go", who: "ana", at: "t" }] },
      }),
    ).toMatchObject({
      status: "awaiting-acceptance",
      gate: "acceptance",
      turn: "ai",
      next: { command: `cupola-respond ${front.id}` },
    });
    expect(
      deriveExecution({ id: front.id, front, state: all, change: change(true), waits: ["x-1"] }),
    ).toMatchObject({ status: "operating" });
    expect(
      deriveExecution({
        id: front.id,
        front,
        state: executionState(["P1"], []),
        change: change(true),
        waits: ["x-1"],
      }),
    ).toMatchObject({ status: "waiting", turn: "none" });
    expect(
      checkExecution("runbooks/rotate-api-keys/executions/3.md", EXECUTION, ["P1", "P2", "P3"]),
    ).toEqual([]);
    expect(
      checkExecution("runbooks/rotate-api-keys/executions/4.md", EXECUTION, ["P1", "P2"]).map(
        (p) => p.message,
      ),
    ).toEqual([
      "id is rotate-api-keys-3, expected rotate-api-keys-4",
      "P3 is not a step of the runbook",
    ]);
  });
});

/** A hub with one component, its origin, a fake code host, and the CLI run as a person. */
function project() {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const base = mkdtempSync(join(tmpdir(), "cupola-execution-"));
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
  const run = async (cwd: string, ...argv: string[]) => {
    const out: string[] = [];
    const code = await main([...argv, "--json"], {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      cwd,
      env: {},
      host: () => host,
      now: () => new Date("2026-12-01T09:00:00Z"),
    });
    if (code !== 0) throw new Error(out.join("\n"));
    return JSON.parse(out.join("\n"));
  };
  const cupola = (...argv: string[]) => run(dir, ...argv);
  const line = (text: string) => {
    const file = join(base, `line-${Math.random()}.txt`);
    writeFileSync(file, text);
    return file;
  };
  /** Writes files on main, as an agreed epic's start would leave them. */
  const agree = (files: Record<string, string>) => {
    git(dir, "pull", "-q", "--no-rebase", "origin", "main");
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "agreed");
    git(dir, "push", "-q", "origin", "HEAD:main");
  };
  /** A person merges the work's change. */
  const merge = (id: string) => {
    git(dir, "pull", "-q", "--no-rebase", "origin", "main");
    git(dir, "fetch", "-q", "origin", `cupola/${id}`);
    git(dir, "merge", "-q", "--no-edit", "FETCH_HEAD");
    git(dir, "push", "-q", "origin", "HEAD:main");
    const c = host.changes.get(`cupola/${id}`);
    if (!c) throw new Error(`no change of ${id}`);
    c.state = "merged";
  };
  const record = (id: string, ...args: string[]) =>
    cupola("execution", "record", id, ...args.slice(0, -1), "--body-file", line(args.at(-1) ?? ""));
  return { git, base, remote, dir, host, run, cupola, line, agree, merge, record };
}

describe("an epic's executions", () => {
  it("UC1: released, complete creates the execution, steps are recorded, acceptance accepts it, and the case waits for resolution", async () => {
    const { git, dir, host, cupola, agree, merge, record } = project();
    writeFileSync(join(dir, "..", "case.md"), CASE("old-lists-unshareable"));
    await cupola("work", "file", "--body-file", join(dir, "..", "case.md"));
    agree({
      ".cupola/epics/list-owners/epic.md": EPIC("list-owners", "specs:\n  - component: api\n"),
      ".cupola/runbooks/backfill-list-owners/runbook.md": RUNBOOK,
    });
    expect(
      await main(["check", "--json"], {
        out: (l) => expect(JSON.parse(l)).toMatchObject({ ok: true }),
        err: () => {},
        cwd: dir,
        env: {},
        host: () => host,
      }),
    ).toBe(0);
    expect((await cupola("status", "list-owners")).status).toBe("ai-working");
    // An execution for the epic waits for its release.
    await expect(
      cupola("execution", "start", "backfill-list-owners", "--for", "list-owners"),
    ).rejects.toThrow(/list-owners is ai-working: an epic's executions start once it is released/);

    // Released (one spec: its acceptance). Right after it, complete is what comes next, not the procedure.
    host.changes.set("cupola/list-owners-api", {
      number: 50,
      url: "https://example.test/pr/50",
      state: "merged",
      draft: false,
      base: "main",
      title: "",
      body: "",
    });
    expect(await cupola("status", "list-owners")).toMatchObject({
      status: "done",
      turn: "human",
      next: { kind: "run", command: "cupola-complete list-owners" },
      executions: [{ id: null, runbook: "backfill-list-owners", status: "not-created" }],
    });
    expect(await cupola("status", "old-lists-unshareable")).toMatchObject({
      status: "in-progress",
      epics: [{ id: "list-owners", status: "done", pending: ["backfill-list-owners"] }],
    });

    // cupola-complete's last step: the execution, with a draft change; run again, the same one.
    const started = await cupola(
      "execution",
      "start",
      "backfill-list-owners",
      "--for",
      "list-owners",
    );
    expect(started).toMatchObject({
      id: "backfill-list-owners-1",
      for: "list-owners",
      document: ".cupola/runbooks/backfill-list-owners/executions/1.md",
      change: { draft: true },
    });
    expect(
      await cupola("execution", "start", "backfill-list-owners", "--for", "list-owners"),
    ).toMatchObject({ id: "backfill-list-owners-1", existing: true });
    expect(host.changes.get("cupola/backfill-list-owners-1")).toMatchObject({
      base: "main",
      draft: true,
    });
    expect(await cupola("status", "list-owners")).toMatchObject({
      status: "operating",
      turn: "human",
      next: { command: "cupola-operate backfill-list-owners-1" },
    });
    expect(await cupola("status", "backfill-list-owners-1")).toMatchObject({
      status: "operating",
      turn: "human",
      execution: { runbook: "backfill-list-owners", steps: ["P1", "P2"], done: [], next: "P1" },
      next: { text: "Start at P1.", command: "cupola-operate backfill-list-owners-1" },
    });

    // cupola-operate: one step at a time, each a commit pushed.
    await expect(record("backfill-list-owners-1", "--result", "finished", "x")).rejects.toThrow(
      /is not done: P1 is next/,
    );
    await record("backfill-list-owners-1", "--step", "P1", "--result", "done", "1204 lists");
    expect((await cupola("status", "backfill-list-owners-1")).next.text).toBe("P1 done; next P2.");
    await record("backfill-list-owners-1", "--step", "P2", "--result", "done", "0 left");
    const ended = await record(
      "backfill-list-owners-1",
      "--result",
      "finished",
      "every list has an owner",
    );
    expect(ended).toMatchObject({
      status: "awaiting-acceptance",
      logged: ["old-lists-unshareable"],
    });
    expect(host.changes.get("cupola/backfill-list-owners-1")?.draft).toBe(false);
    expect(
      git(dir, "log", "--format=%s", "origin/cupola/backfill-list-owners-1", "-4").split("\n"),
    ).toEqual([
      "cupola: backfill-list-owners-1: finished",
      "cupola: backfill-list-owners-1: P2 done",
      "cupola: backfill-list-owners-1: P1 done",
      "cupola: backfill-list-owners-1: start",
    ]);
    expect(await cupola("status", "list-owners")).toMatchObject({
      status: "operating",
      gate: "acceptance",
      next: { command: "cupola-complete backfill-list-owners-1" },
    });

    // acceptance: merged, the record stays on main; the epic is done, and the case waits for resolution.
    merge("backfill-list-owners-1");
    const doc = readFileSync(
      join(dir, ".cupola/runbooks/backfill-list-owners/executions/1.md"),
      "utf8",
    );
    expect(doc).toContain("result: finished");
    expect(doc).toContain(
      "- P1 done (2026-12-01, Ana): 1204 lists\n- P2 done (2026-12-01, Ana): 0 left",
    );
    expect(doc).toContain("- finished (2026-12-01, Ana): every list has an owner");
    expect(await cupola("status", "backfill-list-owners-1")).toMatchObject({
      status: "done",
      next: { command: "cupola-complete backfill-list-owners-1" },
    });
    await cupola("worktree", "backfill-list-owners-1", "--remove");
    expect(await cupola("status", "backfill-list-owners-1")).toMatchObject({
      status: "done",
      turn: "none",
    });
    expect(await cupola("status", "list-owners")).toMatchObject({ status: "done" });
    expect(await cupola("status", "old-lists-unshareable")).toMatchObject({
      status: "awaiting-resolution",
      gate: "resolution",
    });
    expect((await cupola("work", "show", "old-lists-unshareable")).text).toContain(
      "2026-12-01 execution backfill-list-owners-1 finished: every list has an owner",
    );
    // The merged record passes the check.
    expect(
      await main(["check", "--json"], {
        out: (l) => expect(JSON.parse(l)).toMatchObject({ ok: true }),
        err: () => {},
        cwd: dir,
        env: {},
        host: () => host,
      }),
    ).toBe(0);
  }, 120_000); // many git and push operations: slower on CI

  it("without specs: complete follows the start gate, and later procedures wait for earlier ones", async () => {
    const { dir, cupola, agree, merge, record, line } = project();
    writeFileSync(join(dir, "..", "case.md"), CASE("old-lists-unshareable"));
    await cupola("work", "file", "--body-file", join(dir, "..", "case.md"));
    agree({
      ".cupola/epics/list-owners/epic.md": EPIC(
        "list-owners",
        "",
        "  - runbook: backfill-list-owners\n  - runbook: rotate-api-keys\n    params: {tenant: acme}\n",
      ),
      ".cupola/runbooks/backfill-list-owners/runbook.md": RUNBOOK,
      ".cupola/runbooks/rotate-api-keys/runbook.md": ROTATE,
    });
    expect(await cupola("status", "list-owners")).toMatchObject({
      status: "done",
      next: { command: "cupola-complete list-owners" },
    });
    for (const rb of ["backfill-list-owners", "rotate-api-keys"])
      await cupola("execution", "start", rb, "--for", "list-owners");
    expect(await cupola("status", "rotate-api-keys-1")).toMatchObject({
      status: "waiting",
      turn: "none",
      execution: { params: { tenant: "acme" } },
    });
    await expect(
      record("rotate-api-keys-1", "--step", "P1", "--result", "done", "x"),
    ).rejects.toThrow(/rotate-api-keys-1 is waiting: It waits for backfill-list-owners-1/);
    expect(await cupola("status", "list-owners")).toMatchObject({
      status: "operating",
      executions: [
        { id: "backfill-list-owners-1", status: "operating" },
        { id: "rotate-api-keys-1", status: "waiting" },
      ],
    });
    await record("backfill-list-owners-1", "--step", "P1", "--result", "done", "3 lists");
    await record("backfill-list-owners-1", "--step", "P2", "--result", "done", "0 left");
    await record("backfill-list-owners-1", "--result", "finished", "done");
    merge("backfill-list-owners-1");
    expect((await cupola("status", "rotate-api-keys-1")).status).toBe("operating");
    expect(await cupola("status", "list-owners")).toMatchObject({
      status: "operating",
      next: { command: "cupola-operate rotate-api-keys-1" },
    });

    // An abort undoes nothing: the execution in progress is recorded given up, and kept.
    await cupola("epic", "abort", "list-owners", "--body-file", line("not needed after all"));
    expect((await cupola("status", "list-owners")).status).toBe("aborted");
    expect(
      await record("rotate-api-keys-1", "--result", "given-up", "the epic was aborted"),
    ).toMatchObject({ status: "awaiting-acceptance" });
  }, 120_000);
});

describe("an execution for a case", () => {
  it("UC2, UC3, give-up: starts with its params filled, stops, is picked up by someone else, and is accepted", async () => {
    const { git, base, remote, cupola, run, agree, merge, record, line } = project();
    const { dir } = { dir: join(base, "app") };
    writeFileSync(join(base, "case.md"), CASE("rotate-acme-key", "Acme wants new keys"));
    await cupola("work", "file", "--body-file", join(base, "case.md"));
    agree({ ".cupola/runbooks/rotate-api-keys/runbook.md": ROTATE });
    expect(await cupola("status", "rotate-acme-key")).toMatchObject({ status: "open" });

    await expect(
      cupola("execution", "start", "rotate-api-keys", "--for", "rotate-acme-key"),
    ).rejects.toThrow(/rotate-api-keys needs --param tenant=<the tenant whose keys are rotated>/);
    await expect(
      cupola(
        "execution",
        "start",
        "rotate-api-keys",
        "--for",
        "no-such-case",
        "--param",
        "tenant=acme",
      ),
    ).rejects.toThrow(/no case no-such-case/);
    const started = await cupola(
      "execution",
      "start",
      "rotate-api-keys",
      "--for",
      "rotate-acme-key",
      "--param",
      "tenant=acme",
    );
    expect(started).toMatchObject({ id: "rotate-api-keys-1", params: { tenant: "acme" } });
    expect(await cupola("status", "rotate-acme-key")).toMatchObject({
      status: "in-progress",
      executions: [{ id: "rotate-api-keys-1", status: "operating" }],
    });

    // UC3: a check fails; the execution is blocked, with its reason and how to resume.
    await expect(
      record("rotate-api-keys-1", "--step", "P2", "--result", "done", "x"),
    ).rejects.toThrow(/goes on at P1, not P2: steps are recorded in their order/);
    await record("rotate-api-keys-1", "--step", "P1", "--result", "done", "two keys");
    await record("rotate-api-keys-1", "--step", "P2", "--result", "stopped", "403 from the API.");
    expect(await cupola("status", "rotate-api-keys-1")).toMatchObject({
      status: "blocked",
      turn: "human",
      execution: { done: ["P1"], stopped: "P2", next: "P2" },
      next: {
        text: expect.stringContaining("Stopped at P2: 403 from the API."),
        command: "cupola-operate rotate-api-keys-1",
      },
    });

    // The next day Bea picks it up from her own clone: the record is on the branch.
    const other = join(base, "bea");
    execFileSync("git", ["clone", "-q", remote, other], { stdio: "ignore" });
    git(other, "config", "user.email", "bea@example.com");
    git(other, "config", "user.name", "Bea");
    git(other, "remote", "set-head", "origin", "main");
    expect((await run(other, "status", "rotate-api-keys-1")).status).toBe("blocked");
    await run(
      other,
      "execution",
      "record",
      "rotate-api-keys-1",
      "--step",
      "P2",
      "--result",
      "done",
      "--body-file",
      line("200 after setting the key's scope"),
    );
    await expect(
      record("rotate-api-keys-1", "--step", "P3", "--result", "done", "x"),
    ).resolves.toMatchObject({
      step: "P3",
    });
    const finished = await record("rotate-api-keys-1", "--result", "finished", "acme has new keys");
    expect(finished).toMatchObject({ status: "awaiting-acceptance" });
    const recorded = git(
      dir,
      "show",
      "origin/cupola/rotate-api-keys-1:.cupola/runbooks/rotate-api-keys/executions/1.md",
    );
    expect(recorded).toContain("- P2 stopped (2026-12-01, Ana): 403 from the API.");
    expect(recorded).toContain("- P2 done (2026-12-01, Bea): 200 after setting the key's scope");
    expect(recorded).toContain('params: {"tenant":"acme"}');
    expect(await cupola("status", "rotate-acme-key")).toMatchObject({ status: "in-progress" });
    merge("rotate-api-keys-1");
    expect(await cupola("status", "rotate-acme-key")).toMatchObject({
      status: "awaiting-resolution",
      gate: "resolution",
      next: { command: "cupola-resolve rotate-acme-key" },
    });

    // Again for the same case, arranged: a skipped step; then given up. n is never reused.
    const again = await cupola(
      "execution",
      "start",
      "rotate-api-keys",
      "--for",
      "rotate-acme-key",
      "--param",
      "tenant=acme",
    );
    expect(again.id).toBe("rotate-api-keys-2");
    expect(await cupola("status", "rotate-acme-key")).toMatchObject({ status: "in-progress" });
    const file = join(again.path, again.document);
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        "## Arrangement\n\nNone.",
        "## Arrangement\n\n- P3 skip: the old key expires by itself",
      ),
    );
    await record("rotate-api-keys-2", "--step", "P1", "--result", "done", "two keys");
    expect((await cupola("status", "rotate-api-keys-2")).execution.steps).toEqual(["P1", "P2"]);
    const gaveUp = await record("rotate-api-keys-2", "--result", "given-up", "acme cancelled");
    expect(gaveUp).toMatchObject({ status: "awaiting-acceptance", logged: ["rotate-acme-key"] });
    expect(
      git(
        dir,
        "show",
        "origin/cupola/rotate-api-keys-2:.cupola/runbooks/rotate-api-keys/executions/2.md",
      ),
    ).toMatch(/result: given-up[\s\S]*- P3 skip: the old key expires by itself/);
    // Sent back at acceptance as a draft: a step done over clears the end, which is recorded again.
    await cupola("change", "draft", "rotate-api-keys-2");
    expect(await cupola("status", "rotate-api-keys-2")).toMatchObject({
      status: "operating",
      next: { command: "cupola-operate rotate-api-keys-2" },
    });
    await record(
      "rotate-api-keys-2",
      "--step",
      "P1",
      "--result",
      "done",
      "two keys, checked again",
    );
    expect(await cupola("status", "rotate-api-keys-2")).toMatchObject({
      status: "operating",
      execution: { result: null },
    });
    await record("rotate-api-keys-2", "--step", "P2", "--result", "done", "200");
    await record("rotate-api-keys-2", "--result", "finished", "acme has new keys after all");
    expect((await cupola("change", "show", "rotate-api-keys-2")).draft).toBe(false);
    expect(existsSync(file)).toBe(true);
  }, 120_000);
});
