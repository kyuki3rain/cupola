import { describe, expect, it } from "vitest";
import { isOwn, parseCommand, renderMessage } from "../../src/adapters/github-text.js";
import { derive } from "../../src/core/derive.js";
import type { Event } from "../../src/core/events.js";
import { attemptNote } from "../../src/core/gates.js";
import { sync } from "../../src/core/sync.js";
import {
  createEpic,
  ev,
  gateMessage,
  merged,
  openChange,
  person,
  question,
  spec,
  work,
} from "../core/builders.js";
import { rig } from "./rig.js";

const W = work("w");
/** A person's choice on a message about the work. */
const answer = (message: string, option: string, who: string, why?: string) =>
  ev("choice.made", W, { message, option, ...(why ? { why } : {}) }, person(who));
/** An epic at G1: its gate message and the change that answers it. */
const atG1 = (): Event[] => [
  createEpic("w"),
  gateMessage("g1", W, "G1"),
  openChange("c1", W, "G1"),
];

const derived = (r: ReturnType<typeof rig>, trusted: (p: string) => boolean = () => true) =>
  derive(r.log.all, { trusted });

const sayOnPr = (r: ReturnType<typeof rig>, author: string, body: string) =>
  r.forum.comment(1, author, body);

describe("the pull request of a change", () => {
  it("is opened when missing, made from the gate and the work, and ready while only its gate is open", async () => {
    const r = rig(atG1());
    const { warnings } = await sync(r.log, undefined, r.run);
    expect(warnings).toEqual([]);
    const pr = r.host.changes.get("#c1");
    expect(pr?.draft).toBe(false);
    expect(pr?.base).toBe("main");
    expect(pr?.title).toBe("G1 start: w");
    expect(pr?.body?.startsWith("**Merge this to start w.**")).toBe(true);
    expect(pr?.body).toContain("## How to answer");
    expect(pr?.body).toContain("/cupola reject <what to change>");
    // The mechanics come last, and the gate's name only in the footer.
    expect(pr?.body?.indexOf("gate G1")).toBeLessThan(pr?.body?.indexOf("## How to answer") ?? 0);
    expect(pr?.body?.indexOf("<details>")).toBeGreaterThan(
      pr?.body?.indexOf("## How to answer") ?? 0,
    );
  });

  it("is made new for a later gate on a branch whose earlier pull request was merged", async () => {
    const r = rig(atG1());
    // The G1 pull request of this branch was merged long ago; a gate that opens now is another change.
    r.host.changes.set("#c1", {
      number: 9,
      url: "https://example.test/pr/9",
      state: "merged",
      draft: false,
      base: "main",
      title: "",
      body: "",
    });
    const { warnings } = await sync(r.log, undefined, r.run);
    expect(warnings).toEqual([]);
    const pr = r.host.changes.get("#c1");
    expect(pr?.state).toBe("open");
    expect(pr?.number).not.toBe(9);
  });

  it("is a draft exactly while another blocking message is open, ready again once it is answered", async () => {
    const r = rig([...atG1(), question("q1", W)]);
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("#c1")?.draft).toBe(true);
    await r.log.append(answer("q1", "a", "alice"));
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("#c1")?.draft).toBe(false);
  });

  it("is not made a draft by a message that does not block", async () => {
    const r = rig([...atG1(), question("q1", W, { blocking: false })]);
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("#c1")?.draft).toBe(false);
  });

  it("is not made a draft by another spec's gate", async () => {
    const A = spec("w", "a");
    const B = spec("w", "b");
    const r = rig([
      createEpic("w"),
      gateMessage("ga", A, "G2"),
      openChange("ca", A, "G2"),
      gateMessage("gb", B, "G2"),
      openChange("cb", B, "G2"),
    ]);
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("#ca")?.draft).toBe(false);
    expect(r.host.changes.get("#cb")?.draft).toBe(false);
  });

  it("is not reopened when someone closed it", async () => {
    const r = rig(atG1());
    await sync(r.log, undefined, r.run);
    const pr = r.host.changes.get("#c1");
    if (pr) pr.state = "closed";
    r.forum.closers.set(1, "carol");
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.size).toBe(1);
    expect(pr?.state).toBe("closed");
  });
});

describe("presentations", () => {
  it("shows an open message as a comment with its options and how to answer", async () => {
    const r = rig([...atG1(), question("q1", W, { recommendation: "a" })]);
    await sync(r.log, undefined, r.run);
    const bodies = (r.forum.comments_.get(1) ?? []).map((c) => c.body);
    // The gate, the question, and the note that says why the pull request is a draft.
    expect(bodies).toHaveLength(3);
    const q = bodies.find((b) => b.includes("cupola:message q1")) ?? "";
    expect(q).toContain("which?");
    expect(q).toContain("- `a` ✅ recommended");
    expect(q).toContain("- `b`");
    expect(q).toContain("**To answer:** comment `/cupola <option>`");
    expect(q).toContain("Waiting for you: your answer");
    const g = bodies.find((b) => b.includes("cupola:message g1")) ?? "";
    expect(g).toContain(
      "Waiting for you: merge this pull request to start, or comment `/cupola reject <what to change>`.",
    );
    // The description carries the whole gate; the comment does not repeat it.
    expect(g).not.toContain("gate G1");
  });

  it("asks for a 👍 on `confirm` and a 👎 on `cancel`", () => {
    const text = renderMessage({
      id: "c1",
      seq: 0,
      about: W,
      messageKind: "confirmation",
      text: "hold?",
      blocking: true,
      options: [{ key: "confirm" }, { key: "cancel" }],
    });
    expect(text).toContain("`confirm` — react with 👍 to this comment");
    expect(text).toContain("`cancel` — react with 👎 to this comment");
  });

  it("changes nothing the second time (reconcile is idempotent)", async () => {
    const r = rig([...atG1(), question("q1", W)]);
    await sync(r.log, undefined, r.run);
    const before = JSON.stringify([...r.host.changes], null, 0);
    const writes = r.forum.writes.length;
    const comments = JSON.stringify([...r.forum.comments_]);
    await sync(r.log, undefined, r.run);
    expect(JSON.stringify([...r.host.changes])).toBe(before);
    expect(r.forum.writes).toHaveLength(writes);
    expect(JSON.stringify([...r.forum.comments_])).toBe(comments);
  });

  it("says a message is closed, and what answered it, once it is not open", async () => {
    const r = rig([...atG1(), question("q1", W)]);
    await sync(r.log, undefined, r.run);
    await r.log.append(answer("q1", "b", "alice", "because"));
    await sync(r.log, undefined, r.run);
    const q = (r.forum.comments_.get(1) ?? []).find((c) => c.body.includes("cupola:message q1"));
    expect(q?.body).toContain("**Resolved.** Answered `b` by @alice");
    expect(q?.body).toContain("> which?");
    const writes = r.forum.writes.length;
    await sync(r.log, undefined, r.run);
    expect(r.forum.writes).toHaveLength(writes);
  });

  it("shows a message of a spec on the spec's change", async () => {
    const A = spec("w", "a");
    const B = spec("w", "b");
    const r = rig([
      createEpic("w"),
      openChange("ca", A, "G2"),
      openChange("cb", B, "G2"),
      question("qb", B, { blocking: false }),
    ]);
    await sync(r.log, undefined, r.run);
    // #ca is PR 1, #cb is PR 2
    expect((r.forum.comments_.get(1) ?? []).some((c) => c.body.includes("message qb"))).toBe(false);
    expect((r.forum.comments_.get(2) ?? []).some((c) => c.body.includes("message qb"))).toBe(true);
  });
});

describe("what people say on the host", () => {
  it("a 👍 on a confirmation is the choice `confirm`, once, however often it is read", async () => {
    const r = rig([
      createEpic("w"),
      ev("words.received", W, { id: "w1", text: "wait" }, person("alice")),
      ev("words.interpreted", W, { words: "w1", reading: { kind: "hold" } }),
      ev("message.opened", W, {
        id: "c1",
        messageKind: "confirmation",
        text: "hold?",
        blocking: true,
        options: [{ key: "confirm" }, { key: "cancel" }],
        proposal: { kind: "hold" },
      }),
      gateMessage("g1", W, "G1"),
      openChange("ch", W, "G1"),
    ]);
    await sync(r.log, undefined, r.run);
    const comment = (r.forum.comments_.get(1) ?? []).find((c) => c.body.includes("message c1"));
    expect(comment).toBeDefined();
    r.forum.react(comment?.id ?? "", "alice", "+1");
    // The reaction of someone else, and an emoji that means nothing here.
    r.forum.react(comment?.id ?? "", "bob", "heart");
    await sync(r.log, undefined, r.run);
    await sync(r.log, undefined, r.run);
    const choices = r.log.all.filter((e) => e.kind === "choice.made");
    expect(choices).toHaveLength(1);
    expect(choices[0]).toMatchObject({
      message: "c1",
      option: "confirm",
      by: { kind: "person", id: "alice" },
      via: { kind: "adapter", adapter: "github" },
    });
    expect(derived(r).works.w?.state).toBe("held");
  });

  it("a 👍 by someone who is not trusted counts for nothing", async () => {
    const r = rig(
      [
        createEpic("w"),
        ev("message.opened", W, {
          id: "c1",
          messageKind: "question",
          text: "ok?",
          blocking: true,
          options: [{ key: "confirm" }, { key: "cancel" }],
        }),
        gateMessage("g1", W, "G1"),
        openChange("ch", W, "G1"),
      ],
      (p) => p === "alice",
    );
    await sync(r.log, undefined, r.run);
    const id = (r.forum.comments_.get(1) ?? []).find((c) => c.body.includes("message c1"))?.id;
    r.forum.react(id ?? "", "mallory", "+1");
    await sync(r.log, undefined, r.run);
    expect(r.log.all.some((e) => e.kind === "choice.made")).toBe(false);
    expect(derived(r, (p) => p === "alice").open.map((m) => m.id)).toContain("c1");
  });

  it("a `/cupola <option>` comment is that choice, with its reason", async () => {
    const r = rig([...atG1(), question("q1", W, { recommendation: "a" })]);
    await sync(r.log, undefined, r.run);
    sayOnPr(r, "alice", "/cupola b the second one is simpler");
    await sync(r.log, undefined, r.run);
    const c = r.log.all.find((e) => e.kind === "choice.made");
    expect(c).toMatchObject({ message: "q1", option: "b", why: "the second one is simpler" });
    expect(r.log.all.some((e) => e.kind === "words.received")).toBe(false);
  });

  it("a command that cannot count is kept as words (a departure from the recommendation needs a reason)", async () => {
    const r = rig([...atG1(), question("q1", W, { recommendation: "a" })]);
    await sync(r.log, undefined, r.run);
    sayOnPr(r, "alice", "/cupola b");
    await sync(r.log, undefined, r.run);
    expect(r.log.all.some((e) => e.kind === "choice.made")).toBe(false);
    const words = r.log.all.find((e) => e.kind === "words.received");
    expect(words).toMatchObject({ text: "/cupola b", by: { kind: "person", id: "alice" } });
    expect(derived(r).open.map((m) => m.id)).toContain("q1");
  });

  it("a No-Go on a gate is a command too, and a message id picks between messages", async () => {
    const r = rig([...atG1(), question("q1", W, { recommendation: "a" })]);
    await sync(r.log, undefined, r.run);
    sayOnPr(r, "alice", "/cupola g1 reject the header is missing");
    await sync(r.log, undefined, r.run);
    expect(r.log.all.find((e) => e.kind === "choice.made")).toMatchObject({
      message: "g1",
      option: "reject",
      why: "the header is missing",
    });
  });

  it("any other comment is words about the work or spec of the change, with its author", async () => {
    const A = spec("w", "a");
    const r = rig([createEpic("w"), gateMessage("ga", A, "G2"), openChange("ca", A, "G2")]);
    await sync(r.log, undefined, r.run);
    sayOnPr(r, "alice", "please also cover the empty list");
    await sync(r.log, undefined, r.run);
    const words = r.log.all.filter((e) => e.kind === "words.received");
    expect(words).toHaveLength(1);
    expect(words[0]).toMatchObject({
      about: A,
      by: { kind: "person", id: "alice" },
      text: "please also cover the empty list",
      via: { kind: "adapter", adapter: "github", hostId: "r#1/comment/102" },
    });
  });

  it("is recorded once across syncs, by host ID, and never from Cupola's own comments or bots", async () => {
    const r = rig([...atG1(), question("q1", W, { blocking: false })]);
    await sync(r.log, undefined, r.run);
    sayOnPr(r, "alice", "looks fine");
    r.forum.comment(1, "ci-bot", "coverage 90%", true);
    await sync(r.log, undefined, r.run);
    await sync(r.log, undefined, r.run);
    const words = r.log.all.filter((e) => e.kind === "words.received");
    expect(words.map((w) => (w.kind === "words.received" ? w.text : ""))).toEqual(["looks fine"]);
    expect((r.forum.comments_.get(1) ?? []).filter((c) => isOwn(c.body))).toHaveLength(2);
  });

  it("records the words of someone who is not trusted, to be ignored by the derivation", async () => {
    const r = rig(atG1(), (p) => p === "alice");
    await sync(r.log, undefined, r.run);
    sayOnPr(r, "mallory", "do something else");
    await sync(r.log, undefined, r.run);
    expect(r.log.all.filter((e) => e.kind === "words.received")).toHaveLength(1);
    expect(derived(r, (p) => p === "alice").uninterpreted).toHaveLength(0);
  });
});

describe("a pull request closed without a merge", () => {
  it("is a closed change, by the person who closed it: the work is held by them", async () => {
    const r = rig(atG1());
    await sync(r.log, undefined, r.run);
    const pr = r.host.changes.get("#c1");
    if (pr) pr.state = "closed";
    r.forum.closers.set(1, "carol");
    await sync(r.log, undefined, r.run);
    await sync(r.log, undefined, r.run);
    const closed = r.log.all.filter((e) => e.kind === "change.closed");
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ change: "c1", by: { kind: "person", id: "carol" } });
    expect(derived(r).works.w).toMatchObject({ state: "held", heldBy: "carol" });
  });

  it("is left to git when it was merged, and when the host does not say who closed it", async () => {
    const r = rig(atG1());
    await sync(r.log, undefined, r.run);
    const pr = r.host.changes.get("#c1");
    if (pr) pr.state = "merged";
    await sync(r.log, undefined, r.run);
    if (pr) pr.state = "closed";
    await sync(r.log, undefined, r.run);
    expect(r.log.all.some((e) => e.kind === "change.closed")).toBe(false);
  });
});

describe("when the host fails", () => {
  it("costs a warning, and the sync still gives what git has", async () => {
    const r = rig([...atG1(), question("q1", W)]);
    await sync(r.log, undefined, r.run);
    r.forum.failing = true;
    const synced = await sync(r.log, undefined, r.run);
    expect(synced.warnings.length).toBeGreaterThan(0);
    expect(synced.warnings.join("\n")).toContain("github:");
    expect(synced.warnings.join("\n")).toContain("rate limit");
    expect(synced.events).toHaveLength(r.log.all.length);
  });

  it("is not tried at all without adapters", async () => {
    const r = rig(atG1());
    const synced = await sync(r.log, undefined, { ...r.run, adapters: [] });
    expect(synced.warnings).toEqual([]);
    expect(r.host.changes.size).toBe(0);
  });

  it("is a warning when an adapter throws outright", async () => {
    const r = rig(atG1());
    const broken = {
      name: "broken",
      declares: () => ({ choices: false, closes: false }),
      ingest: async () => {
        throw new Error("unreachable");
      },
      reconcile: async () => {
        throw new Error("unreachable");
      },
    };
    const synced = await sync(r.log, undefined, { ...r.run, adapters: [broken, r.adapter] });
    expect(synced.warnings).toEqual(["broken: unreachable", "broken: unreachable"]);
    // The other adapter still ran.
    expect(r.host.changes.size).toBe(1);
  });
});

describe("a gate that opens again", () => {
  const A = spec("w", "a");
  const gate2 = (id: string, text: string) =>
    ev("message.opened", A, {
      id,
      messageKind: "gate",
      text,
      blocking: true,
      options: [{ key: "reject" }],
      gate: "G2",
    });
  const round1 = (why?: string): Event[] => [
    createEpic("w"),
    gate2("gate-w-a-g2-1", "G2: accept a"),
    openChange("c1", A, "G2"),
    ev(
      "choice.made",
      A,
      { message: "gate-w-a-g2-1", option: "reject", ...(why ? { why } : {}) },
      person("alice"),
    ),
    ev("change.closed", A, { change: "c1" }),
  ];

  it("says in core text which attempt it is and what the last was refused for", () => {
    const d = derive(round1("the list is not sorted"), { trusted: () => true });
    expect(attemptNote(d, A, "G2", 1)).toBe("");
    expect(attemptNote(d, A, "G2", 2)).toBe(
      ' (the second attempt; the last was refused: "the list is not sorted")',
    );
    expect(attemptNote(d, A, "G2", 3)).toContain("third attempt");
  });

  it("reads the reason from the follow-up when the No-Go gave none", () => {
    const events = [
      ...round1(),
      ev("message.opened", A, {
        id: "f1",
        messageKind: "no-go-follow-up",
        text: "what?",
        blocking: true,
        options: [{ key: "build" }],
        follows: "gate-w-a-g2-1",
      }),
      ev(
        "choice.made",
        A,
        { message: "f1", option: "build", why: "tests are missing" },
        person("alice"),
      ),
    ];
    const d = derive(events, { trusted: () => true });
    expect(attemptNote(d, A, "G2", 2)).toContain('"tests are missing"');
    expect(attemptNote(derive(round1(), { trusted: () => true }), A, "G2", 2)).toBe(
      " (the second attempt; the last was refused)",
    );
  });

  it("is told in the title and the description of the new change, and not on the first", async () => {
    const before = derive(round1("the list is not sorted"), { trusted: () => true });
    const r = rig([
      ...round1("the list is not sorted"),
      gate2("gate-w-a-g2-2", `G2: accept a${attemptNote(before, A, "G2", 2)}.`),
      openChange("c2", A, "G2"),
    ]);
    await sync(r.log, undefined, r.run);
    const pr = r.host.changes.get("#c2");
    expect(pr?.title).toBe("G2 acceptance: w/a (second attempt)");
    expect(pr?.body).toContain("the second attempt; the last was refused");
    expect(pr?.body).toContain("the list is not sorted");
    const first = rig([
      createEpic("w"),
      gate2("gate-w-a-g2-1", "G2: accept a"),
      openChange("c1", A, "G2"),
    ]);
    await sync(first.log, undefined, first.run);
    expect(first.host.changes.get("#c1")?.title).toBe("G2 acceptance: w/a");
  });
});

describe("what the pull request says", () => {
  it("calls itself a draft only when it is one", async () => {
    const ready = rig(atG1());
    await sync(ready.log, undefined, ready.run);
    expect(ready.host.changes.get("#c1")?.body).not.toContain("draft");
    const draft = rig([...atG1(), question("q1", W)]);
    await sync(draft.log, undefined, draft.run);
    expect(draft.host.changes.get("#c1")?.body).toContain("It is a draft because");
  });

  it("puts its markers at the end of every comment, open or closed, and still finds them", async () => {
    const r = rig([...atG1(), question("q1", W)]);
    await sync(r.log, undefined, r.run);
    const q = (r.forum.comments_.get(1) ?? []).find((c) => c.body.includes("message q1"));
    expect(q?.body.startsWith("**Cupola (the AI) says:**")).toBe(true);
    expect(q?.body).toContain("**Question**");
    expect(q?.body.trimEnd().endsWith("<!-- cupola:message q1 -->")).toBe(true);
    await r.log.append(answer("q1", "b", "alice", "because"));
    await sync(r.log, undefined, r.run);
    const closed = (r.forum.comments_.get(1) ?? []).find((c) => c.body.includes("message q1"));
    expect(closed?.body).toContain("**Resolved.**");
    expect(closed?.body.trimEnd().endsWith("<!-- cupola:closed -->")).toBe(true);
    const writes = r.forum.writes.length;
    await sync(r.log, undefined, r.run);
    expect(r.forum.writes).toHaveLength(writes);
  });
});

describe("a release", () => {
  const A = spec("w", "a");
  const op = (from: string) =>
    ev("work.created", work("op1"), {
      work: "op1",
      workKind: "operation",
      component: "api",
      from,
      cases: [],
      runbook: "rb",
      params: {},
    });
  // One spec: its G2 is the release.
  const released = (): Event[] => [
    createEpic("w"),
    gateMessage("g1", W, "G1"),
    openChange("c1", W, "G1"),
    merged("c1", W),
    gateMessage("g2a", A, "G2"),
    openChange("ca", A, "G2"),
    merged("ca", A),
  ];
  /** The pull request of the merged change exists on the host already (it was merged there). */
  const merge = (r: ReturnType<typeof rig>) =>
    r.host.openChange({ branch: "#ca", base: "main", title: "", body: "", draft: false });
  const notes = (r: ReturnType<typeof rig>) =>
    (r.forum.comments_.get(1) ?? []).filter((c) => c.body.includes("cupola:released"));

  it("is said once on the merged change of the last gate, with the operations created for it", async () => {
    const r = rig([...released(), op("the release of epic w (spec a)")]);
    await merge(r);
    await sync(r.log, undefined, r.run);
    expect(notes(r)).toHaveLength(1);
    expect(notes(r)[0]?.body).toContain("Epic `w` is released");
    expect(notes(r)[0]?.body).toContain("`op1`");
    expect(notes(r)[0]?.body.trimEnd().endsWith("<!-- cupola:released w -->")).toBe(true);
    const writes = r.forum.writes.length;
    await sync(r.log, undefined, r.run);
    expect(r.forum.writes).toHaveLength(writes);
  });

  it("says none are ready when there are none, and leaves another epic's operations out", async () => {
    const r = rig([...released(), op("the release of epic other (spec a)")]);
    await merge(r);
    await sync(r.log, undefined, r.run);
    expect(notes(r)[0]?.body).toContain("No further steps.");
    expect(notes(r)[0]?.body).not.toContain("op1");
  });

  it("is not said before the last gate: not on a spec's G2 of an epic with more specs", async () => {
    const B = spec("w", "b");
    const r = rig([
      createEpic("w"),
      gateMessage("g2a", A, "G2"),
      openChange("ca", A, "G2"),
      merged("ca", A),
      gateMessage("g2b", B, "G2"),
      openChange("cb", B, "G2"),
    ]);
    await merge(r);
    await sync(r.log, undefined, r.run);
    expect(notes(r)).toHaveLength(0);
  });
});

describe("what the adapter declares and reads", () => {
  it("can capture choices and closed changes", () => {
    expect(rig([]).adapter.declares()).toEqual({ choices: true, closes: true });
  });

  it("reads a command with or without a message and reason", () => {
    expect(parseCommand("/cupola stop no longer needed")).toEqual({
      head: ["stop", "no"],
      rest: "longer needed",
    });
    expect(parseCommand("/cupola reject")).toEqual({ head: ["reject"], rest: "" });
    expect(parseCommand("  /cupola g1 reject a\nb")).toEqual({
      head: ["g1", "reject"],
      rest: "a\nb",
    });
    expect(parseCommand("hello /cupola x")).toBeUndefined();
  });
});
