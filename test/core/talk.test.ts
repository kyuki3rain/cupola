import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { derive, whoseTurn } from "../../src/core/derive.js";
import type { Event } from "../../src/core/events.js";
import { LIGHT_PHASES, progress } from "../../src/core/phases.js";
import { trustAt, trustFrom } from "../../src/core/trust.js";
import {
  choice,
  createEpic,
  ev,
  gateMessage,
  hold,
  merged,
  openChange,
  person,
  question,
  spec,
  work,
} from "./builders.js";

/** Messages, words, and the hold as a state machine: what moves a work, and what never does. */

const run = (events: Event[], trusted: (p: string) => boolean = () => true) =>
  derive(events, { trusted, specs: () => ["s1"] });

const started = (): Event[] => [
  createEpic("e1"),
  gateMessage("g1", work("e1"), "G1"),
  openChange("p1", work("e1"), "G1"),
  merged("p1", work("e1")),
];

const words = (id: string, text: string, who = "alice", about = work("e1")) =>
  ev("words.received", about, { id, text }, person(who));

const confirmation = (id: string, proposal: Record<string, unknown>, extra = {}) =>
  ev("message.opened", work("e1"), {
    id,
    messageKind: "confirmation",
    text: "shown back",
    blocking: true,
    addressee: "alice",
    options: [{ key: "confirm" }, { key: "cancel" }],
    proposal,
    ...extra,
  });

describe("the hold state machine", () => {
  it("running -> held -> running: go on returns to where it was held from", () => {
    const d = run([...started(), ...hold("e1"), choice("h1", "go-on")]);
    expect(d.works.e1?.state).toBe("running");
    expect(d.works.e1?.heldBy).toBeUndefined();
  });

  it("before G1 -> held -> before G1: go on does not make a draft run", () => {
    const d = run([createEpic("e1"), ...hold("e1"), choice("h1", "go-on")]);
    expect(d.works.e1?.state).toBe("before-g1");
  });

  it("held -> before G1 on rethink, marked as rethinking until G1 passes again", () => {
    const rethought = [...started(), ...hold("e1"), choice("h1", "rethink")];
    const d = run(rethought);
    expect(d.works.e1?.state).toBe("before-g1");
    expect(d.works.e1?.rethinking).toBe(true);
    const again = run([
      ...rethought,
      gateMessage("g1b", work("e1"), "G1"),
      openChange("p2", work("e1"), "G1"),
      merged("p2", work("e1")),
    ]);
    expect(again.works.e1?.state).toBe("running");
    expect(again.works.e1?.rethinking).toBeUndefined();
  });

  it("held -> stopped on stop with a reason, and not without one", () => {
    const refused = run([...started(), ...hold("e1"), choice("h1", "stop")]);
    expect(refused.works.e1?.state).toBe("held");
    expect(refused.rejected.map((r) => r.reason)).toEqual(["stopping takes a reason"]);
    const stopped = run([
      ...started(),
      ...hold("e1"),
      choice("h1", "stop", "alice", "no longer needed"),
    ]);
    expect(stopped.works.e1?.state).toBe("stopped");
    expect(stopped.works.e1?.stopReason).toBe("no longer needed");
  });

  it("rethink is for an epic only", () => {
    const catalog = ev("work.created", work("k1"), {
      work: "k1",
      workKind: "catalog",
      component: "api",
      from: "t",
      cases: [],
    });
    const d = run([catalog, ...hold("k1"), choice("h1", "rethink")]);
    expect(d.works.k1?.state).toBe("held");
    expect(d.rejected[0]?.reason).toMatch(/only an epic/);
  });

  it("only a trusted person's confirmation holds; a stranger's is not counted", () => {
    const events = [
      ...started(),
      words("w1", "wait", "mallory"),
      confirmation("c1", { kind: "hold" }),
    ];
    const d = run([...events, choice("c1", "confirm", "mallory")], (p) => p !== "mallory");
    expect(d.works.e1?.state).toBe("running");
    expect(d.rejected[0]?.reason).toMatch(/not trusted/);
    expect(d.uninterpreted).toEqual([]);
  });

  it("a hold cannot be confirmed twice or on a held work", () => {
    const d = run([
      ...started(),
      ...hold("e1"),
      confirmation("c2", { kind: "hold" }),
      choice("c2", "confirm"),
    ]);
    expect(d.rejected.at(-1)?.reason).toBe("the work cannot be held now");
    // The refused confirmation stays open: it can still be cancelled.
    expect(d.open.map((m) => m.id)).toContain("c2");
  });

  it("who held is who the hold question goes to", () => {
    const d = run([...started(), ...hold("e1", "bob")]);
    expect(d.works.e1?.heldBy).toBe("bob");
    expect(d.open.find((m) => m.id === "h1")?.addressee).toBe("bob");
  });
});

describe("a change closed by hand", () => {
  const closed = (who: string) => ev("change.closed", work("e1"), { change: "p1" }, person(who));

  it("is a hold by whoever closed it, from where the work was", () => {
    const d = run([
      createEpic("e1"),
      gateMessage("g1", work("e1"), "G1"),
      openChange("p1", work("e1"), "G1"),
      closed("bob"),
    ]);
    expect(d.works.e1?.state).toBe("held");
    expect(d.works.e1?.heldFrom).toBe("before-g1");
    expect(d.works.e1?.heldBy).toBe("bob");
    // The gate has nothing left to accept: its message is moot, and resuming opens a new round.
    expect(d.open).toEqual([]);
    expect(whoseTurn(d).next).toEqual({
      kind: "ai",
      step: "hold-question",
      work: "e1",
      heldBy: "bob",
    });
  });

  it("is not a hold when Cupola closed it (an earlier round), or a stranger did", () => {
    const base = [createEpic("e1"), openChange("p1", work("e1"), "G1")];
    const byAi = run([...base, ev("change.closed", work("e1"), { change: "p1" })]);
    expect(byAi.works.e1?.state).toBe("before-g1");
    const stranger = run([...base, closed("mallory")], (p) => p !== "mallory");
    expect(stranger.works.e1?.state).toBe("before-g1");
    expect(stranger.changes.p1?.status).toBe("open");
    expect(stranger.rejected).toHaveLength(1);
  });
});

describe("words never move a work", () => {
  it("are kept and wait to be read: the AI's turn, next is cupola-talk", () => {
    const d = run([...started(), words("w1", "wait, let me think")]);
    expect(d.works.e1?.state).toBe("running");
    expect(d.uninterpreted.map((w) => w.id)).toEqual(["w1"]);
    const turn = whoseTurn(d);
    expect(turn.ai).toBe(true);
    expect(turn.next.kind === "ai" && turn.next.step).toBe("talk");
  });

  it("read as a reply, they are answered and recorded at once and are not open", () => {
    const d = run([
      ...started(),
      words("w1", "what does E1 check?"),
      ev("words.interpreted", work("e1"), { words: "w1", reading: { kind: "reply" } }),
      ev("message.opened", work("e1"), {
        id: "reply-w1",
        messageKind: "reply",
        text: "the header row",
        blocking: false,
        options: [],
      }),
    ]);
    expect(d.uninterpreted).toEqual([]);
    expect(d.open).toEqual([]);
    expect(d.replies.map((r) => r.id)).toEqual(["reply-w1"]);
    expect(d.works.e1?.state).toBe("running");
  });

  it("read as a hold, they move nothing until the person confirms", () => {
    const shown = [
      ...started(),
      words("w1", "wait"),
      ev("words.interpreted", work("e1"), { words: "w1", reading: { kind: "hold" } }),
      confirmation("c1", { kind: "hold" }),
    ];
    expect(run(shown).works.e1?.state).toBe("running");
    expect(run([...shown, choice("c1", "cancel")]).works.e1?.state).toBe("running");
    expect(run([...shown, choice("c1", "confirm")]).works.e1?.state).toBe("held");
  });

  it("confirming one of several readings carries out that reading", () => {
    const alt = confirmation(
      "c1",
      { kind: "hold" },
      {
        options: [{ key: "answer-a" }, { key: "hold" }, { key: "cancel" }],
        proposal: undefined,
        proposals: {
          "answer-a": { kind: "answer", message: "q", option: "a" },
          hold: { kind: "hold" },
        },
      },
    );
    const base = [...started(), question("q", work("e1")), alt];
    const held = run([...base, choice("c1", "hold")]);
    expect(held.works.e1?.state).toBe("held");
    expect(held.open.map((m) => m.id)).toEqual(["q"]);
    const answered = run([...base, choice("c1", "answer-a")]);
    expect(answered.works.e1?.state).toBe("running");
    expect(answered.answers.q?.option).toBe("a");
    expect(answered.answers.q?.by).toEqual(person("alice"));
  });

  it("a confirmation that cannot be carried out is not counted, and stays open", () => {
    const d = run([
      ...started(),
      question("q", work("e1")),
      confirmation("c1", { kind: "answer", message: "q", option: "zz" }),
      choice("c1", "confirm"),
    ]);
    expect(d.rejected[0]?.reason).toMatch(/not one of its options/);
    expect(d.open.map((m) => m.id)).toEqual(["q", "c1"]);
  });
});

describe("messages from the AI", () => {
  it("do not block unless they say so, and stay visible while unanswered", () => {
    const d = run([...started(), question("q", work("e1"), { blocking: false })]);
    const turn = whoseTurn(d);
    expect(turn.persons).toEqual([]);
    expect(turn.nonBlocking.map((m) => m.id)).toEqual(["q"]);
    expect(turn.ai).toBe(true);
  });

  it("an answer that departs from the recommendation takes a reason, and nothing else does", () => {
    const q = [...started(), question("q", work("e1"), { blocking: false })];
    const bare = run([...q, choice("q", "b")]);
    expect(bare.rejected[0]?.reason).toMatch(/departing from the recommendation/);
    expect(bare.open.map((m) => m.id)).toEqual(["q"]);
    expect(
      run([...q, choice("q", "b", "alice", "b is what the other component does")]).open,
    ).toEqual([]);
    // The recommendation itself needs none, nor does a message without one.
    expect(run([...q, choice("q", "a")]).open).toEqual([]);
    const plain = [...started(), question("q", work("e1"), { recommendation: undefined })];
    expect(run([...plain, choice("q", "b")]).open).toEqual([]);
    // A No-Go gives no reason by itself: it is followed up instead.
    const g = run([
      ...started(),
      gateMessage("g2", spec("e1", "s1"), "G2"),
      choice("g2", "reject"),
    ]);
    expect(g.rejected).toEqual([]);
  });

  it("the person's turn lists what is addressed to them, or to anyone, oldest first", () => {
    const d = run([
      question("q1", work("e1"), { addressee: "bob" }),
      question("q2", work("e1")),
      question("q3", work("e1"), { addressee: "alice" }),
    ]);
    expect(whoseTurn(d, undefined, "alice").persons.map((m) => m.id)).toEqual(["q2", "q3"]);
    expect(whoseTurn(d, undefined, "bob").persons.map((m) => m.id)).toEqual(["q1", "q2"]);
    expect(whoseTurn(d).persons).toHaveLength(3);
  });
});

describe("a No-Go with no reason", () => {
  const noGo = [
    ...started(),
    gateMessage("g2", spec("e1", "s1"), "G2"),
    choice("g2", "reject", "alice"),
  ];

  it("is the AI's to follow up: next is cupola-talk, until the follow-up is opened", () => {
    const d = run(noGo);
    expect(d.unexplained).toMatchObject([{ message: "g2", by: "alice" }]);
    expect(whoseTurn(d).next.kind === "ai" && (whoseTurn(d).next as { step: string }).step).toBe(
      "no-go-follow-up",
    );
    const asked = run([
      ...noGo,
      ev("message.opened", spec("e1", "s1"), {
        id: "n1",
        messageKind: "no-go-follow-up",
        text: "what was wrong?",
        blocking: true,
        addressee: "alice",
        options: LIGHT_PHASES.map((key) => ({ key })),
        follows: "g2",
      }),
    ]);
    expect(asked.unexplained).toEqual([]);
    expect(whoseTurn(asked).next.kind).toBe("person");
  });

  it("sends the spec back to the phase its author names, with their reason", () => {
    const events = [
      ...noGo,
      ev("message.opened", spec("e1", "s1"), {
        id: "n1",
        messageKind: "no-go-follow-up",
        text: "what was wrong?",
        blocking: true,
        addressee: "alice",
        options: LIGHT_PHASES.map((key) => ({ key })),
        follows: "g2",
      }),
      choice("n1", "note", "alice", "the note missed the empty list"),
    ];
    const d = run(events);
    expect(progress(events, d, { kind: "spec", work: "e1", spec: "s1" })).toEqual({
      index: 0,
      redoReason: "the note missed the empty list",
    });
  });
});

describe("a spec sent back by a rethink", () => {
  it("a redo leaves its open G2 moot", () => {
    const d = run([
      ...started(),
      gateMessage("g2", spec("e1", "s1"), "G2"),
      openChange("p2", spec("e1", "s1"), "G2"),
      ev("phase.finished", spec("e1", "s1"), {
        phase: "rethink",
        outcome: { kind: "redo", from: "note" },
      }),
    ]);
    expect(d.open).toEqual([]);
  });
});

describe("trust", () => {
  it("is everyone without configuration, the listed logins with it, the environment over both", () => {
    expect(trustFrom({})("anyone")).toBe(true);
    expect(trustFrom({}, ["Alice"])("alice")).toBe(true);
    expect(trustFrom({}, ["Alice"])("bob")).toBe(false);
    expect(trustFrom({ CUPOLA_TRUSTED: "bob" }, ["alice"])("bob")).toBe(true);
    expect(trustFrom({ CUPOLA_TRUSTED: "bob" }, ["alice"])("alice")).toBe(false);
  });
});

describe("trust from the configuration", () => {
  const config = {
    version: 1,
    language: "en",
    hub: "acme/acme",
    components: [{ name: "api", path: "api", role: "API" }],
    host: { kind: "github" },
    tracker: { kind: "github-issues" },
    engine: { kind: "cc-sdd" },
    review: { reviewer: "copilot" },
  };
  const project = (trust?: unknown) => {
    const root = mkdtempSync(join(tmpdir(), "cupola-trust-"));
    mkdirSync(join(root, ".cupola"));
    writeFileSync(
      join(root, ".cupola", "config.json"),
      JSON.stringify({ ...config, ...(trust ? { trust } : {}) }),
    );
    return root;
  };

  it("counts the logins the configuration lists, as the old method does", async () => {
    const trusted = await trustAt(project({ logins: ["Alice"] }), {});
    expect(trusted("alice")).toBe(true);
    expect(trusted("bob")).toBe(false);
  });

  it("counts everyone when it lists none or there is no configuration, and the environment overrides", async () => {
    expect((await trustAt(project(), {}))("bob")).toBe(true);
    expect((await trustAt(mkdtempSync(join(tmpdir(), "cupola-trust-")), {}))("bob")).toBe(true);
    const over = await trustAt(project({ logins: ["alice"] }), { CUPOLA_TRUSTED: "bob" });
    expect([over("alice"), over("bob")]).toEqual([false, true]);
  });
});
