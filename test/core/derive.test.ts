import { describe, expect, it } from "vitest";
import { derive, whoseTurn } from "../../src/core/derive.js";
import type { Event } from "../../src/core/events.js";
import {
  caseOf,
  choice,
  createEpic,
  ev,
  gateMessage,
  hold,
  merged,
  openChange,
  person,
  project,
  question,
  spec,
  work,
} from "./builders.js";

const all = { trusted: () => true };
const run = (events: Event[], specs?: Record<string, string[]>) =>
  derive(events, { trusted: () => true, ...(specs ? { specs: (w: string) => specs[w] } : {}) });

/** An epic that has passed G1. */
const started = (): Event[] => [
  createEpic("e1"),
  gateMessage("g1", work("e1"), "G1"),
  openChange("p1", work("e1"), "G1"),
  merged("p1", work("e1")),
];

const catalog = () =>
  ev("work.created", work("k1"), {
    work: "k1",
    workKind: "catalog",
    component: "api",
    from: "t",
    cases: [],
  });
const operation = () =>
  ev("work.created", work("o1"), {
    work: "o1",
    workKind: "operation",
    component: "api",
    from: "e1",
    cases: [],
    runbook: "rb",
  });

describe("states of a work", () => {
  it("an epic is before G1 until the merge of its G1 change", () => {
    const events = [
      createEpic("e1"),
      gateMessage("g1", work("e1"), "G1"),
      openChange("p1", work("e1"), "G1"),
    ];
    expect(run(events).works.e1?.state).toBe("before-g1");
    expect(run([...events, merged("p1", work("e1"))]).works.e1?.state).toBe("running");
  });

  it("the merge closes the gate's message, and nothing else accepts a gate", () => {
    const events = [
      createEpic("e1"),
      gateMessage("g1", work("e1"), "G1"),
      openChange("p1", work("e1"), "G1"),
    ];
    expect(run(events).open.map((m) => m.id)).toEqual(["g1"]);
    expect(run([...events, merged("p1", work("e1"))]).open).toEqual([]);
    // A remark that sounds like approval is not a merge.
    const talk = [
      ...events,
      ev("words.received", work("e1"), { id: "w", text: "LGTM, go ahead" }, person("alice")),
    ];
    expect(run(talk).works.e1?.state).toBe("before-g1");
  });

  it("a gate that needs several merges is accepted only when all are merged", () => {
    const events = [
      createEpic("e1"),
      openChange("p1", work("e1"), "G1"),
      openChange("p2", work("e1"), "G1"),
      merged("p1", work("e1")),
    ];
    expect(run(events).works.e1?.state).toBe("before-g1");
    expect(run([...events, merged("p2", work("e1"))]).works.e1?.state).toBe("running");
  });

  it("a change closed unmerged accepts nothing", () => {
    const events = [
      createEpic("e1"),
      openChange("p1", work("e1"), "G1"),
      ev("change.closed", work("e1"), { change: "p1" }),
    ];
    expect(run(events).works.e1?.state).toBe("before-g1");
  });

  it("an epic with one spec is done when that spec's gate change is merged", () => {
    const events = [
      ...started(),
      openChange("p2", spec("e1", "s1"), "G2"),
      merged("p2", spec("e1", "s1")),
    ];
    const d = run(events, { e1: ["s1"] });
    expect(d.works.e1?.state).toBe("done");
    expect(d.works.e1?.specs.s1?.state).toBe("done");
  });

  it("an epic with two specs is done only after G3's merge", () => {
    const events = [
      ...started(),
      openChange("p2", spec("e1", "s1"), "G2"),
      merged("p2", spec("e1", "s1")),
      openChange("p3", spec("e1", "s2"), "G2"),
      merged("p3", spec("e1", "s2")),
    ];
    const specs = { e1: ["s1", "s2"] };
    const d = run(events, specs);
    expect(d.works.e1?.state).toBe("running");
    expect(d.works.e1?.specs.s1?.state).toBe("done");
    const release = [...events, openChange("p4", work("e1"), "G3"), merged("p4", work("e1"))];
    expect(run(release, specs).works.e1?.state).toBe("done");
  });

  it("without a spec list, the specs seen in the log are the epic's", () => {
    const events = [
      ...started(),
      openChange("p2", spec("e1", "s1"), "G2"),
      merged("p2", spec("e1", "s1")),
    ];
    expect(run(events).works.e1?.state).toBe("done");
  });

  it("an unfinished spec follows its epic's state", () => {
    const d = run(
      [...started(), ev("phase.started", spec("e1", "s1"), { phase: "design", session: "s" })],
      { e1: ["s1", "s2"] },
    );
    expect(d.works.e1?.specs.s1?.state).toBe("running");
    expect(d.works.e1?.specs.s2?.state).toBe("running");
    expect(d.running["spec:e1/s1"]?.phase).toBe("design");
  });

  it("a catalog starts running and is done at its G2's merge", () => {
    expect(run([catalog()]).works.k1?.state).toBe("running");
    const events = [catalog(), openChange("p1", work("k1"), "G2"), merged("p1", work("k1"))];
    expect(run(events).works.k1?.state).toBe("done");
  });

  it("an operation starts running and is done when its last step is recorded", () => {
    const step = (n: string, extra = {}) =>
      ev("step.recorded", work("o1"), { step: n, result: "ok", ...extra });
    expect(run([operation(), step("1")]).works.o1?.state).toBe("running");
    expect(run([operation(), step("1"), step("2", { last: true })]).works.o1?.state).toBe("done");
    expect(run([operation(), step("1", { last: true, result: "failed" })]).works.o1?.state).toBe(
      "running",
    );
  });

  it("a phase finishing, a redo, or a block moves nothing", () => {
    const d = run([
      ...started(),
      ev("phase.started", spec("e1", "s1"), { phase: "build", session: "s" }),
      ev("phase.finished", spec("e1", "s1"), { phase: "build", outcome: { kind: "blocked" } }),
      ev("phase.finished", spec("e1", "s1"), {
        phase: "review",
        outcome: { kind: "redo", from: "build" },
      }),
    ]);
    expect(d.works.e1?.state).toBe("running");
    expect(d.running).toEqual({});
  });

  it("a redone spec runs again until its new change is merged", () => {
    const base = [
      ...started(),
      openChange("p2", spec("e1", "s1"), "G2"),
      merged("p2", spec("e1", "s1")),
    ];
    const specs = { e1: ["s1", "s2"] };
    expect(run(base, specs).works.e1?.specs.s1?.state).toBe("done");
    const redo = [...base, openChange("p5", spec("e1", "s1"), "G2")];
    expect(run(redo, specs).works.e1?.specs.s1?.state).toBe("running");
    const again = [...redo, merged("p5", spec("e1", "s1"))];
    expect(run(again, specs).works.e1?.specs.s1?.state).toBe("done");
  });
});

describe("hold", () => {
  it("is recorded only when confirmed", () => {
    const [words, read, confirm] = hold("e1");
    if (!words || !read || !confirm) throw new Error("fixture");
    const open = run([...started(), words, read, confirm]);
    expect(open.works.e1?.state).toBe("running");
    expect(open.open.map((m) => m.id)).toEqual(["c1"]);
    const cancelled = run([...started(), words, read, confirm, choice("c1", "cancel")]);
    expect(cancelled.works.e1?.state).toBe("running");
    expect(cancelled.open).toEqual([]);
  });

  it("holds on confirmation, and the hold question asks the person who held", () => {
    const d = run([...started(), ...hold("e1")]);
    expect(d.works.e1?.state).toBe("held");
    expect(d.open.map((m) => [m.id, m.addressee])).toEqual([["h1", "alice"]]);
  });

  it("go on resumes where it was held; a hold before G1 goes back to before G1", () => {
    const resumed = run([...started(), ...hold("e1"), choice("h1", "go-on")]);
    expect(resumed.works.e1?.state).toBe("running");
    const draft = run([createEpic("e1"), ...hold("e1"), choice("h1", "go-on")]);
    expect(draft.works.e1?.state).toBe("before-g1");
  });

  it("rethink sends an epic back through G1", () => {
    const events = [...started(), ...hold("e1"), choice("h1", "rethink")];
    expect(run(events).works.e1?.state).toBe("before-g1");
    const again = [...events, openChange("p9", work("e1"), "G1"), merged("p9", work("e1"))];
    expect(run(again).works.e1?.state).toBe("running");
  });

  it("stop takes a reason, and ends the work with its messages", () => {
    const noReason = run([...started(), ...hold("e1"), choice("h1", "stop")]);
    expect(noReason.works.e1?.state).toBe("held");
    expect(noReason.rejected.map((r) => r.reason)).toEqual(["stopping takes a reason"]);
    const stopped = run([
      ...started(),
      ...hold("e1"),
      question("q", work("e1")),
      choice("h1", "stop", "alice", "not wanted"),
    ]);
    expect(stopped.works.e1?.state).toBe("stopped");
    expect(stopped.works.e1?.stopReason).toBe("not wanted");
    expect(stopped.open).toEqual([]);
  });

  it("only an epic can be rethought", () => {
    const d = run([catalog(), ...hold("k1"), choice("h1", "rethink")]);
    expect(d.works.k1?.state).toBe("held");
    expect(d.rejected).toHaveLength(1);
  });

  it("a stopped work cannot be held again", () => {
    const d = run([
      ...started(),
      ...hold("e1"),
      choice("h1", "stop", "alice", "r"),
      ...hold("e1", "alice", "2"),
    ]);
    expect(d.works.e1?.state).toBe("stopped");
    expect(d.rejected.at(-1)?.reason).toBe("the work cannot be held now");
  });

  it("a merge while held still counts: G1 merged during a hold leaves it running afterwards", () => {
    const events = [
      createEpic("e1"),
      openChange("p1", work("e1"), "G1"),
      ...hold("e1"),
      merged("p1", work("e1")),
      choice("h1", "go-on"),
    ];
    expect(run(events).works.e1?.state).toBe("running");
  });
});

describe("choices", () => {
  const open = [question("q", project, { addressee: "bob" })];

  it("answers an open message with one of its options", () => {
    const d = run([...open, choice("q", "b", "bob", "bob prefers b")]);
    expect(d.open).toEqual([]);
    expect(d.closedMessages).toEqual(["q"]);
    expect(d.rejected).toEqual([]);
  });

  it("is checked: the message open, the key an option, the author a trusted person", () => {
    expect(run([choice("nope", "a")]).rejected[0]?.reason).toMatch(/no such message/);
    expect(run([...open, choice("q", "z")]).rejected[0]?.reason).toMatch(/not one of its options/);
    const untrusted = derive([...open, choice("q", "a", "mallory")], {
      trusted: (p) => p !== "mallory",
    });
    expect(untrusted.rejected[0]?.reason).toMatch(/not trusted/);
    expect(untrusted.open).toHaveLength(1);
    const byAi = ev("choice.made", project, { message: "q", option: "a" });
    expect(run([...open, byAi]).rejected[0]?.reason).toMatch(/only a person/);
    const twice = run([...open, choice("q", "a", "bob"), choice("q", "b", "bob")]);
    expect(twice.rejected[0]?.reason).toMatch(/no longer open/);
  });

  it("applies trust at derivation: the same log under other settings gives other answers", () => {
    const events = [...open, choice("q", "a", "mallory")];
    expect(derive(events, all).open).toEqual([]);
    expect(derive(events, { trusted: () => false }).open).toHaveLength(1);
  });

  it("a confirmed answer is the confirming person's choice on the message it proposes", () => {
    const events = [
      question("q", work("e1")),
      ev("message.opened", work("e1"), {
        id: "c",
        messageKind: "confirmation",
        text: "recorded as b?",
        blocking: true,
        options: [{ key: "confirm" }, { key: "cancel" }],
        proposal: { kind: "answer", message: "q", option: "b", why: "the person prefers b" },
      }),
    ];
    expect(run(events).open.map((m) => m.id)).toEqual(["q", "c"]);
    const done = run([...events, choice("c", "confirm")]);
    expect(done.open).toEqual([]);
    expect(done.closedMessages.sort()).toEqual(["c", "q"]);
    // Cancelling answers nothing.
    expect(run([...events, choice("c", "cancel")]).open.map((m) => m.id)).toEqual(["q"]);
  });

  it("a confirmed answer that is no longer valid is not recorded", () => {
    const events = [
      question("q", project),
      choice("q", "a"),
      ev("message.opened", project, {
        id: "c",
        messageKind: "confirmation",
        text: "?",
        blocking: true,
        options: [{ key: "confirm" }],
        proposal: { kind: "answer", message: "q", option: "b" },
      }),
      choice("c", "confirm"),
    ];
    expect(run(events).rejected).toHaveLength(1);
  });

  it("No-Go answers a gate without moving the work", () => {
    const d = run([
      ...started(),
      gateMessage("g2", spec("e1", "s1"), "G2"),
      choice("g2", "reject", "alice", "wrong"),
    ]);
    expect(d.open).toEqual([]);
    expect(d.works.e1?.state).toBe("running");
  });
});

describe("whose turn", () => {
  it("is the AI's when nothing blocking is open", () => {
    const d = run([...started(), question("q", work("e1"), { blocking: false })]);
    const t = whoseTurn(d);
    expect(t.ai).toBe(true);
    expect(t.persons).toEqual([]);
    expect(t.nonBlocking.map((m) => m.id)).toEqual(["q"]);
    expect(t.next).toEqual({ kind: "ai", step: "run" });
  });

  it("is a person's for each open blocking message; the oldest is the next", () => {
    const d = run([
      question("q1", work("e1"), { addressee: "bob" }),
      question("q2", work("e1")),
      question("q3", project, { blocking: false }),
    ]);
    const t = whoseTurn(d);
    expect(t.persons.map((m) => m.id)).toEqual(["q1", "q2"]);
    expect(t.ai).toBe(false);
    expect(t.next.kind === "person" && t.next.message.id).toBe("q1");
  });

  it("names a blocking message that is not a gate before an older gate", () => {
    const d = run([
      ...started(),
      gateMessage("g2", spec("e1", "s1"), "G2"),
      question("c", work("e1")),
    ]);
    const t = whoseTurn(d);
    expect(t.persons.map((m) => m.id)).toEqual(["g2", "c"]);
    expect(t.next.kind === "person" && t.next.message.id).toBe("c");
    // With nothing else blocking, the gate is next.
    const only = whoseTurn(run([...started(), gateMessage("g2", spec("e1", "s1"), "G2")]));
    expect(only.next.kind === "person" && only.next.message.id).toBe("g2");
  });

  it("is also the AI's while someone's words wait to be read, and then cupola-talk is next", () => {
    const heard = ev(
      "words.received",
      work("e1"),
      { id: "w", text: "what about X?" },
      person("alice"),
    );
    const t = whoseTurn(run([question("q1", work("e1")), heard]));
    expect(t.ai).toBe(true);
    expect(t.persons).toHaveLength(1);
    expect(t.next.kind === "ai" && t.next.step).toBe("talk");
    const read = ev("words.interpreted", work("e1"), { words: "w", reading: { kind: "reply" } });
    expect(whoseTurn(run([question("q1", work("e1")), heard, read])).ai).toBe(false);
  });

  it("does not count the words of someone not trusted", () => {
    const heard = ev("words.received", project, { id: "w", text: "hi" }, person("mallory"));
    const d = derive([heard], { trusted: () => false });
    expect(d.uninterpreted).toEqual([]);
    expect(whoseTurn(d).next).toEqual({ kind: "none" });
  });

  it("is scoped: a work's turn includes its specs, not other works'", () => {
    const d = run([
      createEpic("e1"),
      createEpic("e2"),
      question("a", spec("e1", "s1")),
      question("b", work("e2")),
    ]);
    expect(whoseTurn(d, work("e1")).persons.map((m) => m.id)).toEqual(["a"]);
    expect(whoseTurn(d, work("e2")).persons.map((m) => m.id)).toEqual(["b"]);
    expect(whoseTurn(d, project).persons).toEqual([]);
    expect(whoseTurn(d, project).ai).toBe(true);
  });

  it("asks the AI to open the hold question when a work is held without one", () => {
    const d = run([...started(), ...hold("e1").slice(0, 4)]);
    expect(d.works.e1?.state).toBe("held");
    expect(whoseTurn(d).next).toEqual({
      kind: "ai",
      step: "hold-question",
      work: "e1",
      heldBy: "alice",
    });
  });

  it("has nothing for the AI to do when every work is done", () => {
    const last = ev("step.recorded", work("o1"), { step: "1", result: "ok", last: true });
    expect(whoseTurn(run([operation(), last])).next).toEqual({ kind: "none" });
  });
});

describe("exclusive use", () => {
  const request = (id: string, resource: string, who: string) =>
    ev("lock.requested", project, { id, resource }, person(who));
  const release = (id: string, who: string, reason?: string) =>
    ev("lock.released", project, { request: id, ...(reason ? { reason } : {}) }, person(who));

  it("is held by the earliest unreleased request, in log order", () => {
    const d = run([
      request("r1", "e2e", "a"),
      request("r2", "e2e", "b"),
      request("r3", "other", "c"),
    ]);
    expect(d.locks.e2e?.holder.id).toBe("r1");
    expect(d.locks.e2e?.waiting.map((r) => r.id)).toEqual(["r2"]);
    expect(d.locks.other?.holder.id).toBe("r3");
  });

  it("passes to the next waiter on release, and a release twice changes nothing", () => {
    const d = run([
      request("r1", "e2e", "a"),
      request("r2", "e2e", "b"),
      release("r1", "a"),
      release("r1", "a"),
    ]);
    expect(d.locks.e2e?.holder.id).toBe("r2");
    expect(d.locks.e2e?.waiting).toEqual([]);
    expect(run([request("r1", "e2e", "a"), release("r1", "a")]).locks).toEqual({});
  });

  it("a person can release someone else's request, or withdraw a waiter's, with a reason", () => {
    const d = run([
      request("r1", "e2e", "a"),
      request("r2", "e2e", "b"),
      request("r3", "e2e", "c"),
      release("r2", "admin", "session gone"),
      release("r1", "admin", "session gone"),
    ]);
    expect(d.locks.e2e?.holder.id).toBe("r3");
    expect(d.requests.r1?.released?.reason).toBe("session gone");
  });

  it("taking over is a release followed by a request", () => {
    const d = run([
      request("r1", "e2e", "a"),
      request("r2", "e2e", "b"),
      release("r1", "admin", "takeover"),
      request("r3", "e2e", "admin"),
    ]);
    expect(d.locks.e2e?.holder.id).toBe("r2");
    expect(d.locks.e2e?.waiting.map((r) => r.id)).toEqual(["r3"]);
  });

  it("does not count a release of a request that never was", () => {
    expect(run([release("x", "a")]).rejected).toHaveLength(1);
  });
});

describe("cases", () => {
  const opened = ev("case.opened", caseOf("c1"), {
    tracker: { adapter: "files", ref: "c1" },
    from: "a person",
  });

  it("opens, links to works, and is resolved by a judgement", () => {
    const d = run([
      opened,
      ev("work.created", work("e1"), {
        work: "e1",
        workKind: "epic",
        component: "a",
        from: "c1",
        cases: ["c1"],
      }),
      ev("case.linked", caseOf("c1"), { work: "e2" }),
      ev("case.unlinked", caseOf("c1"), { work: "e2" }),
    ]);
    expect(d.cases.c1?.works).toEqual(["e1"]);
    expect(d.cases.c1?.state).toBe("open");
    const resolved = run([
      opened,
      question("q", caseOf("c1")),
      ev("case.resolved", caseOf("c1"), { outcome: "met", reason: "seen" }, person("alice")),
    ]);
    expect(resolved.cases.c1).toMatchObject({ state: "resolved", outcome: "met" });
    expect(resolved.open).toEqual([]);
  });
});

describe("things outside", () => {
  it("are listed until cleaned", () => {
    const made = ev("outside.created", work("e1"), { id: "o1", what: "a bucket" });
    expect(Object.keys(run([made]).outside)).toEqual(["o1"]);
    expect(run([made, ev("outside.cleaned", work("e1"), { outside: "o1" })]).outside).toEqual({});
  });
});

describe("a dropped spec", () => {
  const two = { e1: ["s1", "s2"] };
  const atGate = (): Event[] => [
    ...started(),
    ev("phase.started", spec("e1", "s2"), { phase: "note", session: "x" }),
    gateMessage("g2", spec("e1", "s2"), "G2"),
    openChange("p2", spec("e1", "s2"), "G2"),
  ];

  it("ends: its gate and change are moot, and it is no longer one of the epic's specs", () => {
    const d = run([...atGate(), ev("spec.dropped", spec("e1", "s2"), { reason: "r" })], two);
    expect(d.works.e1?.specs.s2).toMatchObject({ state: "dropped", dropped: true });
    expect(d.open.map((m) => m.id)).toEqual([]);
    expect(d.changes.p2?.status).toBe("closed");
    expect(d.running["spec:e1/s2"]).toBeUndefined();
    // The document that no longer lists it is what the epic's specs are; the dropped one never comes back.
    const one = run([...atGate(), ev("spec.dropped", spec("e1", "s2"), { reason: "r" })], {
      e1: ["s1"],
    });
    expect(Object.values(one.works.e1?.specs ?? {}).map((s) => [s.id, s.state])).toEqual([
      ["s2", "dropped"],
      ["s1", "running"],
    ]);
  });

  it("leaves the other spec as the epic's only one: its G2 is the release", () => {
    const d = run(
      [
        ...atGate(),
        ev("spec.dropped", spec("e1", "s2"), { reason: "r" }),
        gateMessage("g2b", spec("e1", "s1"), "G2"),
        openChange("p1", spec("e1", "s1"), "G2"),
        merged("p1", spec("e1", "s1")),
      ],
      { e1: ["s1"] },
    );
    expect(d.works.e1?.state).toBe("done");
  });

  it("cannot be an accepted spec, nor one that does not exist", () => {
    const accepted = run(
      [
        ...started(),
        gateMessage("g2", spec("e1", "s2"), "G2"),
        openChange("p2", spec("e1", "s2"), "G2"),
        merged("p2", spec("e1", "s2")),
        ev("spec.dropped", spec("e1", "s2"), { reason: "r" }),
      ],
      two,
    );
    expect(accepted.rejected.map((r) => r.kind)).toEqual(["spec.dropped"]);
    expect(accepted.works.e1?.specs.s2?.state).toBe("done");
    const none = run([ev("spec.dropped", spec("nope", "s"), { reason: "r" })]);
    expect(none.rejected.map((r) => r.reason)).toEqual(["there is no such spec"]);
  });
});

describe("what status is asked about", () => {
  it("takes a full about, a bare work id and a spec as <work>/<spec>, and refuses what names nothing", async () => {
    const { readScope } = await import("../../src/core/cli.js");
    const d = run(started(), { e1: ["s1"] });
    expect(readScope("work:e1", d)).toEqual({ kind: "work", id: "e1" });
    expect(readScope("e1", d)).toEqual({ kind: "work", id: "e1" });
    expect(readScope("project", d)).toEqual({ kind: "project" });
    expect(() => readScope("nope", d)).toThrow(/no work or spec has that name/);
    expect(() => readScope("e1/nope", d)).toThrow(/no work or spec/);
  });
});
