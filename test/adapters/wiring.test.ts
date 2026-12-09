import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { adaptersFor } from "../../src/adapters/index.js";
import type { Adapter } from "../../src/core/sync.js";
import { forgetRemotes } from "../../src/git.js";
import { main } from "../../src/main.js";
import { cupola, world } from "../core/world.js";
import { multiRepo } from "../workspace-fixture.js";

const config = (host: string) => ({
  version: 1,
  language: "en",
  hub: "acme/acme",
  components: [{ name: "api", path: ".", role: "API" }],
  host: { kind: host },
  tracker: { kind: "files" },
});

function repoWith(cfg?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "cupola-adapters-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  if (cfg !== undefined) {
    mkdirSync(join(dir, ".cupola"));
    writeFileSync(join(dir, ".cupola", "config.json"), JSON.stringify(cfg));
  }
  return dir;
}

describe("which adapter runs", () => {
  it("is the GitHub adapter for a GitHub host", async () => {
    expect((await adaptersFor(repoWith(config("github")))).map((a) => a.name)).toEqual(["github"]);
  });

  it("is made for a workspace of several repositories, cloned or not", async () => {
    const m = multiRepo();
    expect((await adaptersFor(m.hub)).map((a) => a.name)).toEqual(["github"]);
    await m.cupola(m.hub, "workspace", "setup");
    expect((await adaptersFor(m.hub)).map((a) => a.name)).toEqual(["github"]);
  });

  it("is none for a plain git host: `cupola status` is its only window", async () => {
    expect(await adaptersFor(repoWith(config("git")))).toEqual([]);
  });

  it("is none without a configuration", async () => {
    expect(await adaptersFor(repoWith())).toEqual([]);
  });
});

describe("the sync point in the CLI", () => {
  const failing = (calls: string[]): Adapter => ({
    name: "flaky",
    declares: () => ({ choices: false, closes: false }),
    async ingest() {
      calls.push("ingest");
      throw new Error("host unreachable");
    },
    async reconcile() {
      calls.push("reconcile");
      return { warnings: ["one change could not be shown"] };
    },
  });

  async function run(argv: string[], adapters: Adapter[]) {
    const w = world();
    // The hub needs an epic for there to be something to show.
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    forgetRemotes();
    const out: string[] = [];
    const err: string[] = [];
    const code = await main([...argv], {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      cwd: w.hub,
      env: {},
      adapters: async () => adapters,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("ingests before and reconciles after `status`, and a failing host is a warning line only", async () => {
    const calls: string[] = [];
    const r = await run(["status"], [failing(calls)]);
    expect(r.code).toBe(0);
    expect(calls).toEqual(["ingest", "reconcile"]);
    expect(r.out).toContain("csv-export");
    expect(r.err).toContain("warning: flaky: host unreachable");
    expect(r.err).toContain("warning: flaky: one change could not be shown");
  });

  it("keeps machine output clean: the warnings are on the error stream", async () => {
    const r = await run(["status", "--json"], [failing([])]);
    expect(() => JSON.parse(r.out)).not.toThrow();
    expect(r.err).toContain("warning: flaky");
  });

  it("runs at `sync`, and at each reading of `wait`", async () => {
    const calls: string[] = [];
    const a = failing(calls);
    await run(["sync"], [a]);
    expect(calls).toEqual(["ingest", "reconcile"]);
    calls.length = 0;
    const r = await run(
      ["wait", "--until", "no-open-blocking", "--timeout", "1", "--interval", "1"],
      [a],
    );
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.slice(0, 2)).toEqual(["ingest", "reconcile"]);
    // The same warning is said once, however many readings.
    expect(r.err.match(/host unreachable/g)?.length).toBe(1);
  }, 30_000);
});
