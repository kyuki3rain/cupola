import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";
import { type FakeHost, fakeHost } from "./fake-host.js";

/** An example epic with two components, which must pass as written. */
const EXAMPLE = readFileSync(new URL("./fixtures/epic-example.md", import.meta.url), "utf8");

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const card = (n: number, answer: string, ask = "") =>
  `---\nkind: card\nmethod: 1\ncard: ${n}\ntype: decision\nabout: [E1]\nbecause: one-way-door\nrecommended: A\noptions:\n  A: continue\n  B: continue\n${ask}answer: ${answer}\n---\n\n# Who may see a shared list?\n`;

/** A hub with an epic drafted on its worktree, and a way to run the CLI. */
function project(host: FakeHost) {
  const base = mkdtempSync(join(tmpdir(), "cupola-epic-cards-"));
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
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  git(dir, "push", "-q", "origin", "HEAD:main");
  git(dir, "remote", "set-head", "origin", "main");
  const run = async (cwd: string, ...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      cwd,
      env: {},
      host: () => host,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const cupola = async (cwd: string, ...argv: string[]) =>
    JSON.parse((await run(cwd, ...argv, "--json")).out);
  return { base, dir, run, cupola };
}

describe("an epic's cards", () => {
  it("keeps the change a draft while cards are open, shows who they ask, and lists those merged open", async () => {
    const host = fakeHost();
    const { base, dir, run, cupola } = project(host);
    const w = (await cupola(dir, "worktree", "shared-lists")).path as string;
    const epicDir = join(w, ".cupola/epics", "shared-lists");
    mkdirSync(join(epicDir, "cards"), { recursive: true });
    writeFileSync(join(epicDir, "epic.md"), EXAMPLE);
    writeFileSync(join(epicDir, "cards", "1-who-sees.md"), card(1, "B"));
    writeFileSync(
      join(epicDir, "cards", "2-who-edits.md"),
      card(2, "", "ask: [ana, platform team]\n"),
    );
    writeFileSync(join(epicDir, "cards", "3-how-long.md"), card(3, "", "ask:\n"));
    git(w, "add", ".");
    git(w, "commit", "-qm", "epic: shared-lists");
    expect((await cupola(w, "check")).ok).toBe(true);

    // With cards open, the change opens as a draft; its description lists them.
    writeFileSync(join(base, "body.md"), "## To agree\n\n- **Cards:** 2 open (ask: ana)\n");
    const opened = await cupola(
      w,
      "change",
      "open",
      "shared-lists",
      "--title",
      "Epic",
      "--body-file",
      join(base, "body.md"),
    );
    expect(opened.draft).toBe(true);
    const open = await cupola(w, "status", "shared-lists");
    expect(open).toMatchObject({
      status: "awaiting-start",
      gate: "start",
      cards: [2, 3],
      ask: [{ card: 2, ask: ["ana", "platform team"] }],
    });
    expect(open.unanswered).toBeUndefined();
    expect((await run(w, "status", "shared-lists")).out).toContain(
      "card 2: ask ana, platform team",
    );

    // Answered in part: the description is written anew and the change stays a draft.
    writeFileSync(join(base, "body.md"), "## To agree\n\n- **Cards:** 3 open\n");
    expect(
      await cupola(w, "change", "draft", "shared-lists", "--body-file", join(base, "body.md")),
    ).toMatchObject({ draft: true });
    const change = host.changes.get("cupola/shared-lists");
    expect(change).toMatchObject({ draft: true, body: "## To agree\n\n- **Cards:** 3 open\n" });
    // The last card answered: ready for the start gate.
    writeFileSync(join(base, "body.md"), "## To agree\n\n- Read it.\n");
    expect(
      await cupola(w, "change", "ready", "shared-lists", "--body-file", join(base, "body.md")),
    ).toMatchObject({ draft: false, ready: [change?.url] });
    expect(change).toMatchObject({ draft: false, body: "## To agree\n\n- Read it.\n" });

    // Merged anyway with cards 2 and 3 still open: nothing stops, and they are not forgotten.
    git(w, "push", "-q", "origin", "HEAD:main");
    if (change) change.state = "merged";
    const merged = await cupola(dir, "status", "shared-lists");
    expect(merged).toMatchObject({
      status: "in-progress",
      turn: "ai",
      gate: null,
      cards: [],
      next: { kind: "run", command: "cupola-epic-run shared-lists" },
      unanswered: [
        { card: 2, recommended: "A", ask: ["ana", "platform team"] },
        { card: 3, recommended: "A", ask: [] },
      ],
    });
    expect((await run(dir, "status", "shared-lists")).out).toContain(
      "never answered (taken as recommended): card 2 → A (ask ana, platform team), card 3 → A",
    );

    // Answered later, on main: the status no longer lists them, and nothing else changes.
    git(dir, "pull", "-q", "origin", "main");
    for (const n of [2, 3]) {
      const file = n === 2 ? "2-who-edits.md" : "3-how-long.md";
      writeFileSync(join(dir, ".cupola/epics/shared-lists/cards", file), card(n, "A"));
    }
    git(dir, "commit", "-qam", "decide: shared-lists cards 2 3");
    git(dir, "push", "-q", "origin", "HEAD:main");
    const after = await cupola(dir, "status", "shared-lists");
    expect(after.unanswered).toBeUndefined();
    expect({ status: after.status, turn: after.turn, next: after.next }).toEqual({
      status: merged.status,
      turn: merged.turn,
      next: merged.next,
    });
  });

  it("marks ready and drafts an epic's change at best: a host that refuses fails nothing", async () => {
    const host = fakeHost();
    const { base, dir, run, cupola } = project(host);
    const w = (await cupola(dir, "worktree", "shared-lists")).path as string;
    const epicDir = join(w, ".cupola/epics", "shared-lists");
    mkdirSync(epicDir, { recursive: true });
    writeFileSync(join(epicDir, "epic.md"), EXAMPLE);
    git(w, "add", ".");
    git(w, "commit", "-qm", "epic: shared-lists");
    // A host without drafts: opening one fails, and an epic's change opens ready instead.
    const openChange = host.openChange.bind(host);
    host.openChange = async (opts) => {
      if (opts.draft) throw new Error("Draft pull requests are not supported in this repository.");
      return openChange(opts);
    };
    host.markDraft = async () => {
      throw new Error("drafts are not supported");
    };
    host.markReady = async () => {
      throw new Error("drafts are not supported");
    };
    writeFileSync(join(base, "body.md"), "## To agree\n\n- **Cards:** 1 open\n");
    expect(
      await cupola(
        w,
        "change",
        "open",
        "shared-lists",
        "--title",
        "Epic",
        "--body-file",
        join(base, "body.md"),
      ),
    ).toMatchObject({ state: "open", draft: false });
    const drafted = await cupola(w, "change", "draft", "shared-lists");
    expect(drafted.skipped).toHaveLength(1);
    expect(drafted.draft).toBe(false);
    const opened = host.changes.get("cupola/shared-lists");
    if (opened) opened.draft = true;
    const readied = await run(w, "change", "ready", "shared-lists");
    expect(readied.code).toBe(0);
    expect(readied.out).toMatch(/not marked ready \(left as it is\): .*drafts are not supported/);
  });

  it("still fails a No-Go whose change cannot be made a draft: only an epic's is best effort", async () => {
    const host = fakeHost();
    const { dir, run, cupola } = project(host);
    const w = (await cupola(dir, "worktree", "some-fix")).path as string;
    await host.openChange({
      branch: "cupola/some-fix",
      base: "main",
      title: "Fix",
      body: "",
      draft: false,
    });
    host.markDraft = async () => {
      throw new Error("drafts are not supported");
    };
    const r = await run(w, "change", "draft", "some-fix");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("drafts are not supported");
  });
});
