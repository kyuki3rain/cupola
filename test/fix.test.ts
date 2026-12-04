import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";
import { type FakeHost, fakeHost } from "./fake-host.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const ID = "share-email-case-sensitive";
const AREA = `---
kind: behavior-area
method: 1
area: sharing
component: api
summary: Owners share lists
---

# Sharing

## What users do here

Owners share lists by email.

<!-- precise layer -->

### sharing.same-address-shares-once

Sharing again with the same address, in any capitalization, gives the existing share.

- origin: catalog catalog-api-sharing
- verified: none
`;
const TEST = `// @req sharing.same-address-shares-once
it("shares once per address", () => {});
`;
const FIX = `---
kind: fix
method: 1
id: ${ID}
component: api
restores: [sharing.same-address-shares-once]
filed: 2026-11-20
filed-by: cupola-intake
---

# Sharing twice with different capitalization gives the same person two shares
`;

/** A hub with one cataloged, tagged behavior, and a fix filed on its branch. */
async function project(host: FakeHost) {
  const base = mkdtempSync(join(tmpdir(), "cupola-fix-"));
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
  mkdirSync(join(dir, ".cupola/behavior/api"), { recursive: true });
  writeFileSync(join(dir, ".cupola/behavior/api", "sharing.md"), AREA);
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "test", "sharing.test.ts"), TEST);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  git(dir, "push", "-q", "origin", "HEAD:main");
  git(dir, "remote", "set-head", "origin", "main");
  const cupola = async (cwd: string, ...argv: string[]) => {
    const out: string[] = [];
    await main([...argv, "--json"], {
      out: (l) => out.push(l),
      err: () => {},
      cwd,
      env: { CUPOLA_SESSION: "s1" },
      host: () => host,
    });
    return JSON.parse(out.join("\n"));
  };
  await cupola(dir, "trace", "--index");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "index");
  git(dir, "push", "-q", "origin", "HEAD:main");
  const w = (await cupola(dir, "worktree", ID)).path as string;
  mkdirSync(join(w, ".cupola", "specs"), { recursive: true });
  writeFileSync(join(w, ".cupola", "specs", `${ID}.md`), FIX);
  git(w, "add", ".");
  git(w, "commit", "-qm", "fix: file");
  writeFileSync(join(w, "..", "b.md"), "## Needs confirmation\n\nIn progress.\n");
  await cupola(w, "change", "open", ID, "--title", "Fix", "--body-file", "../b.md");
  const record = async (phase: string, outcome: Record<string, unknown>) => {
    const file = join(w, ".cupola", "runs", ID, "outcome.json");
    writeFileSync(file, JSON.stringify({ phase, note: "ok", ...outcome }));
    return cupola(w, "run", "record", ID, "--outcome", file);
  };
  return { base, dir, w, cupola, record };
}

describe("a fix's run", () => {
  it("runs reproduce, impl, summary, and review, skipping doc and e2e when they do not apply", async () => {
    const { w, cupola, record } = await project(fakeHost());
    const phases: string[] = [];
    for (;;) {
      const n = await cupola(w, "run", "next", ID);
      if (n.stopped) {
        expect(n.stopped).toBe("acceptance");
        break;
      }
      phases.push(n.phase);
      expect(n.skill).toBe(n.phase === "review" ? "cupola-review" : "cupola-fix");
      await record(n.phase, {
        result: "done",
        ...(n.phase === "summary" ? { skip: ["doc", "e2e"] } : {}),
      });
    }
    expect(phases).toEqual(["reproduce", "impl", "summary", "review"]);
  });

  it("keeps doc and e2e skipped when a finished fix gets a No-Go for review fixes", async () => {
    const host = fakeHost();
    const { w, cupola, record } = await project(host);
    for (;;) {
      const n = await cupola(w, "run", "next", ID);
      if (n.stopped) break;
      await record(n.phase, {
        result: "done",
        ...(n.phase === "summary" ? { skip: ["doc", "e2e"] } : {}),
      });
    }
    writeFileSync(join(w, "..", "done.md"), "## Needs confirmation\n\n1. Restores it.\n");
    expect((await cupola(w, "run", "finish", ID, "--body-file", "../done.md")).stopped).toBe(
      "acceptance",
    );
    const cards = join(w, ".cupola", "runs", ID, "cards");
    mkdirSync(cards, { recursive: true });
    writeFileSync(
      join(cards, "1-wording.md"),
      "---\nkind: card\nmethod: 1\ncard: 1\ntype: no-go\nabout: [sharing.same-address-shares-once]\nredo: review\n---\n\n# The reply wording\n",
    );
    git(w, "add", ".");
    git(w, "commit", "-qm", "respond: no-go");
    git(w, "push", "-q");
    const again = await cupola(w, "run", "next", ID);
    expect(again.phase).toBe("review");
    await record("review", { result: "done" });
    expect((await cupola(w, "run", "next", ID)).stopped).toBe("acceptance");
  });

  it("decides doc and e2e again when review sends the fix back to impl", async () => {
    const { w, cupola, record } = await project(fakeHost());
    const phases: string[] = [];
    let reviews = 0;
    for (;;) {
      const n = await cupola(w, "run", "next", ID);
      if (n.stopped) break;
      phases.push(n.phase);
      if (n.phase === "review" && reviews++ === 0) {
        await record("review", { result: "redo", redo: "impl" });
        continue;
      }
      // The second summary repeats its skip, as the skill says.
      const r = await record(n.phase, {
        result: "done",
        ...(n.phase === "summary" ? { skip: ["doc", "e2e"] } : {}),
      });
      expect(r.error).toBeUndefined();
    }
    expect(phases).toEqual(["reproduce", "impl", "summary", "review", "impl", "summary", "review"]);
  });

  it("ends at a stop-fix card: to-case files the draft and closes the change", async () => {
    const host = fakeHost();
    const { w, cupola, record } = await project(host);
    await cupola(w, "run", "next", ID);
    const run = join(w, ".cupola", "runs", ID);
    mkdirSync(join(run, "cards"));
    writeFileSync(
      join(run, "cards", "1-catalog-wrong.md"),
      "---\nkind: card\nmethod: 1\ncard: 1\ntype: stop-fix\nabout: [sharing.same-address-shares-once]\nbecause: not-a-fix\ncase: shares-ignore-case.md\nrecommended: A\noptions:\n  A: to-case\n  B: abort\nanswer:\n---\n\n# Should this become a case?\n",
    );
    mkdirSync(join(run, "drafts"));
    writeFileSync(
      join(run, "drafts", "shares-ignore-case.md"),
      '---\nkind: case\nmethod: 1\nid: shares-ignore-case\ntitle: Sharing treats capitalized addresses as new people\ndraft: true\norigin: fix share-email-case-sensitive reproduce\nrelation: independent\nimpact: confirmed\nduplicates-checked: "2026-11-20: none found"\n---\n\n## Problem\n\nSam gets two shares.\n\n## Solved when\n\n- S1 Sam has one share.\n',
    );
    expect(
      await record("reproduce", {
        result: "not-a-fix",
        cards: ["1-catalog-wrong.md"],
        drafts: ["shares-ignore-case.md"],
      }),
    ).toMatchObject({ result: { stopped: "not-a-fix" } });
    expect((await cupola(w, "status", ID)).status).toBe("awaiting-decision");
    expect((await cupola(w, "run", "end", ID)).error).toMatch(/no answered card/);

    const card = join(run, "cards", "1-catalog-wrong.md");
    writeFileSync(card, readFileSync(card, "utf8").replace("answer:\n", "answer: A\n"));
    git(w, "add", ".");
    git(w, "commit", "-qm", "decide");
    git(w, "push", "-q");
    expect((await cupola(w, "status", ID)).next.command).toBe(`cupola-decide ${ID}`);
    const ended = await cupola(w, "run", "end", ID);
    expect(ended).toMatchObject({
      ended: "to-case",
      card: 1,
      cases: [{ id: "shares-ignore-case" }],
    });
    expect(host.closed[0]?.comment).toMatch(/Filed as case `shares-ignore-case`/);
    expect(git(w, "show", "origin/cupola/work:.cupola/work/shares-ignore-case.md")).toMatch(
      /title: Sharing treats capitalized addresses as new people/,
    );
    expect((await cupola(w, "status", ID)).status).toBe("dropped");
    // Running it again neither files the case twice nor closes the change again.
    expect(await cupola(w, "run", "end", ID)).toMatchObject({
      cases: [{ id: "shares-ignore-case" }],
    });
    expect(host.closed).toHaveLength(1);
  });
});

describe("a stop-fix card answered abort", () => {
  it("leaves the card's case unfiled and files the run's other case drafts", async () => {
    const host = fakeHost();
    const { w, cupola, record } = await project(host);
    await cupola(w, "run", "next", ID);
    const run = join(w, ".cupola", "runs", ID);
    mkdirSync(join(run, "cards"));
    mkdirSync(join(run, "drafts"));
    const draft = (id: string) =>
      `---\nkind: case\nmethod: 1\nid: ${id}\ntitle: ${id}\ndraft: true\norigin: fix ${ID} reproduce\nrelation: independent\nimpact: confirmed\nduplicates-checked: "2026-11-20: none found"\n---\n\n## Problem\n\nIt breaks.\n\n## Solved when\n\n- S1 It works.\n`;
    writeFileSync(join(run, "drafts", "the-case.md"), draft("the-case"));
    writeFileSync(join(run, "drafts", "other-problem.md"), draft("other-problem"));
    const card = join(run, "cards", "1-stop.md");
    const text =
      "---\nkind: card\nmethod: 1\ncard: 1\ntype: stop-fix\nabout: [sharing.same-address-shares-once]\nbecause: not-a-fix\nrecommended: A\noptions:\n  A: to-case\n  B: abort\nanswer:\n---\n\n# Should this become a case?\n";
    writeFileSync(card, text);
    const outcome = {
      result: "not-a-fix",
      cards: ["1-stop.md"],
      drafts: ["the-case.md", "other-problem.md"],
    };
    // A card that offers to-case must name its case.
    expect((await record("reproduce", outcome)).error).toMatch(/name its case draft in `case:`/);
    writeFileSync(card, text.replace("recommended:", "case: the-case.md\nrecommended:"));
    expect(await record("reproduce", outcome)).toMatchObject({ result: { stopped: "not-a-fix" } });

    writeFileSync(card, readFileSync(card, "utf8").replace("answer:\n", "answer: B\n"));
    git(w, "add", ".");
    git(w, "commit", "-qm", "decide");
    git(w, "push", "-q");
    const ended = await cupola(w, "run", "end", ID);
    expect(ended).toMatchObject({ ended: "abort", cases: [{ id: "other-problem" }] });
    expect(ended.cases).toHaveLength(1);
    expect(host.closed[0]?.comment).not.toMatch(/the-case/);
  });
});

describe("what a fix must leave alone", () => {
  it("reports a removed or moved requirement tag, and changed catalog text", async () => {
    const { w, cupola } = await project(fakeHost());
    expect((await cupola(w, "check")).ok).toBe(true);

    const area = join(w, ".cupola/behavior/api", "sharing.md");
    writeFileSync(area, AREA.replace("- verified: none", "- verified: test"));
    git(w, "commit", "-qam", "verified");
    expect((await cupola(w, "check")).ok).toBe(true);
    // A new test right below an existing tag is not taken for the tag's removal.
    writeFileSync(
      join(w, "test", "sharing.test.ts"),
      `// @req sharing.same-address-shares-once\nit("reproduces the report", () => {});\n\n${TEST}`,
    );
    git(w, "commit", "-qam", "reproduce");
    expect((await cupola(w, "check")).ok).toBe(true);

    writeFileSync(area, AREA.replace("in any capitalization", "ignoring case"));
    mkdirSync(join(w, "test", "moved"));
    writeFileSync(join(w, "test", "moved", "sharing.test.ts"), TEST);
    writeFileSync(join(w, "test", "sharing.test.ts"), "");
    git(w, "add", "-A");
    const messages = ((await cupola(w, "check")).problems as { message: string }[]).map(
      (p) => p.message,
    );
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/moved to test\/moved\/sharing\.test\.ts; a fix moves no/),
        expect.stringMatching(/a fix changes the catalog's text .*only `verified:` may change/),
      ]),
    );

    writeFileSync(join(w, "test", "moved", "sharing.test.ts"), "");
    git(w, "add", "-A");
    const removed = ((await cupola(w, "check")).problems as { message: string }[]).map(
      (p) => p.message,
    );
    expect(removed).toEqual(
      expect.arrayContaining([expect.stringMatching(/was removed; a fix removes no/)]),
    );
  });
});

describe("the catalog lines a fix may change", () => {
  it("allows verified: and removing the restored entry's known-issue mark, nothing else", async () => {
    const { checkFixCatalog } = await import("../src/check.js");
    const diff = [
      "+++ b/behavior/sharing.md",
      "-- verified: none",
      "+- verified: test",
      "-- mark: known-issue catalog-api-sharing",
    ].join("\n");
    expect(checkFixCatalog(diff)).toEqual([]);
    expect(checkFixCatalog(`${diff}\n+- mark: known-issue other`)).toHaveLength(1);
  });
});
