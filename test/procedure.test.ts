import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkEpic } from "../src/epic.js";
import { main } from "../src/main.js";
import { currentProcedure, procedureMarker, procedureRecords } from "../src/procedure.js";
import { checkRunbook, irreversible, parseRunbook } from "../src/runbook.js";
import { fakeHost } from "./fake-host.js";

const RUNBOOK = `---
kind: runbook
method: 1
id: backfill-list-owners
title: Fill in the owner of lists made before sharing
applies-to: [api]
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

const CASE = (id: string) => `---
kind: case
method: 1
id: ${id}
title: Old lists cannot be shared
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

const EPIC = (id: string, specs: string) => `---
kind: epic
method: 1
id: ${id}
title: Every list has an owner
cases: [old-lists-unshareable]
compatibility: not-required
${specs}procedures:
  - runbook: backfill-list-owners
---

# Every list has an owner

### E1 Every list has an owner, so its owner can share it
- covers: old-lists-unshareable#S1
- verify: procedure backfill-list-owners

<!-- precise layer -->
`;

describe("the runbook format", () => {
  it("reads steps after the precise layer, and lints what a step needs", () => {
    const book = parseRunbook(RUNBOOK);
    expect(book.steps.map((s) => s.id)).toEqual(["P1", "P2"]);
    expect(book.steps.map(irreversible)).toEqual([false, true]);
    expect(checkRunbook("runbooks/backfill-list-owners.md", RUNBOOK, ["api"])).toEqual([]);
    const broken = RUNBOOK.replace("- check: a number; write it down\n", "")
      .replace("- undo: none\n", "- undo: none\n- owner: ops\n")
      .replace("applies-to: [api]", "applies-to: [db]");
    expect(checkRunbook("runbooks/other.md", broken, ["api"]).map((p) => p.message)).toEqual([
      "id is backfill-list-owners, but the file is other.md",
      "applies-to: db is not a configured component",
      "P1 has no check",
      "P2: unknown key owner",
    ]);
  });

  it("lets an epic run procedures with or without specs, from runbooks that exist", () => {
    const check = (text: string, runbooks = new Set(["backfill-list-owners"])) =>
      checkEpic("epics/list-owners/epic.md", text, ["api"], runbooks).map((p) => p.message);
    expect(check(EPIC("list-owners", ""))).toEqual([]);
    expect(check(EPIC("list-owners", "specs:\n  - component: api\n"))).toEqual([]);
    expect(check(EPIC("list-owners", ""), new Set())).toEqual([
      "procedures: no runbook backfill-list-owners",
    ]);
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
    // Without specs, nothing is verified by tests.
    expect(
      check(
        EPIC("list-owners", "")
          .replace(
            "### E1",
            "### X1 An old list\n- given: a\n- when: b\n- then: c\n- verify: acceptance api\n\n### E1",
          )
          .replace("- verify: procedure backfill-list-owners", "- verify: spec-tests"),
      ),
    ).toEqual([
      "X1: api has no spec in this epic",
      "X1: an epic without specs has no examples; they are verified by a spec",
      "E1: an epic without specs verifies by `procedure <runbook>` or `none: …`",
    ]);
  });

  it("takes the records of the case with the most of them, and finds the procedure to carry on", () => {
    const line = (step: string | undefined, result: "done" | "stopped" | "finished") =>
      procedureMarker({ epic: "e", runbook: "a", ...(step ? { step } : {}), result });
    const full = [line("P1", "done"), line("P2", "stopped"), line("P2", "done")].join("\n");
    const partial = line("P1", "done");
    const records = procedureRecords([partial, full, "<!-- cupola:procedure {bad -->"], "e");
    expect(records).toHaveLength(3);
    expect(currentProcedure(["a", "b"], records)).toEqual({ runbook: "a", done: ["P1", "P2"] });
    expect(currentProcedure(["a"], records.slice(0, 2))).toEqual({
      runbook: "a",
      done: ["P1"],
      stopped: "P2",
    });
    const finished = procedureRecords([`${full}\n${line(undefined, "finished")}`], "e");
    expect(currentProcedure(["a", "b"], finished)).toEqual({ runbook: "b", done: [] });
    expect(currentProcedure(["a"], finished)).toBeUndefined();
  });
});

describe("an epic with procedures", () => {
  it("is operating once agreed (or released), records each step on its cases, and is done when they finish", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const base = mkdtempSync(join(tmpdir(), "cupola-procedure-"));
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
    const change = (branch: string, state: "open" | "merged") =>
      host.changes.set(branch, {
        number: host.changes.size + 1,
        url: `https://example.com/${branch}`,
        state,
        draft: false,
        base: "main",
        title: "",
        body: "",
      });
    const record = (...args: string[]) =>
      cupola("procedure", "record", "list-owners", "backfill-list-owners", ...args);

    for (const id of ["old-lists-unshareable", "lists-already-shareable"]) {
      writeFileSync(join(base, `${id}.md`), CASE(id));
      await cupola("work", "file", "--body-file", join(base, `${id}.md`));
    }

    // A case that needs no work is closed without an epic; one with an epic is not.
    await cupola(
      "work",
      "close",
      "lists-already-shareable",
      "--body-file",
      line("Already fixed by the sharing release"),
      "--without-epic",
    );
    expect(await cupola("status", "lists-already-shareable")).toMatchObject({ status: "resolved" });
    expect((await cupola("work", "show", "lists-already-shareable")).text).toContain(
      "- 2026-12-01 resolved without an epic: Already fixed by the sharing release",
    );

    // Its change open: G1, and what follows agreement is the procedure, not a run of specs.
    change("cupola/list-owners", "open");
    const w = (await cupola("worktree", "list-owners")).path as string;
    mkdirSync(join(w, ".cupola/epics", "list-owners"), { recursive: true });
    mkdirSync(join(w, ".cupola/runbooks"));
    writeFileSync(join(w, ".cupola/epics", "list-owners", "epic.md"), EPIC("list-owners", ""));
    writeFileSync(join(w, ".cupola/runbooks", "backfill-list-owners.md"), RUNBOOK);
    git(w, "add", ".");
    git(w, "commit", "-qm", "epic: list-owners");
    expect(
      await main(["check", "--json"], {
        out: (l) => expect(JSON.parse(l)).toMatchObject({ ok: true }),
        err: () => {},
        cwd: w,
        env: {},
        host: () => host,
      }),
    ).toBe(0);
    expect(await cupola("status", "list-owners")).toMatchObject({
      status: "awaiting-agreement",
      gate: "G1",
      next: { command: "cupola-operate list-owners" },
    });
    await expect(
      record("--step", "P1", "--result", "done", "--body-file", line("x")),
    ).rejects.toThrow(/is awaiting-agreement: a procedure is recorded while its epic is operating/);

    // Agreed: the human's turn to carry it out.
    git(w, "push", "-q", "origin", "HEAD:main");
    change("cupola/list-owners", "merged");
    expect(await cupola("status", "list-owners")).toMatchObject({
      status: "operating",
      turn: "human",
      gate: null,
      procedure: { runbook: "backfill-list-owners", done: [] },
      next: { kind: "run", command: "cupola-operate list-owners" },
    });
    expect(await cupola("status", "old-lists-unshareable")).toMatchObject({
      status: "in-progress",
      epics: [{ id: "list-owners", status: "operating" }],
    });

    await expect(
      record("--step", "P2", "--result", "done", "--body-file", line("x")),
    ).rejects.toThrow(/goes on at P1, not P2: steps are recorded in the runbook's order/);
    await expect(record("--result", "finished", "--body-file", line("x"))).rejects.toThrow(
      /is not done: P1 is next/,
    );
    await record("--step", "P1", "--result", "done", "--body-file", line("1204 lists"));
    await expect(
      record("--step", "P1", "--result", "done", "--body-file", line("x")),
    ).rejects.toThrow(/goes on at P2, not P1/);
    await record("--step", "P2", "--result", "stopped", "--body-file", line("3% failed"));
    // The same stop again (a retry after a write that failed midway) adds nothing.
    expect(
      await record("--step", "P2", "--result", "stopped", "--body-file", line("3% failed")),
    ).toMatchObject({ logged: [] });
    expect(await cupola("status", "list-owners")).toMatchObject({
      status: "operating",
      procedure: { done: ["P1"], stopped: "P2" },
    });
    await expect(record("--result", "finished", "--body-file", line("x"))).rejects.toThrow(
      /is not done: P2 is next/,
    );
    await expect(
      record("--step", "P9", "--result", "done", "--body-file", line("x")),
    ).rejects.toThrow(/has no step P9/);
    await expect(
      cupola(
        "procedure",
        "record",
        "list-owners",
        "other",
        "--result",
        "finished",
        "--body-file",
        line("x"),
      ),
    ).rejects.toThrow(/carries out backfill-list-owners now, not other/);
    await record("--step", "P2", "--result", "done", "--body-file", line("0 left after a retry"));
    await record("--result", "finished", "--body-file", line("every list has an owner"));

    expect(await cupola("status", "list-owners")).toMatchObject({ status: "done" });
    expect(await cupola("status", "old-lists-unshareable")).toMatchObject({
      status: "awaiting-resolution",
      gate: "G5",
    });
    const log = (await cupola("work", "show", "old-lists-unshareable")).text as string;
    expect(log).toContain(
      "- 2026-12-01 epic list-owners: backfill-list-owners P2 stopped: 3% failed",
    );
    expect(log).toContain(
      "epic list-owners: backfill-list-owners finished: every list has an owner",
    );
    await expect(
      cupola("work", "close", "old-lists-unshareable", "--body-file", line("x"), "--without-epic"),
    ).rejects.toThrow(/only a case no agreed epic works on is closed without one/);

    // With a spec: the procedure waits for its release.
    git(dir, "pull", "-q", "origin", "main");
    mkdirSync(join(dir, ".cupola/epics", "list-owners-2"), { recursive: true });
    writeFileSync(
      join(dir, ".cupola/epics", "list-owners-2", "epic.md"),
      EPIC("list-owners-2", "specs:\n  - component: api\n"),
    );
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "epic: list-owners-2");
    git(dir, "push", "-q", "origin", "HEAD:main");
    expect((await cupola("status", "list-owners-2")).status).toBe("ai-working");
    change("cupola/list-owners-2-api", "merged");
    expect(await cupola("status", "list-owners-2")).toMatchObject({
      status: "operating",
      spec: "list-owners-2-api",
      next: { command: "cupola-operate list-owners-2" },
    });

    // Aborted while operating: aborted, whatever its procedures recorded.
    await cupola(
      "epic",
      "abort",
      "list-owners-2",
      "--body-file",
      line("the backfill is not needed"),
    );
    expect(await cupola("status", "list-owners-2")).toMatchObject({ status: "aborted" });
  }, 60_000); // many git and push operations: slower on CI
});
