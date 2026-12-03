import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Change } from "../src/host/host.js";
import { main } from "../src/main.js";
import { createRecord } from "../src/record.js";
import { deriveStatus } from "../src/status.js";
import { fakeHost } from "./fake-host.js";

const work = { kind: "catalog", id: "catalog-api-sharing", component: "api" };
const draft: Change = { number: 7, url: "https://example.test/pr/7", state: "open", draft: true };

describe("deriveStatus", () => {
  const record = createRecord({ ...work, kind: "catalog", epic: null }, 5);

  it("is the AI's turn before the run starts, naming the command that starts it", () => {
    const r = deriveStatus({ work, change: undefined, record: undefined, cards: [] });
    expect(r).toMatchObject({
      status: "ai-working",
      turn: "ai",
      next: { kind: "run", command: "cupola-spec-run catalog-api-sharing" },
    });
  });

  it("asks for nothing while a run is active", () => {
    const active = {
      id: "a",
      who: "ana@example.com",
      session: "s",
      since: "t",
      cli: "0",
      phase: "tag-pin",
    };
    const r = deriveStatus({ work, change: draft, record: { ...record, active }, cards: [] });
    expect(r.next.kind).toBe("nothing");
    expect(r.run).toEqual({
      phase: "survey-draft",
      active: { id: "a", who: "ana@example.com", session: "s", since: "t" },
    });
    expect(r.next.command).toBe("cupola-spec-run catalog-api-sharing --take-over a");
  });

  it("is G2 while cards are unanswered", () => {
    const card = { card: 2, type: "looks-wrong", file: "2-x.md", effect: null, answered: false };
    const r = deriveStatus({ work, change: draft, record, cards: [card] });
    expect(r).toMatchObject({
      status: "awaiting-decision",
      gate: "G2",
      cards: [2],
      next: { command: "cupola-decide catalog-api-sharing" },
    });
  });

  it("is G3 once the change is ready and the record is gone", () => {
    const ready = { ...draft, draft: false };
    const r = deriveStatus({ work, change: ready, record: undefined, cards: [] });
    expect(r).toMatchObject({
      status: "awaiting-acceptance",
      gate: "G3",
      next: { command: "cupola-complete catalog-api-sharing" },
    });
    expect(r.next.text).toContain(ready.url);
    expect(r.next.text).toContain("by leaving feedback on the change");
    // A host that takes no feedback: the send-back is the dialogue alone.
    const plain = deriveStatus({
      work,
      change: ready,
      reach: { read: "`show it`", merge: "merge it with `merge it`", feedback: false },
      record: undefined,
      cards: [],
    });
    expect(plain.next.text).toBe(
      'Read "Needs confirmation" in `show it`, merge it with `merge it`, then run the command; or send it back with `cupola-decide catalog-api-sharing`.',
    );
  });

  it("resumes from a send-back even while the change is still ready", () => {
    const back = {
      card: 4,
      type: "send-back",
      file: "4-x.md",
      effect: "continue",
      answered: true,
      redo: "tag-pin",
    };
    const r = deriveStatus({
      work,
      change: { ...draft, draft: false },
      record: undefined,
      cards: [back],
    });
    expect(r).toMatchObject({
      status: "ai-working",
      next: { command: "cupola-spec-run catalog-api-sharing" },
    });
  });

  it("points to cupola-decide when an answer that ends the run is not carried out", () => {
    const card = { card: 1, type: "stop-fix", file: "1-x.md", effect: "to-case", answered: true };
    const r = deriveStatus({ work, change: draft, record, cards: [card] });
    expect(r.next).toMatchObject({
      command: "cupola-decide catalog-api-sharing",
      text: expect.stringMatching(/to-case/),
    });
  });

  it("says the run finishes the work when every phase is done", () => {
    const finished = {
      ...record,
      phases: record.phases.map((p) => ({ ...p, state: "done" as const })),
    };
    const r = deriveStatus({ work, change: draft, record: finished, cards: [] });
    expect(r.next.text).toMatch(/removes the record, marks the change ready/);
  });

  it("is done when merged and dropped when closed", () => {
    expect(
      deriveStatus({ work, change: { ...draft, state: "merged" }, record, cards: [] }).status,
    ).toBe("done");
    expect(
      deriveStatus({ work, change: { ...draft, state: "closed" }, record, cards: [] }).status,
    ).toBe("dropped");
  });

  it("names cupola-complete after a merge while the work's worktree is still here", () => {
    const merged = { ...draft, state: "merged" as const };
    expect(deriveStatus({ work, change: merged, record, cards: [], untidy: true })).toMatchObject({
      status: "done",
      turn: "human",
      next: { kind: "run", command: `cupola-complete ${work.id}` },
    });
    expect(deriveStatus({ work, change: merged, record, cards: [] }).next.kind).toBe("nothing");
  });
});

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

describe("cupola status", () => {
  /** A hub on main, and a work branch with a catalog spec pushed to origin. */
  function project() {
    const base = mkdtempSync(join(tmpdir(), "cupola-status-"));
    const remote = join(base, "remote.git");
    const hub = join(base, "hub");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    execFileSync("git", ["init", "-q", "-b", "main", hub]);
    git(hub, "config", "user.email", "ana@example.com");
    git(hub, "config", "user.name", "Ana");
    mkdirSync(join(hub, ".cupola"));
    writeFileSync(join(hub, ".cupola", "config.json"), JSON.stringify(config));
    git(hub, "add", ".");
    git(hub, "commit", "-qm", "init");
    git(hub, "remote", "add", "origin", remote);
    git(hub, "push", "-qu", "origin", "main");
    git(hub, "switch", "-qc", "cupola/catalog-api-sharing");
    const specs = join(hub, ".cupola", "specs");
    mkdirSync(specs, { recursive: true });
    writeFileSync(
      join(specs, "catalog-api-sharing.md"),
      "---\nkind: catalog\nmethod: 1\nid: catalog-api-sharing\ncomponent: api\narea: sharing\nfiled: 2026-11-19\nfiled-by: cupola-catalog\n---\n",
    );
    git(hub, "add", ".");
    git(hub, "commit", "-qm", "file catalog spec");
    git(hub, "push", "-qu", "origin", "HEAD");
    git(hub, "switch", "-q", "main");
    return { hub, remote };
  }

  async function status(cwd: string, change: Change | undefined) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(["status", "catalog-api-sharing", "--json"], {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      cwd,
      env: {},
      host: () => fakeHost(change),
    });
    return { code, json: JSON.parse(out.join("\n")), err };
  }

  it("reads the work item from origin's branch while the hub is on main", async () => {
    const { hub } = project();
    const result = await status(hub, draft);
    expect(result.json).toMatchObject({
      work: { kind: "catalog", id: "catalog-api-sharing", component: "api" },
      status: "ai-working",
      change: draft,
      next: { command: "cupola-spec-run catalog-api-sharing" },
    });
  });

  it("follows the run pushed by another checkout", async () => {
    const { hub, remote } = project();
    const other = join(hub, "..", "other");
    execFileSync("git", ["clone", "-q", "-b", "cupola/catalog-api-sharing", remote, other]);
    git(other, "config", "user.email", "kim@example.com");
    git(other, "config", "user.name", "Kim");
    const run = await main(["run", "next", "catalog-api-sharing", "--json", "--session", "s9"], {
      out: () => {},
      err: () => {},
      cwd: other,
      env: {},
      host: () => fakeHost(),
    });
    expect(run).toBe(0);

    const result = await status(hub, draft);
    expect(result.json.run).toMatchObject({
      phase: "survey-draft",
      active: { who: "kim@example.com", session: "s9" },
    });
    expect(result.json.next.kind).toBe("nothing");
  });

  it("finds a merged item on main after its branch is gone", async () => {
    const { hub, remote } = project();
    git(hub, "merge", "-q", "--ff-only", "origin/cupola/catalog-api-sharing");
    git(remote, "branch", "-D", "cupola/catalog-api-sharing");
    rmSync(join(hub, ".git", "refs", "remotes", "origin", "cupola"), {
      recursive: true,
      force: true,
    });
    const result = await status(hub, { ...draft, state: "merged", draft: false });
    expect(result.json.status).toBe("done");
  });

  it("reports an unknown work item", async () => {
    const { hub } = project();
    const out: string[] = [];
    const code = await main(["status", "nope", "--json"], {
      out: (l) => out.push(l),
      err: () => {},
      cwd: hub,
      env: {},
      host: () => fakeHost(),
    });
    expect(code).toBe(1);
    expect(JSON.parse(out[0] ?? "{}").error).toMatch(/no work item nope/);
  });

  it("reads a local branch that is ahead of origin, after a push that failed", async () => {
    const { hub } = project();
    git(hub, "switch", "-q", "cupola/catalog-api-sharing");
    await main(["run", "next", "catalog-api-sharing", "--json", "--session", "s1"], {
      out: () => {},
      err: () => {},
      cwd: hub,
      env: {},
      host: () => fakeHost(),
    });
    git(hub, "reset", "-q", "--soft", "HEAD~1");
    git(hub, "commit", "-qm", "unpushed record");
    git(hub, "push", "-qf", "origin", "HEAD~1:refs/heads/cupola/catalog-api-sharing");
    git(hub, "switch", "-q", "main");
    const result = await status(hub, draft);
    expect(result.json.run.active).toMatchObject({ session: "s1" });
  });

  it("does not hide an invalid document on the branch", async () => {
    const { hub } = project();
    git(hub, "switch", "-q", "cupola/catalog-api-sharing");
    const path = join(hub, ".cupola", "specs", "catalog-api-sharing.md");
    writeFileSync(path, "---\nkind: catalog\nmethod: 1\nid: something-else\ncomponent: api\n---\n");
    git(hub, "commit", "-qam", "break it");
    git(hub, "push", "-q");
    git(hub, "switch", "-q", "main");
    const out: string[] = [];
    const code = await main(["status", "catalog-api-sharing", "--json"], {
      out: (l) => out.push(l),
      err: () => {},
      cwd: hub,
      env: {},
      host: () => fakeHost(draft),
    });
    expect(code).toBe(1);
    expect(JSON.parse(out[0] ?? "{}").error).toMatch(/id is something-else/);
  });
});
