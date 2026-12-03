import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commitPaths } from "../src/git.js";
import { main } from "../src/main.js";
import { fakeHost } from "./fake-host.js";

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
  review: { reviewer: "subagent", max_rounds: 3 },
};

const catalogDoc = `---
kind: catalog
method: 1
id: catalog-api-sharing
component: api
area: sharing
filed: 2026-11-19
filed-by: cupola-catalog
---

# Catalog api / sharing
`;

/** A repository with a catalog spec, on a branch that tracks a bare remote. */
function project(): { dir: string; remote: string } {
  const base = mkdtempSync(join(tmpdir(), "cupola-run-"));
  const remote = join(base, "remote.git");
  const dir = join(base, "work");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  git(dir, "config", "user.email", "ana@example.com");
  git(dir, "config", "user.name", "Ana");
  mkdirSync(join(dir, ".cupola"));
  writeFileSync(join(dir, ".cupola", "config.json"), JSON.stringify(config));
  mkdirSync(join(dir, ".cupola", "specs"), { recursive: true });
  writeFileSync(join(dir, ".cupola", "specs", "catalog-api-sharing.md"), catalogDoc);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  git(dir, "remote", "add", "origin", remote);
  git(dir, "push", "-qu", "origin", "main");
  git(dir, "switch", "-qc", "cupola/catalog-api-sharing");
  return { dir, remote };
}

async function cupola(cwd: string, ...argv: string[]) {
  return cupolaAs("s1", cwd, ...argv);
}

async function cupolaAs(session: string, cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main([...argv, "--json", "--session", session], {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    cwd,
    env: {},
    now: () => new Date("2026-11-19T00:00:00Z"),
    host: () => fakeHost(),
  });
  return { code, json: out.length ? JSON.parse(out.join("\n")) : undefined, err: err.join("\n") };
}

function writeOutcome(dir: string, outcome: object): string {
  const path = join(".cupola", "runs", "catalog-api-sharing", "outcome.json");
  writeFileSync(join(dir, path), JSON.stringify(outcome));
  return path;
}

const recordOf = (dir: string) =>
  JSON.parse(
    readFileSync(join(dir, ".cupola", "runs", "catalog-api-sharing", "record.json"), "utf8"),
  );

describe("cupola run", () => {
  it("runs a catalog spec phase by phase to acceptance, committing and pushing the record", async () => {
    const { dir, remote } = project();

    const first = await cupola(dir, "run", "next", "catalog-api-sharing");
    expect(first.code).toBe(0);
    expect(first.json).toMatchObject({
      phase: "survey-draft",
      skill: "cupola-catalog-draft",
      given: {
        document: ".cupola/specs/catalog-api-sharing.md",
        record: ".cupola/runs/catalog-api-sharing/record.json",
        work: { kind: "catalog", mode: "catalog", component: "api", epic: null },
      },
    });
    expect(readFileSync(first.json.given.templates.card, "utf8")).toMatch(/^---\nkind: card/);
    expect(recordOf(dir).review).toEqual({ rounds: 0, max: 3 });
    expect(git(remote, "log", "-1", "--format=%s", "cupola/catalog-api-sharing")).toBe(
      "cupola: catalog-api-sharing: start survey-draft",
    );

    for (const phase of ["survey-draft", "tag-pin", "mutation", "review"]) {
      if (phase !== "survey-draft") {
        expect((await cupola(dir, "run", "next", "catalog-api-sharing")).json.phase).toBe(phase);
      }
      const outcome = writeOutcome(dir, { phase, result: "done", note: `${phase} ok` });
      const recorded = await cupola(
        dir,
        "run",
        "record",
        "catalog-api-sharing",
        "--outcome",
        outcome,
      );
      expect(recorded.json).toEqual({ continue: true });
    }

    const end = await cupola(dir, "run", "next", "catalog-api-sharing");
    expect(end.json).toEqual({
      spec: "catalog-api-sharing",
      stopped: "acceptance",
      note: "every phase is done; look back over the record, then finish with `cupola run finish`",
    });
    expect(recordOf(dir).active).toBeNull();
    expect(git(dir, "status", "--porcelain", "--", ".cupola/runs")).toBe("");
    expect(git(dir, "ls-files", ".cupola/runs")).toBe(
      ".cupola/runs/catalog-api-sharing/record.json",
    );
  });

  it("stops at a decision until the cards are answered", async () => {
    const { dir } = project();
    await cupola(dir, "run", "next", "catalog-api-sharing");
    const cards = join(dir, ".cupola", "runs", "catalog-api-sharing", "cards");
    mkdirSync(cards);
    const card = (answer: string) =>
      `---\nkind: card\nmethod: 1\ncard: 1\ntype: looks-wrong\nrecommended: A\noptions:\n  A: keep-as-is\nanswer: ${answer}\n---\n\n# Q?\n`;
    writeFileSync(join(cards, "1-q.md"), card(""));
    const outcome = writeOutcome(dir, {
      phase: "survey-draft",
      result: "cards",
      cards: ["1-q.md"],
      note: "1 card",
    });

    const recorded = await cupola(
      dir,
      "run",
      "record",
      "catalog-api-sharing",
      "--outcome",
      outcome,
    );
    expect(recorded.json).toEqual({
      continue: false,
      result: { spec: "catalog-api-sharing", stopped: "decision", note: "1 card" },
    });
    expect((await cupola(dir, "run", "next", "catalog-api-sharing")).json.stopped).toBe("decision");

    writeFileSync(join(cards, "1-q.md"), card("A"));
    expect((await cupola(dir, "run", "next", "catalog-api-sharing")).json.phase).toBe("tag-pin");
  });

  it("explains what is missing", async () => {
    const { dir } = project();
    const unknown = await cupola(dir, "run", "next", "nope");
    expect(unknown.code).toBe(1);
    expect(unknown.json.error).toMatch(
      /nope runs on cupola\/nope, but this checkout is on cupola\/catalog-api-sharing/,
    );

    const traversal = await cupola(dir, "run", "next", "../../etc/passwd");
    expect(traversal.json.error).toMatch(/not a work id/);

    const noSession = await main(["run", "next", "catalog-api-sharing"], {
      out: () => {},
      err: () => {},
      cwd: dir,
      env: {},
    });
    expect(noSession).toBe(1);

    const noRecord = await cupola(
      dir,
      "run",
      "record",
      "catalog-api-sharing",
      "--outcome",
      "x.json",
    );
    expect(noRecord.json.error).toMatch(/no progress record/);
  });

  it("asks origin for its default branch when origin/HEAD is not set", async () => {
    const { dir, remote } = project();
    git(remote, "symbolic-ref", "HEAD", "refs/heads/cupola/catalog-api-sharing");
    git(dir, "push", "-q", "origin", "HEAD");
    const result = await cupola(dir, "run", "next", "catalog-api-sharing");
    expect(result.json.error).toMatch(/cupola\/catalog-api-sharing is the default branch/);
  });

  it("reads the outcome only from inside the repository", async () => {
    const { dir } = project();
    await cupola(dir, "run", "next", "catalog-api-sharing");
    const outside = await cupola(
      dir,
      "run",
      "record",
      "catalog-api-sharing",
      "--outcome",
      "../../etc/passwd",
    );
    expect(outside.json.error).toMatch(/must be a file in this repository/);
  });

  it("refuses to run on the default branch", async () => {
    const { dir } = project();
    git(dir, "switch", "-q", "main");
    const result = await cupola(dir, "run", "next", "catalog-api-sharing");
    expect(result.json.error).toMatch(/main is the default branch/);
  });

  it("takes the outcome path from the repository root, from any directory", async () => {
    const { dir } = project();
    const first = await cupola(dir, "run", "next", "catalog-api-sharing");
    writeOutcome(dir, { phase: "survey-draft", result: "done", note: "ok" });
    const sub = join(dir, "services", "api");
    mkdirSync(sub, { recursive: true });
    const recorded = await cupola(
      sub,
      "run",
      "record",
      "catalog-api-sharing",
      "--outcome",
      first.json.given.outcome,
    );
    expect(recorded.json).toEqual({ continue: true });
  });

  it("refuses to write over a newer record on origin", async () => {
    const { dir, remote } = project();
    await cupola(dir, "run", "next", "catalog-api-sharing");
    const other = join(dir, "..", "other");
    execFileSync("git", ["clone", "-q", "-b", "cupola/catalog-api-sharing", remote, other]);
    git(other, "config", "user.email", "kim@example.com");
    git(other, "config", "user.name", "Kim");
    const record = JSON.parse(
      readFileSync(join(other, ".cupola/runs/catalog-api-sharing/record.json"), "utf8"),
    );
    record.serial += 5;
    writeFileSync(
      join(other, ".cupola/runs/catalog-api-sharing/record.json"),
      JSON.stringify(record),
    );
    git(other, "commit", "-qam", "ahead");
    git(other, "push", "-q");

    const result = await cupola(dir, "run", "next", "catalog-api-sharing");
    expect(result.json.error).toMatch(
      /origin has commits on cupola\/catalog-api-sharing that are not here; pull/,
    );
  });

  it("resumes a fix a No-Go sent back from the phase it names", async () => {
    const { dir } = project();
    const specs = join(dir, ".cupola", "specs");
    writeFileSync(
      join(specs, "share-twice.md"),
      "---\nkind: fix\nmethod: 1\nid: share-twice\ncomponent: api\nrestores: [sharing.once]\nfiled: 2026-11-19\nfiled-by: cupola-intake\n---\n",
    );
    git(dir, "switch", "-qc", "cupola/share-twice");
    const cards = join(dir, ".cupola", "runs", "share-twice", "cards");
    mkdirSync(cards, { recursive: true });
    writeFileSync(
      join(cards, "3-twice.md"),
      "---\nkind: card\nmethod: 1\ncard: 3\ntype: no-go\nabout: [sharing.once]\nredo: impl\n---\n\n# Twice\n",
    );
    const result = await cupola(dir, "run", "next", "share-twice");
    expect(result.json.phase).toBe("impl");
    expect(result.json.given.noGos).toEqual([".cupola/runs/share-twice/cards/3-twice.md"]);
    const record = JSON.parse(
      readFileSync(join(dir, ".cupola/runs/share-twice/record.json"), "utf8"),
    );
    expect(record.started_from).toEqual({ card: 3 });
    expect(record.phases[0]).toMatchObject({ name: "reproduce", state: "done" });
  });

  it("takes over a run left by a session that died", async () => {
    const { dir } = project();
    await cupolaAs("dead", dir, "run", "next", "catalog-api-sharing");
    const held = await cupola(dir, "run", "next", "catalog-api-sharing");
    expect(held.json.error).toMatch(/--take-over/);
    const id = recordOf(dir).active.id;
    const taken = await cupola(dir, "run", "next", "catalog-api-sharing", "--take-over", id);
    expect(taken.json).toMatchObject({ phase: "survey-draft", restarted: true });
  });

  it("starts again from a No-Go written after the run reached acceptance", async () => {
    const { dir } = project();
    for (const phase of ["survey-draft", "tag-pin", "mutation", "review"]) {
      await cupola(dir, "run", "next", "catalog-api-sharing");
      const o = writeOutcome(dir, { phase, result: "done", note: "ok" });
      await cupola(dir, "run", "record", "catalog-api-sharing", "--outcome", o);
    }
    expect((await cupola(dir, "run", "next", "catalog-api-sharing")).json.stopped).toBe(
      "acceptance",
    );
    const lineage = recordOf(dir).lineage;

    const cards = join(dir, ".cupola", "runs", "catalog-api-sharing", "cards");
    mkdirSync(cards, { recursive: true });
    writeFileSync(
      join(cards, "1-wrong.md"),
      "---\nkind: card\nmethod: 1\ncard: 1\ntype: no-go\nabout: [sharing.x]\nredo: tag-pin\n---\n\n# Wrong\n",
    );
    expect((await cupola(dir, "run", "next", "catalog-api-sharing")).json.phase).toBe("tag-pin");
    expect(recordOf(dir).lineage).not.toBe(lineage);
    expect(recordOf(dir).started_from).toEqual({ card: 1 });
  });

  it("waits for a pull when origin moved on, then carries on", async () => {
    const { dir, remote } = project();
    await cupola(dir, "run", "next", "catalog-api-sharing");
    const other = join(dir, "..", "other2");
    execFileSync("git", ["clone", "-q", "-b", "cupola/catalog-api-sharing", remote, other]);
    git(other, "config", "user.email", "kim@example.com");
    git(other, "config", "user.name", "Kim");
    writeFileSync(join(other, "unrelated.txt"), "x");
    git(other, "add", ".");
    git(other, "commit", "-qm", "unrelated");
    git(other, "push", "-q");

    const o = writeOutcome(dir, { phase: "survey-draft", result: "done", note: "ok" });
    const refused = await cupola(dir, "run", "record", "catalog-api-sharing", "--outcome", o);
    expect(refused.code).toBe(1);
    expect(refused.json.error).toMatch(/pull origin cupola\/catalog-api-sharing first/);

    git(dir, "pull", "-q", "--no-rebase", "origin", "cupola/catalog-api-sharing");
    const recorded = await cupola(dir, "run", "record", "catalog-api-sharing", "--outcome", o);
    expect(recorded.json).toEqual({ continue: true });
    expect(git(dir, "status", "-sb").split("\n")[0]).not.toMatch(/ahead/);
  });

  it("names the reason when a push is rejected", async () => {
    const { dir, remote } = project();
    git(dir, "push", "-qu", "origin", "HEAD");
    const other = join(dir, "..", "other3");
    execFileSync("git", ["clone", "-q", "-b", "cupola/catalog-api-sharing", remote, other]);
    git(other, "config", "user.email", "kim@example.com");
    git(other, "config", "user.name", "Kim");
    writeFileSync(join(other, "x.txt"), "x");
    git(other, "add", ".");
    git(other, "commit", "-qm", "x");
    git(other, "push", "-q");

    mkdirSync(join(dir, ".cupola", "runs", "w"), { recursive: true });
    writeFileSync(join(dir, ".cupola", "runs", "w", "record.json"), "{}");
    await expect(
      commitPaths(dir, "cupola/catalog-api-sharing", [".cupola/runs/w"], "w"),
    ).rejects.toThrow(/could not push it \(! \[rejected\]/);
  });
});
