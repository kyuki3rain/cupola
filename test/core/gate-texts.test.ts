import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../src/core/sync.js";
import { forgetRemotes } from "../../src/git.js";
import type { Io } from "../../src/io.js";
import { main } from "../../src/main.js";
import { cupola, EPIC, git, merge, S1, type World, world } from "./world.js";

/**
 * What people read: the hold texts in plain words, the status labels, the host's addresses for the
 * changes that present a gate, `sync` saying what the host did, and the stale-checkout warning.
 */

beforeEach(() => forgetRemotes());

async function started(w: World) {
  expect((await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile])).code).toBe(0);
  merge(w, "epic/csv-export", "merge commit");
  await cupola(w, ["sync"]);
}

/** The CLI with text output, as a person reads it. */
async function text(w: World, argv: string[], io: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    cwd: w.hub,
    env: {},
    sleep: async () => {},
    ...io,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("hold texts", () => {
  it("says in plain words what a pause stops and keeps, and that it is per work", async () => {
    const w = world();
    await started(w);
    const said = await cupola(w, [
      "say",
      "spec:csv-export/api",
      "--by",
      "alice",
      "--text",
      "wait, this spec is wrong",
    ]);
    const shown = await cupola(w, ["interpret", said.json.id], {
      stdin: { reading: "hold", text: "you want to stop the api spec for now", work: undefined },
    });
    expect(shown.code, shown.err).toBe(0);
    const st = await cupola(w, ["status", "--by", "alice"]);
    const confirmation = st.json.open.find((m: { id: string }) => m.id === shown.json.message);
    expect(confirmation.text).toContain("the whole epic pauses, not only that spec");
    expect(confirmation.text).toContain("Nothing already merged is undone");
    expect(confirmation.text).toContain("you want to stop the api spec for now");
    expect(confirmation.text).not.toMatch(/phase boundary|is held/);

    // While the pause waits to be confirmed, the next phase does not start, and the run says why.
    const next = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(next.json).toMatchObject({ kind: "waiting", reason: "blocked" });
    expect(next.json.why).toMatch(
      /already running may finish and be recorded, but no next phase starts/,
    );

    await cupola(w, ["choose", shown.json.message, "confirm", "--by", "alice"]);
    // Asked with no recommendation, and with one.
    const asked = await cupola(w, ["ask", "work:csv-export", "--kind", "hold-question"], {
      stdin: {},
    });
    const question = (await cupola(w, ["status"])).json.open.find(
      (m: { id: string }) => m.id === asked.json.message,
    );
    expect(question.text).toContain("I have no recommendation.");
    expect(question.text).toMatch(/paused at alice's request/);
    expect(question.text).toContain("nothing already merged is undone");
    expect(question.options.map((o: { label: string }) => o.label).join(" ")).toMatch(
      /Rethink: the plan is rewritten and you are asked to start it again \(G1\); anything you asked to remove is dropped/,
    );
  });

  it("says which option it recommends", async () => {
    const w = world();
    await started(w);
    const said = await cupola(w, ["say", "work:csv-export", "--by", "alice", "--text", "wait"]);
    const shown = await cupola(w, ["interpret", said.json.id], {
      stdin: { reading: "hold", text: "hold it" },
    });
    await cupola(w, ["choose", shown.json.message, "confirm", "--by", "alice"]);
    const asked = await cupola(w, ["ask", "work:csv-export", "--kind", "hold-question"], {
      stdin: { recommendation: "rethink" },
    });
    const question = (await cupola(w, ["status"])).json.open.find(
      (m: { id: string }) => m.id === asked.json.message,
    );
    expect(question.text).toContain("I recommend rethink.");
  });
});

describe("the host's addresses and what sync did", () => {
  /** An adapter that presents each open change at an address, and says what it did the first time. */
  function host(): Adapter {
    let said = false;
    return {
      name: "fake",
      declares: () => ({ choices: false, closes: false }),
      ingest: async () => ({ warnings: [], inbound: [] }),
      reconcile: async (view) => {
        const did = said ? [] : ["posted 1 message"];
        said = true;
        return {
          warnings: [],
          did,
          changes: view.works
            .flatMap((x) => x.changes)
            .filter((c) => c.status === "open")
            .map((c) => ({ change: c.change, url: `https://host.test/pulls/${c.change}` })),
        };
      },
    };
  }

  it("prints the address of the change that presents G1 on epic new, status and sync", async () => {
    const w = world();
    const io = { adapters: async () => [host()] };
    const created = await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile], { io });
    expect(created.code, created.err).toBe(0);
    expect(created.json.url).toBe(`https://host.test/pulls/${created.json.change}`);
    expect(created.json.warnings).toEqual([
      "spec api has no goal: say in one line what the user gets from it (gate texts show it)",
    ]);

    const status = await text(w, ["status"], io);
    expect(status.out).toContain(`presented at: https://host.test/pulls/${created.json.change}`);

    const synced = await text(w, ["sync"], io);
    expect(synced.out).not.toContain("nothing new");
    expect(synced.out).toContain(`presented: ${created.json.change}`);
    const first = await text(w, ["sync"], { adapters: async () => [host()] });
    expect(first.out).toContain("posted 1 message");
  });

  it("says nothing new only when neither git nor the host did anything", async () => {
    const w = world();
    expect((await text(w, ["sync"])).out).toBe("nothing new in git or on the host");
  });
});

describe("status labels in words", () => {
  it("names what a draft epic and a running spec wait for", async () => {
    const w = world();
    await started(w);
    const out = (await text(w, ["status"])).out;
    expect(out).toContain("epic csv-export [api]: running");
    expect(out).toContain("spec api: running");
  });
});

describe("a stale checkout", () => {
  it("warns on status when the default branch is behind origin, and not when it is current", async () => {
    const w = world();
    expect((await text(w, ["status"])).err).not.toMatch(/behind/);
    writeFileSync(join(w.human, "more.txt"), "more\n");
    git(w.human, "add", "-A");
    git(w.human, "commit", "-qm", "more");
    git(w.human, "push", "-q", "origin", "HEAD:main");
    const status = await text(w, ["status"]);
    expect(status.err).toContain(
      "your checkout is 1 commit behind origin/main: run `git pull --ff-only` before starting",
    );
    // `epic new` warns too.
    const created = await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    expect(created.json.warnings.join("\n")).toMatch(/1 commit behind origin\/main/);
    git(w.hub, "pull", "-q", "--ff-only");
    expect((await text(w, ["status"])).err).not.toMatch(/behind/);
  });
});

describe("the epic's goals in the document", () => {
  it("accepts an epic with spec goals and warns, never refuses, when a goal is missing", async () => {
    const w = world();
    writeFileSync(
      w.epicFile,
      EPIC.replace(
        "    component: api\n",
        '    component: api\n    goal: "A user can export a list as CSV."\n',
      ),
    );
    const created = await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    expect(created.code, created.err).toBe(0);
    expect(created.json.warnings).toEqual([]);
  });
});
