import { describe, expect, it } from "vitest";
import { type GithubRepo, githubAdapter } from "../../src/adapters/github.js";
import { renderReleased, textsOf } from "../../src/adapters/github-text.js";
import type { Event } from "../../src/core/events.js";
import { type AdapterRun, sync } from "../../src/core/sync.js";
import type { Change, CodeHost, ListedChange } from "../../src/host/host.js";
import { choice, createEpic, ev, gateMessage, hold, merged, spec, work } from "../core/builders.js";
import { fakeForum, memoryLog } from "./rig.js";

/**
 * Pull requests as GitHub keeps them: several per branch, in any state. A host with a
 * listing (one call for all) or, when `list` is false, one that is asked branch by branch.
 */
interface Pr extends Change {
  branch: string;
  title: string;
  body: string;
}

function world(events: Event[], prs: Pr[], opts: { list?: boolean } = {}) {
  const log = memoryLog(events);
  const forum = fakeForum();
  const calls: string[] = [];
  const retargets: string[] = [];
  const get = (n: number) => {
    const p = prs.find((x) => x.number === n);
    if (!p) throw new Error(`no #${n}`);
    return p;
  };
  const host: CodeHost = {
    async findChange(branch) {
      calls.push(`find ${branch}`);
      return [...prs].reverse().find((p) => p.branch === branch);
    },
    ...(opts.list === false
      ? {}
      : {
          async listChanges() {
            calls.push("list");
            const changes: ListedChange[] = [...prs]
              .reverse()
              .map((p) => ({ ...p, comments: forum.comments_.get(p.number) ?? [] }));
            return { changes, complete: true };
          },
        }),
    async openChange({ branch, base, title, body, draft }) {
      const number = prs.length + 1;
      const p: Pr = {
        number,
        url: `https://example.test/pr/${number}`,
        state: "open",
        draft,
        base,
        branch,
        title,
        body,
      };
      prs.push(p);
      return p;
    },
    async updateChange(n, { title, body }) {
      Object.assign(get(n), { title, body });
    },
    async retargetChange(n, base) {
      get(n).base = base;
      retargets.push(`${n}:${base}`);
    },
    async closeChange(n) {
      get(n).state = "closed";
    },
    async markReady(n) {
      get(n).draft = false;
    },
    async markDraft(n) {
      get(n).draft = true;
    },
  };
  const repo: GithubRepo = { host, forum, base: () => "main" };
  const adapter = githubAdapter({ repo: () => repo });
  const run: AdapterRun = {
    adapters: [adapter],
    trusted: () => true,
    now: () => new Date("2026-12-08T00:00:00Z"),
  };
  const bodies = (n: number) => (forum.comments_.get(n) ?? []).map((c) => c.body);
  return { log, forum, prs, calls, retargets, run, bodies };
}

const pr = (
  number: number,
  branch: string,
  state: Change["state"],
  extra: Partial<Pr> = {},
): Pr => ({
  number,
  url: `https://example.test/pr/${number}`,
  state,
  draft: false,
  base: "main",
  branch,
  title: "old",
  body: "old body",
  ...extra,
});

const W = work("w");
const A = spec("w", "a");
const B = spec("w", "b");
const change = (id: string, about: Event["about"], gate: "G1" | "G2" | "G3", ref: string) =>
  ev("change.opened", about, { change: id, repo: "r", ref, gate });

/** G1 merged on the epic's branch, the work paused and rethought, G1 opened again on the same branch. */
const rethought = (): Event[] => [
  createEpic("w"),
  gateMessage("gate-w-g1-1", W, "G1"),
  change("c1", W, "G1", "epic/w"),
  merged("c1", W),
  ...hold("w", "alice", "1", "rethink"),
  choice("h1", "rethink", "alice", undefined, W),
  gateMessage("gate-w-g1-2", W, "G1"),
  change("c2", W, "G1", "epic/w"),
];

describe("a branch shared by the attempts of a gate (G7)", () => {
  for (const list of [true, false]) {
    it(`posts 'Started' only on the merged pull request, never on the new unmerged one (${list ? "listed" : "asked"})`, async () => {
      const r = world(rethought(), [pr(1, "epic/w", "merged"), pr(2, "epic/w", "open")], { list });
      await sync(r.log, undefined, r.run);
      // A host that can only be asked for the newest pull request has no merged one to show.
      expect(r.bodies(1).some((b) => b.includes("notice merged:c1"))).toBe(list);
      expect(r.bodies(2).some((b) => b.includes("notice merged:"))).toBe(false);
    });
  }

  it("closes a 'Started' notice that was left on a pull request that is not the merged one", async () => {
    const r = world(rethought(), [pr(1, "epic/w", "merged"), pr(2, "epic/w", "open")]);
    r.forum.comment(2, "cupola-account", "**Started.**\n\n<!-- cupola:notice merged:c1 -->");
    await sync(r.log, undefined, r.run);
    const old = r.bodies(2).find((b) => b.includes("notice merged:c1")) ?? "";
    expect(old).toContain("<!-- cupola:closed -->");
  });

  it("reads the host once for all branches", async () => {
    const r = world(rethought(), [pr(1, "epic/w", "merged"), pr(2, "epic/w", "open")]);
    await sync(r.log, undefined, r.run);
    expect(r.calls.filter((c) => c === "list")).toHaveLength(1);
    expect(r.calls.filter((c) => c.startsWith("find"))).toEqual([]);
  });
});

describe("a pull request whose change the AI closed (G2)", () => {
  const events = (): Event[] => [
    ...rethought().slice(0, 1),
    gateMessage("gate-w-g1-1", W, "G1"),
    change("c1", W, "G1", "epic/w"),
    merged("c1", W),
    ...hold("w", "alice", "1", "rethink"),
    choice("h1", "rethink", "alice", undefined, W),
    gateMessage("gate-w-a-g2-1", A, "G2"),
    change("ca", A, "G2", "spec/w/a"),
    ev("change.closed", A, { change: "ca" }),
    gateMessage("gate-w-g1-2", W, "G1"),
    change("c2", W, "G1", "epic/w"),
  ];

  it("is closed with a plain note that points to the new start request, and a one-line body", async () => {
    const r = world(events(), [
      pr(1, "epic/w", "merged"),
      pr(2, "spec/w/a", "open", { title: "G2 acceptance: w/a", body: "merge to accept" }),
    ]);
    await sync(r.log, undefined, r.run);
    const closed = r.prs.find((p) => p.number === 2);
    expect(closed?.state).toBe("closed");
    expect(closed?.body).not.toContain("merge to accept");
    expect(closed?.title.startsWith("Closed:")).toBe(true);
    const note = r.bodies(2).find((b) => b.includes("notice replaced:ca")) ?? "";
    expect(note).toContain("Replaced");
    expect(note).toContain("Wait for the new start request (#3)");
    // The start request got its own pull request, which is not the closed one.
    expect(r.prs.find((p) => p.branch === "epic/w" && p.state === "open")?.number).toBe(3);
  });

  it("opens a new pull request when the branch's gate is opened again, and does not read the retired one as a closing", async () => {
    const r = world(events(), [pr(1, "epic/w", "merged"), pr(2, "spec/w/a", "open")]);
    await sync(r.log, undefined, r.run);
    r.log.all.push(gateMessage("gate-w-a-g2-2", A, "G2"), change("ca2", A, "G2", "spec/w/a"));
    const warnings = (await sync(r.log, undefined, r.run)).warnings;
    expect(warnings).toEqual([]);
    expect(r.prs.filter((p) => p.branch === "spec/w/a").map((p) => p.state)).toEqual([
      "closed",
      "open",
    ]);
    expect(r.log.all.some((e) => e.kind === "change.closed" && e.change === "ca2")).toBe(false);
  });

  it("leaves alone a pull request that an open change of the log still uses", async () => {
    const r = world(
      [
        createEpic("w"),
        gateMessage("gate-w-g1-1", W, "G1"),
        change("c1", W, "G1", "epic/w"),
        ev("change.closed", W, { change: "c1" }),
        gateMessage("gate-w-g1-2", W, "G1"),
        change("c2", W, "G1", "epic/w"),
      ],
      [pr(1, "epic/w", "open")],
    );
    await sync(r.log, undefined, r.run);
    expect(r.prs[0]?.state).toBe("open");
  });
});

describe("a work that is paused (G3)", () => {
  const paused = (): Event[] => [
    createEpic("w"),
    gateMessage("gate-w-g1-1", W, "G1"),
    change("c1", W, "G1", "epic/w"),
    merged("c1", W),
    gateMessage("gate-w-a-g2-1", A, "G2"),
    change("ca", A, "G2", "spec/w/a"),
    gateMessage("gate-w-b-g2-1", B, "G2"),
    change("cb", B, "G2", "spec/w/b"),
    ...hold("w", "alice", "1", "go-on"),
  ];

  it("makes every open pull request of the work a draft, each with the pause notice and a pointer to the question", async () => {
    const r = world(paused(), [pr(1, "spec/w/a", "open"), pr(2, "spec/w/b", "open")]);
    await sync(r.log, undefined, r.run);
    expect(r.prs.map((p) => p.draft)).toEqual([true, true]);
    const notes = [1, 2].map((n) => r.bodies(n).find((b) => b.includes("notice held:h1")) ?? "");
    expect(notes.every((n) => n.includes("Paused"))).toBe(true);
    expect(notes.some((n) => /question is on (#\d|https)/.test(n))).toBe(true);
    // Ready again, and the notices close, once the pause is answered.
    r.log.all.push(choice("h1", "go-on", "alice", undefined, W));
    await sync(r.log, undefined, r.run);
    expect(r.prs.map((p) => p.draft)).toEqual([false, false]);
    for (const n of [1, 2]) {
      const closed = r.bodies(n).find((b) => b.includes("notice held:h1")) ?? "";
      expect(closed).toContain("<!-- cupola:closed -->");
    }
  });
});

describe("a pull request reused for a later round (G9)", () => {
  it("is moved to the branch its change goes to, and one already right is not touched", async () => {
    const r = world(
      [
        createEpic("w"),
        gateMessage("gate-w-g1-1", W, "G1"),
        change("c1", W, "G1", "epic/w"),
        merged("c1", W),
        gateMessage("gate-w-a-g2-2", A, "G2"),
        change("ca", A, "G2", "spec/w/a"),
        gateMessage("gate-w-b-g2-1", B, "G2"),
        change("cb", B, "G2", "spec/w/b"),
      ],
      [pr(1, "spec/w/a", "open", { base: "epic/w" }), pr(2, "spec/w/b", "open", { base: "main" })],
    );
    await sync(r.log, undefined, r.run);
    expect(r.retargets).toEqual(["1:main"]);
    expect(r.prs[0]?.body).toContain("into `main`");
  });
});

describe("what Cupola says (G4, G10, G11)", () => {
  it("labels every comment as the AI's, before the text and above the markers", async () => {
    const r = world(rethought(), [pr(1, "epic/w", "merged"), pr(2, "epic/w", "open")]);
    await sync(r.log, undefined, r.run);
    const all = [1, 2].flatMap((n) => r.bodies(n));
    expect(all.length).toBeGreaterThan(0);
    for (const b of all) expect(b.startsWith("**Cupola (the AI) says:**")).toBe(true);
  });

  it("never cuts the quoted question in the middle of a sentence", async () => {
    const long = `${"Which of the many stores should the export use for the shared catalog, given what we know about the way the nightly job runs on a Sunday".padEnd(200, " x")}. And more.`;
    const r = world(
      [
        ...rethought(),
        ev("message.opened", W, {
          id: "q9",
          messageKind: "question",
          text: long,
          blocking: true,
          options: [{ key: "a" }],
        }),
      ],
      [pr(1, "epic/w", "merged"), pr(2, "epic/w", "open")],
    );
    await sync(r.log, undefined, r.run);
    const note = r.bodies(2).join("\n");
    expect(note).not.toContain("…");
    expect(note).toContain("a question on this work");
  });

  it("says in plain words that merging is the last step, and what was left out, in both languages", () => {
    const en = renderReleased("w", [], {
      title: "Shop",
      specs: ["a"],
      dropped: ["b"],
      texts: textsOf("en"),
    });
    expect(en).toContain("was the last step");
    expect(en).not.toMatch(/G[123]/);
    expect(en).toContain("Left out at your request: `b`");
    const ja = renderReleased("w", [], {
      title: "Shop",
      specs: ["a"],
      dropped: ["b"],
      texts: textsOf("ja"),
    });
    expect(ja).toContain("最後のステップ");
    expect(ja).toContain("ご依頼により外したもの");
  });

  it("tells every gate's pull request that Cupola answers when the AI next runs, and what main is", async () => {
    const r = world(
      [
        createEpic("w"),
        gateMessage("gate-w-g1-1", W, "G1"),
        change("c1", W, "G1", "epic/w"),
        merged("c1", W),
        gateMessage("gate-w-a-g2-1", A, "G2"),
        change("ca", A, "G2", "spec/w/a"),
      ],
      [],
    );
    await sync(r.log, undefined, r.run);
    const body = r.prs.find((p) => p.branch === "spec/w/a")?.body ?? "";
    expect(body).toContain("Cupola reacts here the next time the AI runs");
    expect(body).toContain("is what runs for users");
  });
});
