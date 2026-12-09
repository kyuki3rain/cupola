import { describe, expect, it } from "vitest";
import { githubAdapter } from "../../src/adapters/github.js";
import {
  capped,
  renderClosed,
  renderMessage,
  sectionOf,
  textsOf,
} from "../../src/adapters/github-text.js";
import type { Event } from "../../src/core/events.js";
import { sync } from "../../src/core/sync.js";
import { trustFrom } from "../../src/core/trust.js";
import { webUrlOf } from "../../src/host/github.js";
import {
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
} from "../core/builders.js";
import { rig } from "./rig.js";

/** What a person who sees only GitHub needs, found by walking through it as one. */

const W = work("w");
const A = spec("w", "a");
const B = spec("w", "b");
type Rig = ReturnType<typeof rig>;
const bodies = (r: Rig, pr = 1) => (r.forum.comments_.get(pr) ?? []).map((c) => c.body);
const said = (r: Rig, text: string, pr = 1) => bodies(r, pr).filter((b) => b.includes(text));
const run = (r: Rig, options: Partial<Parameters<typeof githubAdapter>[0]> = {}) => ({
  ...r.run,
  adapters: [
    githubAdapter({
      repo: () => ({ host: r.host, forum: r.forum, base: () => "main" }),
      ...options,
    }),
  ],
});
const mergedOnHost = async (r: Rig, ...branches: string[]) => {
  for (const b of branches) {
    if (!r.host.changes.has(b))
      await r.host.openChange({ branch: b, base: "main", title: "", body: "", draft: false });
    const pr = r.host.changes.get(b);
    if (pr) pr.state = "merged";
  }
};
const choose = (message: string, option: string, who = "alice", why?: string, about = W) =>
  ev("choice.made", about, { message, option, ...(why ? { why } : {}) }, person(who));
const atG1 = (): Event[] => [
  createEpic("w"),
  gateMessage("g1", W, "G1"),
  openChange("c1", W, "G1"),
];
const G2_TEXT = (path: string) =>
  `accept spec a of epic w: Title. To judge it, read how to try it in ${path}`;
const gate2 = (about = A, text = G2_TEXT("docs/epics/w/a/note.md")) =>
  ev("message.opened", about, {
    id: `g2-${about.kind === "spec" ? about.spec : ""}`,
    messageKind: "gate",
    text,
    blocking: true,
    options: [{ key: "reject" }],
    gate: "G2",
  });

describe("how to try, in the description of a gate's pull request (A1)", () => {
  const note = [
    "# Note",
    "",
    "## How to try",
    "",
    "1. Run `list rename 1 Milk`",
    "   Expected: `1. Milk`",
    "",
    "## Other",
    "",
    "nothing here",
  ].join("\n");

  it("inlines the section of the note on the head branch, with a link to the file", async () => {
    const r = rig([createEpic("w"), gate2(), openChange("ca", A, "G2")]);
    r.host.files.set("#ca:docs/epics/w/a/note.md", note);
    await sync(r.log, undefined, r.run);
    const body = r.host.changes.get("#ca")?.body ?? "";
    expect(body).toContain("## How to try");
    expect(body).toContain("Expected: `1. Milk`");
    expect(body).not.toContain("nothing here");
    expect(body).toContain(
      "Full note: [read it in full](https://example.test/blob/#ca/docs/epics/w/a/note.md)",
    );
  });

  it("is cut to a sensible length at a line, and says so", async () => {
    const long = `## How to try\n\n${Array.from({ length: 400 }, (_, i) => `step ${i}`).join("\n")}\n`;
    const r = rig([createEpic("w"), gate2(), openChange("ca", A, "G2")]);
    r.host.files.set("#ca:docs/epics/w/a/note.md", long);
    await sync(r.log, undefined, r.run);
    const body = r.host.changes.get("#ca")?.body ?? "";
    expect(body).toContain("…see the file");
    expect(body.length).toBeLessThan(4000);
    expect(body).toContain("step 0");
    expect(body).not.toContain("step 399");
  });

  it("says nothing extra when the file, the section or the host's answer is missing", async () => {
    const r = rig([createEpic("w"), gate2(), openChange("ca", A, "G2")]);
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("#ca")?.body).not.toContain("How to try");
    const noSection = rig([createEpic("w"), gate2(), openChange("ca", A, "G2")]);
    noSection.host.files.set("#ca:docs/epics/w/a/note.md", "# Note\n\nno steps");
    await sync(noSection.log, undefined, noSection.run);
    expect(noSection.host.changes.get("#ca")?.body).not.toContain("How to try");
    const failing = rig([createEpic("w"), gate2(), openChange("ca", A, "G2")]);
    failing.host.readFile = async () => {
      throw new Error("git: boom");
    };
    const { warnings } = await sync(failing.log, undefined, failing.run);
    expect(warnings).toEqual([]);
    expect(failing.host.changes.get("#ca")?.body).not.toContain("How to try");
  });

  it("reads every note a release gate lists, from the epic's branch (full and light)", async () => {
    const text =
      "This releases epic w, which holds 2 specs:\n- a [api, light]: How to try it: docs/epics/w/a/note.md (on epic/w)\n- b [api, full]: How to try it: docs/epics/w/b/notes/impl.md (on epic/w)";
    const r = rig([
      createEpic("w"),
      ev("message.opened", W, {
        id: "g3",
        messageKind: "gate",
        text,
        blocking: true,
        options: [{ key: "reject" }],
        gate: "G3",
      }),
      ev("change.opened", W, { change: "c3", repo: "r", ref: "epic/w", gate: "G3" }),
    ]);
    r.host.files.set("epic/w:docs/epics/w/a/note.md", "## How to try\n\nrun a");
    r.host.files.set("epic/w:docs/epics/w/b/notes/impl.md", "## How to try\n\nrun b");
    await sync(r.log, undefined, r.run);
    const body = r.host.changes.get("epic/w")?.body ?? "";
    expect(body).toContain("run a");
    expect(body).toContain("run b");
    expect(body).toContain("/blob/epic/w/docs/epics/w/b/notes/impl.md");
  });

  it("finds a section by heading outside code fences, and cuts without leaving a fence open", () => {
    expect(
      sectionOf("## How to try\n```\n# not a heading\n```\nafter\n# Next\nx", "How to try"),
    ).toBe("```\n# not a heading\n```\nafter");
    expect(sectionOf("# Note", "How to try")).toBeUndefined();
    const cut = capped("```\na\nb\nc\nd\n```", 8, "…see the file");
    expect(cut.split("```").length % 2).toBe(1);
    expect(cut).toContain("…see the file");
  });
});

describe("a gate is not said twice (A2)", () => {
  it("has the whole text in the description and a short waiting line as its comment", async () => {
    const r = rig([createEpic("w"), gate2(), openChange("ca", A, "G2")]);
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("#ca")?.body).toContain("accept spec a of epic w");
    const comment = bodies(r).find((b) => b.includes("cupola:message g2-a")) ?? "";
    expect(comment).toContain(
      "Waiting for your answer: merge to accept, or comment `/cupola reject <what was wrong, and where to restart>`",
    );
    expect(comment).not.toContain("accept spec a of epic w");
    expect(comment.length).toBeLessThan(250);
  });

  it("is in Japanese too, and a gate shown on another change still gives its whole text", () => {
    const m = {
      id: "g",
      seq: 0,
      about: W,
      messageKind: "gate" as const,
      text: "the whole text",
      blocking: true,
      options: [{ key: "reject" }],
      gate: "G3" as const,
    };
    expect(renderMessage(m, textsOf("ja"), { ownGate: true })).toContain("リリースするならマージ");
    expect(renderMessage(m, textsOf("en"))).toContain("the whole text");
  });
});

describe("plain words for people (A3)", () => {
  it("says what is waited for, and leaves out whom it asks when that is obvious", async () => {
    const r = rig([...atG1(), ...hold("w", "alice")]);
    await sync(r.log, undefined, r.run);
    const q = said(r, "cupola:message h1")[0] ?? "";
    expect(q).toContain("Waiting for you: say how to go on");
    expect(q).not.toContain("asked of");
    expect(q).not.toContain("**Hold**");
  });

  it("names the addressee when it is someone else than the only person involved", async () => {
    const r = rig([...atG1(), question("q1", W, { addressee: "bob" })]);
    await sync(r.log, undefined, r.run);
    expect(said(r, "cupola:message q1")[0]).toContain("(asked of @bob)");
    // The author of the pull request is not worth naming either.
    const by = rig([...atG1(), question("q1", W, { addressee: "bob" })]);
    by.host.changes.set("#c1", {
      number: 1,
      url: "https://example.test/pr/1",
      state: "open",
      draft: false,
      base: "main",
      title: "",
      body: "",
      author: "bob",
    });
    await sync(by.log, undefined, by.run);
    expect(said(by, "cupola:message q1")[0]).not.toContain("asked of");
  });

  it("says a refusal is also how to ask for a change, in the same words at each gate, and has no ceremony line", async () => {
    const g1 = rig(atG1());
    await sync(g1.log, undefined, g1.run);
    const g2 = rig([createEpic("w"), gate2(), openChange("ca", A, "G2")]);
    await sync(g2.log, undefined, g2.run);
    const line = (body: string | undefined) =>
      (body ?? "").split("\n").find((l) => l.includes("/cupola reject")) ?? "";
    const a = line(g1.host.changes.get("#c1")?.body);
    const b = line(g2.host.changes.get("#ca")?.body);
    expect(a).toContain("before the start");
    expect(b).toContain("before the acceptance");
    expect(a.replace("start", "X")).toBe(b.replace("acceptance", "X"));
    expect(g1.host.changes.get("#c1")?.body).not.toContain("ceremony");
  });

  it("uses no gate or kind jargon in the words of a message", () => {
    const m = renderMessage({
      id: "m",
      seq: 0,
      about: W,
      messageKind: "blocked",
      text: "x",
      blocking: true,
      options: [{ key: "a" }],
    });
    expect(m).toContain("**Stuck**");
    expect(textsOf("en").holdHints.rethink ?? "").not.toContain("G1");
    expect(textsOf("ja").labels["hold-question"]).toBe("一時停止中");
  });
});

describe("a conflict is explained (A4)", () => {
  const twoSpecs = (): Event[] => [
    createEpic("w"),
    gateMessage("g1", W, "G1"),
    openChange("c1", W, "G1"),
    merged("c1", W),
    gate2(A),
    openChange("ca", A, "G2"),
    gate2(B, G2_TEXT("docs/epics/w/b/note.md")),
    openChange("cb", B, "G2"),
  ];

  it("says why and that nothing is needed, once per state of the branch, and closes the note when it is gone", async () => {
    const r = rig(twoSpecs());
    await sync(r.log, undefined, r.run);
    const pr = r.host.changes.get("#ca");
    if (!pr) throw new Error("no pr");
    pr.conflicting = true;
    pr.head = "h1";
    await sync(r.log, undefined, r.run);
    await sync(r.log, undefined, r.run);
    expect(said(r, "now conflicts")).toHaveLength(1);
    expect(said(r, "now conflicts")[0]).toContain("Nothing for you to do");
    expect(said(r, "now conflicts")[0]).toContain("another part of this epic was merged first");
    // The AI took the base in: a new head, resolved, then a conflict again with another base.
    pr.conflicting = false;
    pr.head = "h2";
    await sync(r.log, undefined, r.run);
    expect(said(r, "the conflict is gone")).toHaveLength(1);
    pr.conflicting = true;
    pr.head = "h3";
    await sync(r.log, undefined, r.run);
    expect(said(r, "Nothing for you to do: the AI takes the base")).toHaveLength(1);
    expect(said(r, "cupola:notice conflict:")).toHaveLength(2);
  });

  it("says nothing of a pull request that is not conflicting, or that is unknown to the host", async () => {
    const r = rig(twoSpecs());
    await sync(r.log, undefined, r.run);
    expect(said(r, "now conflicts")).toHaveLength(0);
  });

  it("does not repeat the pause notice when a pull request is a draft for a hold", async () => {
    const r = rig([...twoSpecs(), ...hold("w")]);
    await sync(r.log, undefined, r.run);
    // The hold question is shown on the work's latest open change (PR 2).
    const pr = r.host.changes.get("#cb");
    if (pr) pr.conflicting = true;
    await sync(r.log, undefined, r.run);
    expect(said(r, "Paused at your request", 2)).toHaveLength(1);
    expect(said(r, "now conflicts", 2)).toHaveLength(1);
    expect(said(r, "now conflicts", 2)[0]).not.toContain("Paused");
    expect(said(r, "now conflicts", 1)).toHaveLength(0);
  });

  it("puts a standing line in the description while other specs are not merged", async () => {
    const r = rig(twoSpecs());
    await sync(r.log, undefined, run(r, { epicSpecs: () => ["a", "b"] }));
    expect(r.host.changes.get("#ca")?.body).toContain(
      "If another part of this epic is merged first, this pull request may show a conflict; the AI resolves it, you do not need to.",
    );
    const alone = rig([createEpic("w"), gate2(), openChange("ca", A, "G2")]);
    await sync(alone.log, undefined, run(alone, { epicSpecs: () => ["a"] }));
    expect(alone.host.changes.get("#ca")?.body).not.toContain("If another part of this epic");
  });

  it("is also said for the release gate", async () => {
    const r = rig([createEpic("w"), gateMessage("g3", W, "G3"), openChange("c3", W, "G3")]);
    await sync(r.log, undefined, r.run);
    const pr = r.host.changes.get("#c3");
    if (pr) pr.conflicting = true;
    await sync(r.log, undefined, r.run);
    expect(said(r, "now conflicts")).toHaveLength(1);
  });
});

describe("what a merge answered is said (A5)", () => {
  const epicDone = (): Event[] => [
    createEpic("w"),
    gateMessage("g1", W, "G1"),
    openChange("c1", W, "G1"),
    merged("c1", W),
    gate2(A),
    openChange("ca", A, "G2"),
    gate2(B, G2_TEXT("docs/epics/w/b/note.md")),
    openChange("cb", B, "G2"),
    merged("ca", A),
  ];

  it("says the epic started when the start gate is merged", async () => {
    const r = rig([...atG1(), merged("c1", W)]);
    await mergedOnHost(r, "#c1");
    await sync(r.log, undefined, r.run);
    expect(said(r, "**Started.**")).toHaveLength(1);
    expect(said(r, "the AI plans and builds the specs")).toHaveLength(1);
    await sync(r.log, undefined, r.run);
    expect(said(r, "**Started.**")).toHaveLength(1);
  });

  it("counts the specs accepted so far when one of several is merged", async () => {
    const r = rig(epicDone());
    await mergedOnHost(r, "#ca");
    await sync(r.log, undefined, run(r, { epicSpecs: () => ["a", "b"] }));
    expect(said(r, "1 of 2 specs accepted so far")).toHaveLength(1);
    await sync(r.log, undefined, run(r, { epicSpecs: () => ["a", "b"] }));
    expect(said(r, "1 of 2 specs accepted so far")).toHaveLength(1);
  });

  it("closes the 'all accepted' note when the release gate opens, and says it there", async () => {
    const r = rig([...epicDone(), merged("cb", B)]);
    await mergedOnHost(r, "#ca", "#cb");
    await sync(r.log, undefined, r.run);
    expect(said(r, "Both specs are accepted", 2)).toHaveLength(1);
    expect(said(r, "cupola:notice accepted:", 2)[0]).not.toContain("No longer needed");
    await r.log.append(gateMessage("g3", W, "G3"));
    await r.log.append(openChange("c3", W, "G3"));
    await sync(r.log, undefined, r.run);
    const closed = said(r, "cupola:notice accepted:", 2)[0] ?? "";
    expect(closed.includes("**No longer needed:** the release step has begun")).toBe(true);
    // It names the release pull request, with its address.
    expect(closed).toContain("the release pull request is #");
    expect(said(r, "Merging this pull request releases it", 3)).toHaveLength(1);
    const writes = r.forum.writes.length;
    await sync(r.log, undefined, r.run);
    expect(r.forum.writes).toHaveLength(writes);
  });

  it("says on each spec's pull request that it was released with the epic, and closes 'all accepted'", async () => {
    const r = rig([
      ...epicDone(),
      merged("cb", B),
      gateMessage("g3", W, "G3"),
      openChange("c3", W, "G3"),
      merged("c3", W),
    ]);
    await mergedOnHost(r, "#ca", "#cb", "#c3");
    await sync(r.log, undefined, run(r, { epicTitle: () => "Shoppers can rename items" }));
    for (const pr of [1, 2])
      expect(said(r, "**Released** with epic Shoppers can rename items (`w`)", pr)).toHaveLength(1);
    expect(said(r, "is released", 3)).toHaveLength(1);
    expect(said(r, "**Released** with epic", 3)).toHaveLength(0);
    const writes = r.forum.writes.length;
    await sync(r.log, undefined, run(r, { epicTitle: () => "Shoppers can rename items" }));
    expect(r.forum.writes).toHaveLength(writes);
  });

  it("closes the pause notice once the hold is answered", async () => {
    const r = rig([...atG1(), ...hold("w")]);
    await sync(r.log, undefined, r.run);
    expect(said(r, "Paused at your request")[0]).not.toContain("No longer needed");
    await r.log.append(choose("h1", "go-on"));
    await sync(r.log, undefined, r.run);
    expect(said(r, "cupola:notice held:")[0]).toContain("**No longer needed:** the pause is over.");
    expect(said(r, "Resumed:")).toHaveLength(1);
  });
});

describe("a draft says why (A6)", () => {
  it("names the question and how to answer, right when the pull request becomes a draft", async () => {
    const r = rig([
      ...atG1(),
      question("q1", W, { text: "Which store?\nmore", recommendation: "a" }),
    ]);
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("#c1")?.draft).toBe(true);
    const note = said(r, "This pull request is a draft for now")[0] ?? "";
    expect(note).toContain("“Which store?”");
    expect(note).toContain("`/cupola a` or `/cupola b`");
    await sync(r.log, undefined, r.run);
    expect(said(r, "This pull request is a draft for now")).toHaveLength(1);
    await r.log.append(choose("q1", "a"));
    await sync(r.log, undefined, r.run);
    expect(said(r, "cupola:notice draft:")[0]).toContain(
      "**No longer needed:** that question was answered.",
    );
    expect(r.host.changes.get("#c1")?.draft).toBe(false);
  });

  it("asks for a 👍 or 👎 when it is a confirmation", async () => {
    const r = rig([
      ...atG1(),
      ev("message.opened", W, {
        id: "c9",
        messageKind: "confirmation",
        text: "hold the work?",
        blocking: true,
        options: [{ key: "confirm" }, { key: "cancel" }],
        proposal: { kind: "hold" },
      }),
    ]);
    await sync(r.log, undefined, r.run);
    expect(said(r, "This pull request is a draft for now")[0]).toContain("👍");
  });

  it("is not said for a question that does not block", async () => {
    const r = rig([...atG1(), question("q1", W, { blocking: false })]);
    await sync(r.log, undefined, r.run);
    expect(said(r, "This pull request is a draft for now")).toHaveLength(0);
  });
});

describe("answers are acknowledged on the comment (A7)", () => {
  const messageComment = (r: Rig, id: string) =>
    (r.forum.comments_.get(1) ?? []).find((c) => c.body.includes(`cupola:message ${id} `));

  it.each([
    ["go-on", ""],
    ["rethink", ""],
    ["stop", "no longer needed"],
  ])("a `/cupola %s` command gets a 👀 and closes the hold question", async (option, why) => {
    const r = rig([...atG1(), ...hold("w", "alice")]);
    await sync(r.log, undefined, r.run);
    const id = r.forum.comment(1, "alice", `/cupola ${option} ${why}`.trim());
    await sync(r.log, undefined, r.run);
    expect(r.forum.reacted).toContain(`${id}:eyes`);
    expect(r.log.all.find((e) => e.kind === "choice.made" && e.message === "h1")).toMatchObject({
      option,
    });
    await sync(r.log, undefined, r.run);
    expect(messageComment(r, "h1")?.body).toContain(
      `**Resolved.** Answered \`${option}\` by @alice`,
    );
  });

  it("a 👍 on a confirmation gets a 👀 and the comment is closed", async () => {
    const r = rig([
      ...atG1(),
      ev("message.opened", W, {
        id: "c9",
        messageKind: "confirmation",
        text: "hold the work?",
        blocking: true,
        options: [{ key: "confirm" }, { key: "cancel" }],
        proposal: { kind: "hold" },
      }),
    ]);
    await sync(r.log, undefined, r.run);
    const c = messageComment(r, "c9");
    r.forum.react(c?.id ?? "", "alice", "-1");
    await sync(r.log, undefined, r.run);
    expect(r.forum.reacted).toContain(`${c?.id}:eyes`);
    await sync(r.log, undefined, r.run);
    expect(messageComment(r, "c9")?.body).toContain("**Resolved.** Answered `cancel` by @alice");
  });

  it("answers a command that names nothing that can be answered, listing what can", async () => {
    const r = rig([...atG1(), question("q1", W, { recommendation: "a" })]);
    await sync(r.log, undefined, r.run);
    const id = r.forum.comment(1, "alice", "/cupola maybe later");
    await sync(r.log, undefined, r.run);
    const reply = said(r, "could not read")[0] ?? "";
    expect(reply).toContain("`/cupola maybe later`");
    expect(reply).toContain("`/cupola g1 reject`");
    expect(reply).toContain("`/cupola q1 a`");
    expect(reply).toContain("`/cupola q1 b`");
    expect(r.forum.reacted).toContain(`${id}:eyes`);
    await sync(r.log, undefined, r.run);
    await sync(r.log, undefined, r.run);
    expect(said(r, "could not read")).toHaveLength(1);
    // It is still read as words.
    expect(r.log.all.filter((e) => e.kind === "words.received")).toHaveLength(1);
  });

  it("does not answer a command that counted, even after its message closed", async () => {
    const r = rig([...atG1(), question("q1", W, { recommendation: "a" })]);
    await sync(r.log, undefined, r.run);
    r.forum.comment(1, "alice", "/cupola b the second is simpler");
    await sync(r.log, undefined, r.run);
    await sync(r.log, undefined, r.run);
    expect(said(r, "could not read")).toHaveLength(0);
    expect(said(r, "was not counted")).toHaveLength(0);
  });

  it("says that a departure from the recommendation takes a reason", async () => {
    const r = rig([...atG1(), question("q1", W, { recommendation: "a" })]);
    await sync(r.log, undefined, r.run);
    r.forum.comment(1, "alice", "/cupola b");
    await sync(r.log, undefined, r.run);
    expect(said(r, "was not counted")[0]).toContain("`/cupola b <reason>`");
    await sync(r.log, undefined, r.run);
    expect(said(r, "was not counted")).toHaveLength(1);
  });

  it("says nothing is waiting when nothing is open on the pull request's gate", async () => {
    const r = rig([createEpic("w"), openChange("ca", A, "G2")]);
    await sync(r.log, undefined, r.run);
    r.forum.comment(1, "alice", "/cupola reject because");
    await sync(r.log, undefined, r.run);
    expect(said(r, "Nothing here is waiting for an answer now")).toHaveLength(1);
  });

  it("renders a closed message with who answered it", () => {
    expect(
      renderClosed("m", "x\n<!-- cupola:text -->\nask\n<!-- /cupola:text -->", {
        option: "stop",
        by: "alice",
      }),
    ).toContain("Answered `stop` by @alice");
  });
});

describe("the branches of a released epic (A8)", () => {
  const released = (): Event[] => [
    createEpic("w"),
    gateMessage("g1", W, "G1"),
    openChange("c1", W, "G1"),
    merged("c1", W),
    gate2(A),
    openChange("ca", A, "G2"),
    merged("ca", A),
  ];

  it("says the branches that still exist can be deleted on the host, and deletes nothing", async () => {
    const r = rig(released());
    r.host.remote.add("epic/w");
    r.host.remote.add("spec/w/a");
    r.host.remote.add("spec/other/a");
    await mergedOnHost(r, "#ca");
    await sync(r.log, undefined, r.run);
    const note = said(r, "cupola:released")[0] ?? "";
    expect(note).toContain("The branches `epic/w` and `spec/w/*` can be deleted on the host.");
    expect([...r.host.remote]).toHaveLength(3);
  });

  it("names only the ones that are left, and nothing when none is", async () => {
    const some = rig(released());
    some.host.remote.add("epic/w");
    await mergedOnHost(some, "#ca");
    await sync(some.log, undefined, some.run);
    expect(said(some, "cupola:released")[0]).toContain("The branch `epic/w` can be deleted");
    const none = rig(released());
    await mergedOnHost(none, "#ca");
    await sync(none.log, undefined, none.run);
    expect(said(none, "cupola:released")[0]).not.toContain("can be deleted");
  });
});

describe("the web address of a file on the host", () => {
  it("is made from a remote of any form", () => {
    expect(webUrlOf("https://github.com/o/r.git")).toBe("https://github.com/o/r");
    expect(webUrlOf("git@github.com:o/r.git")).toBe("https://github.com/o/r");
    expect(webUrlOf("ssh://git@host.example/o/r")).toBe("https://host.example/o/r");
  });
});

describe("talking to the host quickly (A9)", () => {
  const many = (n: number): Event[] => [
    createEpic("w"),
    ...Array.from({ length: n }, (_, i) => openChange(`c${i}`, spec("w", `s${i}`), "G2")),
  ];
  const slow = (r: Rig) => {
    const live = { now: 0, max: 0, commentsMax: 0, commentsNow: 0 };
    const tick = () => new Promise((go) => setTimeout(go, 5));
    const find = r.host.findChange.bind(r.host);
    r.host.findChange = async (b) => {
      live.now += 1;
      live.max = Math.max(live.max, live.now);
      await tick();
      live.now -= 1;
      return find(b);
    };
    const comments = r.forum.comments.bind(r.forum);
    r.forum.comments = async (n) => {
      live.commentsNow += 1;
      live.commentsMax = Math.max(live.commentsMax, live.commentsNow);
      await tick();
      live.commentsNow -= 1;
      return comments(n);
    };
    return live;
  };

  it("asks the host about many changes at once, within a limit, and still says the same things", async () => {
    const r = rig(many(14));
    await sync(r.log, undefined, r.run);
    const live = slow(r);
    const synced = await sync(r.log, undefined, r.run);
    expect(synced.warnings).toEqual([]);
    expect(live.max).toBeGreaterThan(1);
    expect(live.max).toBeLessThanOrEqual(6);
    expect(live.commentsMax).toBeGreaterThan(1);
    expect(live.commentsMax).toBeLessThanOrEqual(6);
  });

  it("keeps warnings in the order of the changes, however the answers arrive", async () => {
    const r = rig(many(8));
    await sync(r.log, undefined, r.run);
    const find = r.host.findChange.bind(r.host);
    r.host.findChange = async (b) => {
      // The earlier ones answer last.
      await new Promise((go) => setTimeout(go, b === "#c1" ? 30 : b === "#c5" ? 1 : 10));
      if (b === "#c1" || b === "#c5") throw new Error(`down ${b}`);
      return find(b);
    };
    const { warnings } = await sync(r.log, undefined, r.run);
    const down = warnings.filter((w) => w.includes("down"));
    expect(down.map((w) => w.match(/#c\d/)?.[0])).toEqual(["#c1", "#c5", "#c1", "#c5"]);
  });

  it("reports a failed read of comments as a warning, never an unhandled rejection", async () => {
    const r = rig(many(3));
    await sync(r.log, undefined, r.run);
    r.forum.failing = true;
    const { warnings } = await sync(r.log, undefined, r.run);
    expect(warnings.join("\n")).toContain("rate limit");
  });
});

describe("trust by association (A10)", () => {
  const configured = (r: Rig, trusted: (p: string, a?: string) => boolean) => ({
    ...r.run,
    trusted,
  });
  const only = (login: string, associations: string[]) => (p: string, a?: string) =>
    p === login || (a !== undefined && associations.includes(a));

  it("counts a command from someone whose association is trusted, though not listed", async () => {
    const r = rig([...atG1(), question("q1", W, { recommendation: "a" })]);
    const run = configured(r, only("alice", ["MEMBER"]));
    await sync(r.log, undefined, run);
    r.forum.comment(1, "newcomer", "/cupola b prefers b", false, "MEMBER");
    r.forum.comment(1, "stranger", "/cupola a", false, "NONE");
    await sync(r.log, undefined, run);
    const choices = r.log.all.filter((e) => e.kind === "choice.made");
    expect(choices).toHaveLength(1);
    expect(choices[0]).toMatchObject({
      by: { kind: "person", id: "newcomer", association: "MEMBER" },
      option: "b",
    });
  });

  it("does not count an association that is not trusted, and keeps listed logins working", async () => {
    const r = rig([...atG1(), question("q1", W, { recommendation: "a" })]);
    const run = configured(r, only("alice", ["OWNER"]));
    await sync(r.log, undefined, run);
    r.forum.comment(1, "mallory", "/cupola b because", false, "CONTRIBUTOR");
    r.forum.comment(1, "alice", "/cupola b because", false, "NONE");
    await sync(r.log, undefined, run);
    const choices = r.log.all.filter((e) => e.kind === "choice.made");
    expect(choices.map((c) => (c.by.kind === "person" ? c.by.id : ""))).toEqual(["alice"]);
  });

  it("asks the host what a reactor or closer is, since those carry no association", async () => {
    const r = rig([
      createEpic("w"),
      ev("message.opened", W, {
        id: "c1",
        messageKind: "confirmation",
        text: "ok?",
        blocking: true,
        options: [{ key: "confirm" }, { key: "cancel" }],
      }),
      gateMessage("g1", W, "G1"),
      openChange("ch", W, "G1"),
    ]);
    const run = configured(r, only("nobody", ["COLLABORATOR"]));
    await sync(r.log, undefined, run);
    const id = (r.forum.comments_.get(1) ?? []).find((c) => c.body.includes("message c1"))?.id;
    r.forum.react(id ?? "", "bob", "+1");
    r.forum.react(id ?? "", "eve", "-1");
    r.forum.associations.set("bob", "COLLABORATOR");
    r.forum.associations.set("eve", "NONE");
    await sync(r.log, undefined, run);
    const choice = r.log.all.find((e) => e.kind === "choice.made");
    expect(choice).toMatchObject({ by: { id: "bob", association: "COLLABORATOR" } });
    expect(r.log.all.filter((e) => e.kind === "choice.made")).toHaveLength(1);
    // A closed pull request is judged the same way.
    const pr = r.host.changes.get("#ch");
    if (pr) pr.state = "closed";
    r.forum.closers.set(1, "eve");
    await sync(r.log, undefined, run);
    expect(r.log.all.some((e) => e.kind === "change.closed")).toBe(false);
    r.forum.closers.set(1, "bob");
    await sync(r.log, undefined, run);
    expect(r.log.all.some((e) => e.kind === "change.closed")).toBe(true);
  });
});

describe("the trust function with associations", () => {
  it("counts a listed login or a trusted association, and the environment overrides both", () => {
    const t = trustFrom(undefined, ["alice"], ["OWNER", "MEMBER"]);
    expect(t("alice")).toBe(true);
    expect(t("bob", "MEMBER")).toBe(true);
    expect(t("bob", "NONE")).toBe(false);
    expect(t("bob")).toBe(false);
    const env = trustFrom({ CUPOLA_TRUSTED: "carol" }, ["alice"], ["OWNER"]);
    expect(env("bob", "OWNER")).toBe(false);
    expect(env("carol")).toBe(true);
    // With no login listed, everyone counts (a local session).
    expect(trustFrom(undefined, [], ["OWNER"])("anyone")).toBe(true);
  });
});
