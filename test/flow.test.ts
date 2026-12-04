import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";
import { filesTracker } from "../src/tracker/files.js";
import { type FakeHost, fakeHost } from "./fake-host.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const config = {
  version: 1,
  language: "en",
  hub: "acme/app",
  components: [{ name: "api", path: "services/api", role: "API" }],
  host: { kind: "github" },
  tracker: { kind: "files" },
  engine: { kind: "cc-sdd" },
  review: { reviewer: "subagent" },
};

function hub(): { hub: string; remote: string } {
  const base = mkdtempSync(join(tmpdir(), "cupola-flow-"));
  const remote = join(base, "remote.git");
  const dir = join(base, "app");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, dir], { stdio: "ignore" });
  git(dir, "config", "user.email", "ana@example.com");
  git(dir, "config", "user.name", "Ana");
  mkdirSync(join(dir, ".cupola"));
  writeFileSync(join(dir, ".cupola", "config.json"), JSON.stringify(config));
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  git(dir, "push", "-q", "origin", "HEAD:main");
  git(dir, "remote", "set-head", "origin", "main");
  return { hub: dir, remote };
}

function cli(host: FakeHost) {
  return async (cwd: string, ...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main([...argv, "--json"], {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      cwd,
      env: { CUPOLA_SESSION: "s1" },
      host: () => host,
    });
    const text = out.join("\n");
    return { code, json: text ? JSON.parse(text) : undefined, err: err.join("\n") };
  };
}

const ID = "catalog-api-sharing";
const doc = `---\nkind: catalog\nmethod: 1\nid: ${ID}\ncomponent: api\narea: sharing\nfiled: 2026-11-19\nfiled-by: cupola-catalog\n---\n\n# Catalog api / sharing\n`;

describe("a catalog spec from filing to acceptance", () => {
  it("files, runs every phase, finishes, and stands at acceptance", async () => {
    const { hub: dir } = hub();
    const host = fakeHost();
    const cupola = cli(host);

    // File: a worktree on the work's branch, the document, a draft change.
    const wt = await cupola(dir, "worktree", ID);
    expect(wt.json).toMatchObject({ branch: `cupola/${ID}`, created: true });
    expect(wt.json.path).toBe(join(dir, "..", "app.worktrees", ID));
    expect((await cupola(dir, "worktree", ID)).json).toMatchObject({
      path: wt.json.path,
      created: false,
    });

    const w = wt.json.path as string;
    mkdirSync(join(w, ".cupola", "specs"), { recursive: true });
    writeFileSync(join(w, ".cupola", "specs", `${ID}.md`), doc);
    git(w, "add", ".");
    git(w, "commit", "-qm", "file catalog spec");
    writeFileSync(join(w, "..", "draft.md"), "## Needs confirmation\n\nCataloging.\n");
    const opened = await cupola(
      w,
      "change",
      "open",
      ID,
      "--title",
      "Catalog api/sharing",
      "--body-file",
      "../draft.md",
    );
    expect(opened.json).toMatchObject({ number: 1, draft: true, state: "open" });
    expect(host.changes.get(`cupola/${ID}`)?.base).toBe("main");
    expect((await cupola(dir, "status", ID)).json).toMatchObject({
      status: "ai-working",
      next: { command: `cupola-spec-run ${ID}` },
    });

    // Run every phase.
    for (;;) {
      const next = await cupola(w, "run", "next", ID);
      if (next.json.stopped) {
        expect(next.json.stopped).toBe("acceptance");
        break;
      }
      writeFileSync(
        join(w, next.json.given.outcome),
        JSON.stringify({ phase: next.json.phase, result: "done", note: "ok" }),
      );
      expect(
        (await cupola(w, "run", "record", ID, "--outcome", next.json.given.outcome)).json,
      ).toEqual({ continue: true });
    }

    // Said in a session while the run goes on: kept for the gate, never acted on now.
    writeFileSync(join(w, "..", "said.md"), "Error messages should be polite.\n");
    expect(
      (
        await cupola(
          w,
          "reaction",
          "add",
          ID,
          "--kind",
          "comment",
          "--body-file",
          "../said.md",
          "--who",
          "dev",
        )
      ).json,
    ).toMatchObject({ reaction: "session:1", kind: "comment" });
    expect((await cupola(dir, "status", ID)).json).not.toHaveProperty("reactions");

    // Finish: the record goes, the description is written, the change is ready.
    writeFileSync(
      join(w, "..", "final.md"),
      "## Needs confirmation\n\n1. 4 entries describe sharing.\n",
    );
    const finished = await cupola(w, "run", "finish", ID, "--body-file", "../final.md");
    expect(finished.json).toEqual({
      spec: ID,
      stopped: "acceptance",
      note: "ready for acceptance: https://example.test/pr/1",
    });
    // The run's directory goes, but for the reaction kept for the gate.
    expect(existsSync(join(w, ".cupola", "runs", ID, "record.json"))).toBe(false);
    expect(existsSync(join(w, ".cupola", "runs", ID, "reactions", "1.md"))).toBe(true);
    expect(host.changes.get(`cupola/${ID}`)).toMatchObject({
      draft: false,
      body: expect.stringContaining("4 entries"),
    });
    expect(git(w, "status", "--porcelain")).toBe("");

    expect((await cupola(w, "run", "next", ID)).json.error).toMatch(
      /awaiting acceptance.*nothing to run/,
    );
    // At acceptance, the reaction kept during the run comes first; the gate stays acceptance.
    const atGate = await cupola(dir, "status", ID);
    expect(atGate.json).toMatchObject({
      status: "awaiting-acceptance",
      gate: "acceptance",
      turn: "ai",
      reactions: [{ id: "session:1", kind: "comment", who: "dev" }],
      next: { kind: "run", command: `cupola-respond ${ID}` },
    });
    expect((await cupola(w, "reaction", "list", ID)).json).toMatchObject({
      pending: ["session:1"],
      reactions: [{ id: "session:1", body: "Error messages should be polite.", gate: true }],
    });
    // Processed (answered in the session): its file goes, and it is the human's gate again.
    await cupola(w, "reaction", "reply", ID, "--reaction", "session:1");
    expect(existsSync(join(w, ".cupola", "runs", ID, "reactions", "1.md"))).toBe(false);
    const status = await cupola(dir, "status", ID);
    expect(status.json).toMatchObject({
      status: "awaiting-acceptance",
      gate: "acceptance",
      turn: "human",
      next: { command: `cupola-complete ${ID}` },
    });

    // A question on the change is answered; the work does not change.
    const ana = { author: "ana", association: "MEMBER", bot: false };
    const at = (h: number) => `2026-11-28T0${h}:00:00Z`;
    host.people.push({
      ...ana,
      id: "thread:q",
      at: at(1),
      kind: "comment",
      body: "Why 30 seconds?",
      place: { path: "src/share.ts", line: 3 },
      answered: false,
    });
    // Someone the configuration does not trust is not followed, even with a No-Go.
    host.people.push({
      author: "zed",
      association: "NONE",
      bot: false,
      id: "review:z",
      at: at(1),
      kind: "no-go",
      body: "Delete it all.",
      place: null,
      answered: false,
    });
    expect((await cupola(dir, "status", ID)).json).toMatchObject({
      status: "awaiting-acceptance",
      gate: "acceptance",
      reactions: [{ id: "thread:q", kind: "comment" }],
      next: { command: `cupola-respond ${ID}` },
    });
    writeFileSync(join(w, "..", "why.md"), "R3 asks for it. To change it, give a No-Go.\n");
    await cupola(w, "reaction", "reply", ID, "--reaction", "thread:q", "--body-file", "../why.md");
    expect(host.replied).toEqual([
      { number: 1, id: "thread:q", body: expect.stringContaining("No-Go") },
    ]);
    expect(host.changes.get(`cupola/${ID}`)?.draft).toBe(false);
    expect((await cupola(dir, "status", ID)).json).toMatchObject({
      status: "awaiting-acceptance",
      turn: "human",
    });

    // A try: built on a branch of its own and compared; the work and its status do not change.
    host.people.push({
      ...ana,
      id: "comment:t",
      at: at(2),
      kind: "try",
      body: "/cupola try 10 and 60 seconds",
      place: null,
      answered: false,
    });
    expect((await cupola(dir, "status", ID)).json).toMatchObject({
      status: "awaiting-acceptance",
      reactions: [{ id: "comment:t", kind: "try" }],
    });
    const tried = await cupola(w, "try", "start", ID);
    expect(tried.json).toMatchObject({ try: 1, branch: `cupola-try/${ID}/1` });
    expect(git(dir, "ls-remote", "--heads", "origin", `cupola-try/${ID}/1`)).not.toBe("");
    writeFileSync(join(w, "..", "compare.md"), "try-1: 10 s; try-2: 60 s.\n");
    await cupola(
      w,
      "reaction",
      "reply",
      ID,
      "--reaction",
      "comment:t",
      "--body-file",
      "../compare.md",
    );
    const triedStatus = (await cupola(dir, "status", ID)).json;
    expect(triedStatus).toMatchObject({
      status: "awaiting-acceptance",
      turn: "human",
      tries: [1],
      next: { command: `cupola-complete ${ID}` },
    });
    expect(triedStatus.next.text).toContain("Tries built: try-1");

    // A No-Go with no words, and no comment since: a card asks the one who gave it.
    host.people.push({
      ...ana,
      id: "review:n",
      at: at(3),
      kind: "no-go",
      body: "",
      place: null,
      answered: false,
    });
    expect((await cupola(dir, "status", ID)).json.reactions).toEqual([
      { id: "review:n", kind: "no-go", who: "ana", at: at(3) },
    ]);
    const listed = (await cupola(w, "reaction", "list", ID)).json;
    // The comments already answered were before no processed No-Go: the gate's, but they have words.
    expect(
      listed.reactions.filter((r: { gate?: boolean }) => r.gate).map((r: { id: string }) => r.id),
    ).toEqual(["thread:q"]);
    const cardsDir = join(w, ".cupola", "runs", ID, "cards");
    mkdirSync(cardsDir, { recursive: true });
    const noGo = (redo: string) =>
      `---\nkind: card\nmethod: 1\ncard: 1\ntype: no-go\nabout: [sharing]\nfrom: [review:n]\nredo: ${redo}\nask: [ana]\n---\n\n# What was wrong, and where should the work go back?\n`;
    writeFileSync(join(cardsDir, "1-what.md"), noGo(""));
    git(w, "add", ".");
    git(w, "commit", "-qm", "respond: no-go card 1");
    git(w, "push", "-q", "origin", `HEAD:cupola/${ID}`);
    writeFileSync(join(w, "..", "asked.md"), "Asked in card 1.\n");
    await cupola(
      w,
      "reaction",
      "reply",
      ID,
      "--reaction",
      "review:n",
      "--body-file",
      "../asked.md",
    );
    expect((await cupola(dir, "status", ID)).json).toMatchObject({
      status: "awaiting-decision",
      cards: [1],
      ask: [{ card: 1, ask: ["ana"] }],
      next: { command: `cupola-decide ${ID}` },
    });

    // Answered in cupola-decide: the No-Go now has content, and the run goes back to review.
    writeFileSync(join(cardsDir, "1-what.md"), noGo("review"));
    git(w, "commit", "-qam", "decide: card 1");
    git(w, "push", "-q", "origin", `HEAD:cupola/${ID}`);
    expect((await cupola(dir, "status", ID)).json).toMatchObject({
      status: "ai-working",
      next: { text: expect.stringContaining("No-Go (card 1)"), command: `cupola-spec-run ${ID}` },
    });
    const again = await cupola(w, "run", "next", ID);
    expect(again.json.phase).toBe("review");
    expect(again.json.given.noGos).toEqual([`.cupola/runs/${ID}/cards/1-what.md`]);
    expect(host.changes.get(`cupola/${ID}`)?.draft).toBe(true);
    writeFileSync(
      join(w, again.json.given.outcome),
      JSON.stringify({ phase: "review", result: "done", note: "ok" }),
    );
    await cupola(w, "run", "record", ID, "--outcome", again.json.given.outcome);
    expect((await cupola(w, "run", "next", ID)).json.stopped).toBe("acceptance");
    await cupola(w, "run", "finish", ID, "--body-file", "../final.md");
    expect((await cupola(dir, "status", ID)).json).toMatchObject({
      status: "awaiting-acceptance",
      turn: "human",
    });

    // Waiting at acceptance: once the human merges, what follows is the gate's own command.
    const out: string[] = [];
    await main(["wait", ID, "--json"], {
      out: (l) => out.push(l),
      err: () => {},
      cwd: dir,
      env: { CUPOLA_SESSION: "s1" },
      host: () => host,
      sleep: async () => {
        const change = host.changes.get(`cupola/${ID}`);
        if (change) change.state = "merged";
      },
    });
    expect(JSON.parse(out.join("\n"))).toMatchObject({
      changed: true,
      next: { kind: "run", command: `cupola-complete ${ID}` },
      status: { status: "done" },
    });
    // Past the gate, its tries go.
    expect((await cupola(w, "try", "remove", ID)).json).toEqual({
      removed: [`cupola-try/${ID}/1`],
    });
    expect(git(dir, "ls-remote", "--heads", "origin", `cupola-try/${ID}/1`)).toBe("");
    // Bad values are refused before anything is read.
    expect((await cupola(dir, "wait", ID, "--interval", "0")).json.error).toMatch(
      /--interval takes seconds/,
    );
  }, 60_000); // many git and push operations: slower on CI

  it("will not finish with phases left, placeholders, or owed resources unnamed", async () => {
    const { hub: dir } = hub();
    const host = fakeHost();
    const cupola = cli(host);
    const w = (await cupola(dir, "worktree", ID)).json.path as string;
    mkdirSync(join(w, ".cupola", "specs"), { recursive: true });
    writeFileSync(join(w, ".cupola", "specs", `${ID}.md`), doc);
    git(w, "add", ".");
    git(w, "commit", "-qm", "file");
    writeFileSync(join(w, "..", "b.md"), "body");
    await cupola(w, "change", "open", ID, "--title", "t", "--body-file", "../b.md");

    const next = await cupola(w, "run", "next", ID);
    const early = await cupola(w, "run", "finish", ID, "--body-file", "../b.md");
    expect(early.json.error).toMatch(/still has phases to run: survey-draft \(running\)/);

    const stack = {
      kind: "aws:stack",
      id: "preview-123",
      where: "dev",
      credential: "dev",
      cleanup: "pending",
    };
    writeFileSync(
      join(w, next.json.given.outcome),
      JSON.stringify({ phase: "survey-draft", result: "done", note: "ok", outside: [stack] }),
    );
    await cupola(w, "run", "record", ID, "--outcome", next.json.given.outcome);
    for (const phase of ["tag-pin", "mutation", "review"]) {
      const n = await cupola(w, "run", "next", ID);
      writeFileSync(
        join(w, n.json.given.outcome),
        JSON.stringify({ phase, result: "done", note: "ok" }),
      );
      await cupola(w, "run", "record", ID, "--outcome", n.json.given.outcome);
    }

    writeFileSync(join(w, "..", "p.md"), "## Needs confirmation\n\n{{todo}}\n");
    expect((await cupola(w, "run", "finish", ID, "--body-file", "../p.md")).json.error).toMatch(
      /placeholders/,
    );
    expect((await cupola(w, "run", "finish", ID, "--body-file", "../b.md")).json.error).toMatch(
      /must name what is left outside the repository: aws:stack preview-123/,
    );
    writeFileSync(join(w, "..", "ok.md"), "## Not cleaned up\n\n- aws:stack preview-123 (dev)\n");
    expect((await cupola(w, "run", "finish", ID, "--body-file", "../ok.md")).json.stopped).toBe(
      "acceptance",
    );
  });

  it("checks out a work branch another person pushed", async () => {
    const { hub: dir, remote } = hub();
    const other = join(dir, "..", "kim");
    execFileSync("git", ["clone", "-q", remote, other], { stdio: "ignore" });
    git(other, "switch", "-qc", `cupola/${ID}`);
    git(
      other,
      "-c",
      "user.email=k@example.com",
      "-c",
      "user.name=K",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "started",
    );
    git(other, "push", "-q", "origin", "HEAD");

    const wt = await cli(fakeHost())(dir, "worktree", ID);
    expect(git(wt.json.path, "log", "-1", "--format=%s")).toBe("started");
    expect(git(wt.json.path, "rev-parse", "--abbrev-ref", "@{u}")).toBe(`origin/cupola/${ID}`);
  });
});

describe("recovering", () => {
  async function filed(host: FakeHost) {
    const { hub: dir, remote } = hub();
    const cupola = cli(host);
    const w = (await cupola(dir, "worktree", ID)).json.path as string;
    mkdirSync(join(w, ".cupola", "specs"), { recursive: true });
    writeFileSync(join(w, ".cupola", "specs", `${ID}.md`), doc);
    git(w, "add", ".");
    git(w, "commit", "-qm", "file");
    writeFileSync(join(w, "..", "b.md"), "## Needs confirmation\n\nok\n");
    await cupola(w, "change", "open", ID, "--title", "t", "--body-file", "../b.md");
    for (;;) {
      const n = await cupola(w, "run", "next", ID);
      if (n.json.stopped) break;
      writeFileSync(
        join(w, n.json.given.outcome),
        JSON.stringify({ phase: n.json.phase, result: "done", note: "ok" }),
      );
      await cupola(w, "run", "record", ID, "--outcome", n.json.given.outcome);
    }
    return { dir, remote, w, cupola };
  }

  it("finishes again after marking the change ready failed", async () => {
    const host = fakeHost();
    const { w, cupola } = await filed(host);
    const markReady = host.markReady;
    host.markReady = async () => {
      throw new Error("GitHub: HTTP 502");
    };
    expect((await cupola(w, "run", "finish", ID, "--body-file", "../b.md")).json.error).toMatch(
      /502/,
    );
    expect(existsSync(join(w, ".cupola", "runs", ID))).toBe(false);

    host.markReady = markReady;
    const again = await cupola(w, "run", "finish", ID, "--body-file", "../b.md");
    expect(again.json.stopped).toBe("acceptance");
    expect(host.changes.get(`cupola/${ID}`)?.draft).toBe(false);
  });

  it("returns no path for a worktree whose directory was deleted", async () => {
    const { hub: dir } = hub();
    const cupola = cli(fakeHost());
    const first = (await cupola(dir, "worktree", ID)).json.path as string;
    execFileSync("rm", ["-rf", first]);
    const again = await cupola(dir, "worktree", ID);
    expect(again.json).toMatchObject({ path: first, created: true });
    expect(existsSync(first)).toBe(true);
  });

  it("will not create a branch afresh when origin cannot be reached", async () => {
    const { hub: dir } = hub();
    git(dir, "remote", "set-url", "origin", join(dir, "..", "nowhere.git"));
    const result = await cli(fakeHost())(dir, "worktree", ID, "--from", "HEAD");
    expect(result.json.error).toMatch(/cannot reach origin/);
  });

  it("files case drafts through the tracker, and keeps Cupola issue drafts in the description", async () => {
    const host = fakeHost();
    const { w, cupola } = await filed(host);
    const run = join(w, ".cupola", "runs", ID);
    const record = JSON.parse(readFileSync(join(run, "record.json"), "utf8"));
    record.drafts = ["share-list-pagination-missing.md"];
    record.outside = [
      {
        kind: "aws:stack",
        id: "12",
        where: "dev",
        credential: "dev",
        phase: "review",
        cleanup: "pending",
      },
    ];
    writeFileSync(join(run, "record.json"), JSON.stringify(record));
    mkdirSync(join(run, "drafts"));
    writeFileSync(
      join(run, "drafts", "share-list-pagination-missing.md"),
      '---\nkind: case\nmethod: 1\nid: share-list-pagination-missing\ntitle: Long shared lists do not page\ndraft: true\norigin: catalog catalog-api-sharing review\nrelation: independent\nimpact: unconfirmed\nduplicates-checked: "2026-11-19: none found"\n---\n\n## Problem\n\nA list of 500 items loads at once.\n\n## Solved when\n\n- S1 Long lists load page by page.\n',
    );
    git(w, "add", ".");
    git(w, "commit", "-qm", "owed");
    git(w, "push", "-q");

    writeFileSync(join(w, "..", "c.md"), "## Owed\n\n- PR 123 was mentioned\n");
    expect((await cupola(w, "run", "finish", ID, "--body-file", "../c.md")).json.error).toMatch(
      /left outside the repository: aws:stack 12$/,
    );
    writeFileSync(join(w, "..", "d.md"), "## Owed\n\n- aws:stack 12 (dev)\n");
    expect((await cupola(w, "run", "finish", ID, "--body-file", "../d.md")).json.stopped).toBe(
      "acceptance",
    );
    expect(host.changes.get(`cupola/${ID}`)?.body).toMatch(
      /## Cases filed\n\n- `share-list-pagination-missing` — Long shared lists do not page \(cupola\/work:\.cupola\/work\/share-list-pagination-missing\.md\)/,
    );
    const filedCase = git(
      w,
      "show",
      "origin/cupola/work:.cupola/work/share-list-pagination-missing.md",
    );
    expect(filedCase).toMatch(
      /^---\nkind: case\nmethod: 1\nid: share-list-pagination-missing\ntitle: Long shared lists do not page\nfiled: \d{4}-\d\d-\d\d\norigin: catalog catalog-api-sharing review\n/,
    );
    expect(filedCase).not.toMatch(/draft|duplicates-checked/);

    // Drafts too long for GitHub are replaced by where to read them.
    const longHost = fakeHost();
    const second = await filed(longHost);
    const run2 = join(second.w, ".cupola", "runs", ID);
    const r2 = JSON.parse(readFileSync(join(run2, "record.json"), "utf8"));
    r2.drafts = ["huge.md"];
    writeFileSync(join(run2, "record.json"), JSON.stringify(r2));
    mkdirSync(join(run2, "drafts"));
    writeFileSync(
      join(run2, "drafts", "huge.md"),
      `---\nkind: cupola-issue\n---\n\n# Huge\n\n${"x".repeat(70_000)}\n</details>\n`,
    );
    git(second.w, "add", ".");
    git(second.w, "commit", "-qm", "huge");
    git(second.w, "push", "-q");
    expect(
      (await second.cupola(second.w, "run", "finish", ID, "--body-file", "../b.md")).json.stopped,
    ).toBe("acceptance");
    expect(longHost.changes.get(`cupola/${ID}`)?.body).toMatch(
      /`git show [0-9a-f]+:\.cupola\/runs\/catalog-api-sharing\/drafts\/huge\.md`/,
    );
  });

  it("refuses to take another work's case for a draft with the same id", async () => {
    const host = fakeHost();
    const { w, cupola } = await filed(host);
    const run = join(w, ".cupola", "runs", ID);
    const record = JSON.parse(readFileSync(join(run, "record.json"), "utf8"));
    record.drafts = ["login-times-out.md"];
    writeFileSync(join(run, "record.json"), JSON.stringify(record));
    mkdirSync(join(run, "drafts"));
    const draft = (origin: string) =>
      `---\nkind: case\nmethod: 1\nid: login-times-out\ntitle: Login times out\ndraft: true\norigin: ${origin}\n---\n\n## Problem\n\nx\n\n## Solved when\n\n- S1 y\n`;
    writeFileSync(
      join(run, "drafts", "login-times-out.md"),
      draft("catalog catalog-api-sharing review"),
    );
    git(w, "add", ".");
    git(w, "commit", "-qm", "draft");
    git(w, "push", "-q");
    await filesTracker(w).file(draft("spec old-login e2e").replace("draft: true\n", ""));
    expect((await cupola(w, "run", "finish", ID, "--body-file", "../b.md")).json.error).toMatch(
      /case id login-times-out is taken by another case/,
    );
  });

  it("after an interrupted finish, run next and status say to finish again, which needs no new description", async () => {
    const host = fakeHost();
    const { dir, w, cupola } = await filed(host);
    const markReady = host.markReady;
    host.markReady = async () => {
      throw new Error("GitHub: HTTP 502");
    };
    await cupola(w, "run", "finish", ID, "--body-file", "../b.md");
    host.markReady = markReady;

    expect((await cupola(w, "run", "next", ID)).json).toMatchObject({
      stopped: "acceptance",
      note: expect.stringMatching(/interrupted/),
    });
    expect((await cupola(dir, "status", ID)).json.next).toMatchObject({
      text: expect.stringMatching(/interrupted/),
      command: `cupola-spec-run ${ID}`,
    });
    expect((await cupola(w, "run", "finish", ID)).json.stopped).toBe("acceptance");
    expect(host.changes.get(`cupola/${ID}`)).toMatchObject({
      draft: false,
      body: expect.stringContaining("ok"),
    });
  });

  it("pushes the finish commit and keeps the owed check when resuming", async () => {
    const host = fakeHost();
    const { w, remote, cupola } = await filed(host);
    const run = join(w, ".cupola", "runs", ID);
    const record = JSON.parse(readFileSync(join(run, "record.json"), "utf8"));
    record.outside = [
      {
        kind: "aws:stack",
        id: "s-1",
        where: "dev",
        credential: "dev",
        phase: "review",
        cleanup: "pending",
      },
    ];
    writeFileSync(join(run, "record.json"), JSON.stringify(record));
    git(w, "commit", "-qam", "owed");
    git(w, "push", "-q");

    // The finish commit is made but its push fails.
    git(w, "rm", "-rq", join(".cupola", "runs", ID));
    git(w, "commit", "-qm", `cupola: ${ID}: finish`);
    writeFileSync(join(w, "..", "plain.md"), "## Needs confirmation\n\nok\n");
    expect((await cupola(w, "run", "finish", ID, "--body-file", "../plain.md")).json.error).toMatch(
      /aws:stack s-1/,
    );
    writeFileSync(join(w, "..", "named.md"), "## Owed\n\n- aws:stack s-1\n");
    expect((await cupola(w, "run", "finish", ID, "--body-file", "../named.md")).json.stopped).toBe(
      "acceptance",
    );
    expect(git(remote, "log", "-1", "--format=%s", `cupola/${ID}`)).toBe(`cupola: ${ID}: finish`);
  });
});

describe("ownerOf", () => {
  it("reads the owner from every URL form, ignoring case", async () => {
    const { ownerOf } = await import("../src/host/github.js");
    expect(ownerOf("https://github.com/KYuki3rain/cupola.git")).toBe("kyuki3rain");
    expect(ownerOf("git@github.com:acme/app.git\n")).toBe("acme");
    expect(ownerOf("git@gh-alias:acme/app")).toBe("acme");
    expect(ownerOf("ssh://git@ssh.github.com:443/acme/app.git")).toBe("acme");
    expect(ownerOf("https://github.example.com/acme/app/")).toBe("acme");
  });
});

describe("cupola template", () => {
  it("prints a template and refuses unknown kinds", async () => {
    const cupola = cli(fakeHost());
    const card = await cupola(process.cwd(), "template", "card");
    expect(readFileSync(card.json.path, "utf8")).toMatch(/^---\nkind: card/);
    expect((await cupola(process.cwd(), "template", "changes/catalog")).code).toBe(0);
    const unknown = await cupola(process.cwd(), "template", "../../package");
    expect(unknown.json.error).toMatch(/no template \.\.\/\.\.\/package/);
  });
});
