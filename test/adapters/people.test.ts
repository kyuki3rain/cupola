import { describe, expect, it } from "vitest";
import { githubAdapter } from "../../src/adapters/github.js";
import { renderMessage } from "../../src/adapters/github-text.js";
import { derive } from "../../src/core/derive.js";
import type { Event } from "../../src/core/events.js";
import { attemptNote } from "../../src/core/gates.js";
import { sync } from "../../src/core/sync.js";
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

/** What a person who sees only the pull requests is told (docs/model.md, "Adapters"). */

const W = work("w");
const answer = (message: string, option: string, who: string) =>
  ev("choice.made", W, { message, option }, person(who));
const atG1 = (): Event[] => [
  createEpic("w"),
  gateMessage("g1", W, "G1"),
  openChange("c1", W, "G1"),
];

type Rig = ReturnType<typeof rig>;
const bodies = (r: Rig, pr = 1) => (r.forum.comments_.get(pr) ?? []).map((c) => c.body);
const said = (r: Rig, text: string, pr = 1) => bodies(r, pr).filter((b) => b.includes(text));
const sayOnPr = (r: Rig, author: string, body: string) => r.forum.comment(1, author, body);
const run = (r: Rig, options: Partial<Parameters<typeof githubAdapter>[0]> = {}) => ({
  ...r.run,
  adapters: [
    githubAdapter({
      repo: () => ({ host: r.host, forum: r.forum, base: () => "main" }),
      ...options,
    }),
  ],
});
/** A pull request that was made, and merged, on the host. */
const mergedOnHost = async (r: Rig, ...branches: string[]) => {
  for (const b of branches) {
    if (!r.host.changes.has(b))
      await r.host.openChange({ branch: b, base: "main", title: "", body: "", draft: false });
    const pr = r.host.changes.get(b);
    if (pr) pr.state = "merged";
  }
};

describe("acknowledging what a person did", () => {
  it("puts a 👀 on a person's comment, once, whether it is words or a command", async () => {
    const r = rig([...atG1(), question("q1", W)]);
    await sync(r.log, undefined, r.run);
    const words = sayOnPr(r, "alice", "why is this needed?");
    const command = sayOnPr(r, "bob", "/cupola b because");
    await sync(r.log, undefined, r.run);
    expect(r.forum.reacted).toEqual([`${words}:eyes`, `${command}:eyes`]);
    await sync(r.log, undefined, r.run);
    expect(r.forum.reacted).toHaveLength(2);
  });

  it("skips what the account already reacted to, and its own comments and a bot's", async () => {
    const r = rig(atG1());
    await sync(r.log, undefined, r.run);
    r.forum.comment(1, "ci", "build passed", true);
    const seen = sayOnPr(r, "alice", "hello");
    r.forum.react(seen, "cupola-account", "eyes");
    await sync(r.log, undefined, r.run);
    expect(r.forum.reacted).toEqual([]);
  });

  it("reacts when only someone else has a 👀 there", async () => {
    const r = rig(atG1());
    await sync(r.log, undefined, r.run);
    const c = sayOnPr(r, "alice", "hello");
    r.forum.react(c, "bob", "eyes");
    await sync(r.log, undefined, r.run);
    expect(r.forum.reacted).toEqual([`${c}:eyes`]);
  });

  it("marks a confirmation's comment when a 👍 on it is read", async () => {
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
    const c = (r.forum.comments_.get(1) ?? []).find((x) => x.body.includes("message c1"));
    r.forum.react(c?.id ?? "", "alice", "+1");
    await sync(r.log, undefined, r.run);
    expect(r.forum.reacted).toEqual([`${c?.id}:eyes`]);
  });

  it("is a warning, never fatal, when the reaction fails", async () => {
    const r = rig(atG1());
    await sync(r.log, undefined, r.run);
    sayOnPr(r, "alice", "hello");
    r.forum.reactFails = true;
    const synced = await sync(r.log, undefined, r.run);
    expect(synced.warnings.join("\n")).toContain("could not mark a comment as read");
    expect(derive(r.log.all, { trusted: () => true }).words.map((w) => w.text)).toEqual(["hello"]);
  });
});

describe("saying when the work moves", () => {
  const heldEpic = (): Event[] => [...atG1(), ...hold("w")];

  it("says a hold took effect, before the hold question, once", async () => {
    const r = rig(heldEpic());
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("#c1")?.draft).toBe(true);
    const all = bodies(r);
    const at = all.findIndex((b) => b.includes("Paused at your request"));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(all.findIndex((b) => b.includes("cupola:message h1")));
    expect(all[at]).toContain("a draft until you answer below");
    await sync(r.log, undefined, r.run);
    expect(said(r, "Paused at your request")).toHaveLength(1);
  });

  it("says it resumed when go-on makes the pull request ready again, once", async () => {
    const r = rig(heldEpic());
    await sync(r.log, undefined, r.run);
    expect(said(r, "Resumed:")).toHaveLength(0);
    await r.log.append(answer("h1", "go-on", "alice"));
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("#c1")?.draft).toBe(false);
    expect(said(r, "Resumed: this pull request is open for you to review and merge")).toHaveLength(
      1,
    );
    await sync(r.log, undefined, r.run);
    expect(said(r, "Resumed:")).toHaveLength(1);
  });

  it("does not say it resumed for a question that was merely answered", async () => {
    const r = rig([...atG1(), question("q1", W)]);
    await sync(r.log, undefined, r.run);
    await r.log.append(answer("q1", "a", "alice"));
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("#c1")?.draft).toBe(false);
    expect(said(r, "Resumed:")).toHaveLength(0);
  });

  describe("when the last spec is accepted", () => {
    const A = spec("w", "a");
    const B = spec("w", "b");
    const accepted = (extra: Event[] = []): Event[] => [
      createEpic("w"),
      gateMessage("ga", A, "G2"),
      openChange("ca", A, "G2"),
      gateMessage("gb", B, "G2"),
      openChange("cb", B, "G2"),
      merged("ca", A),
      ...extra,
    ];

    it("is said on the change merged last, only once both are", async () => {
      const r = rig(accepted());
      await mergedOnHost(r, "#ca");
      await sync(r.log, undefined, r.run);
      expect(said(r, "Both specs are accepted")).toHaveLength(0);
      await r.log.append(merged("cb", B));
      await mergedOnHost(r, "#cb");
      await sync(r.log, undefined, r.run);
      // #ca is PR 1 and #cb is PR 2: the one merged second carries the note.
      expect(said(r, "Both specs are accepted", 1)).toHaveLength(0);
      const note = said(r, "Both specs are accepted", 2);
      expect(note).toHaveLength(1);
      expect(note[0]).toContain("opens the release pull request. Nothing for you to do yet");
      await sync(r.log, undefined, r.run);
      expect(said(r, "Both specs are accepted", 2)).toHaveLength(1);
    });

    it("is not said once the release gate has opened", async () => {
      const r = rig(
        accepted([merged("cb", B), gateMessage("g3", W, "G3"), openChange("c3", W, "G3")]),
      );
      await mergedOnHost(r, "#ca", "#cb");
      await sync(r.log, undefined, r.run);
      expect(said(r, "Both specs are accepted", 1)).toHaveLength(0);
      expect(said(r, "Both specs are accepted", 2)).toHaveLength(0);
    });
  });

  describe("when a No-Go is read", () => {
    const A = spec("w", "a");
    const refused = (why: string, extra: Event[] = []): Event[] => [
      createEpic("w"),
      ev("message.opened", A, {
        id: "gate-w-a-g2-1",
        messageKind: "gate",
        text: "G2: accept a",
        blocking: true,
        options: [{ key: "reject" }],
        gate: "G2",
      }),
      openChange("c1", A, "G2"),
      ev("choice.made", A, { message: "gate-w-a-g2-1", option: "reject", why }, person("alice")),
      ...extra,
    ];

    it("says in one short line that it was refused, never repeating the reason, once", async () => {
      const r = rig(refused("start again."));
      await sync(r.log, undefined, r.run);
      const note = said(r, "Refused");
      expect(note).toHaveLength(1);
      expect(note[0]).toContain(
        "Refused. The AI will redo it and this pull request will be ready again.",
      );
      expect(note[0]).not.toContain("start again");
      expect(note[0]).not.toContain("..");
      await sync(r.log, undefined, r.run);
      expect(said(r, "Refused")).toHaveLength(1);
    });

    it("closes the notice once the next attempt is shown, and posts none when it is already shown", async () => {
      const first = derive(refused("the list is not sorted"), { trusted: () => true });
      const next: Event[] = [
        ev("change.closed", A, { change: "c1" }),
        ev("message.opened", A, {
          id: "gate-w-a-g2-2",
          messageKind: "gate",
          text: `G2: accept a${attemptNote(first, A, "G2", 2)}.`,
          blocking: true,
          options: [{ key: "reject" }],
          gate: "G2",
        }),
        openChange("c2", A, "G2"),
      ];
      const r = rig(refused("the list is not sorted"));
      await sync(r.log, undefined, r.run);
      expect(said(r, "Refused")).toHaveLength(1);
      for (const e of next) await r.log.append(e);
      await sync(r.log, undefined, r.run);
      const notice = said(r, "cupola:notice refused:");
      expect(notice).toHaveLength(1);
      expect(notice[0]).toContain("<!-- cupola:closed -->");
      expect(notice[0]).toContain("the AI has answered the refusal");

      const direct = rig(refused("the list is not sorted", next));
      await sync(direct.log, undefined, direct.run);
      expect(said(direct, "Refused")).toHaveLength(0);
    });
  });
});

describe("a release note", () => {
  const A = spec("w", "a");
  const done = (): Event[] => [
    createEpic("w"),
    gateMessage("g1", W, "G1"),
    openChange("c1", W, "G1"),
    merged("c1", W),
    gateMessage("g2a", A, "G2"),
    openChange("ca", A, "G2"),
    merged("ca", A),
  ];

  it("names the epic by its title and lists its specs", async () => {
    const r = rig(done());
    await mergedOnHost(r, "#ca");
    await sync(r.log, undefined, run(r, { epicTitle: () => "People can share a list by email" }));
    const note = said(r, "cupola:released")[0] ?? "";
    expect(note).toContain("People can share a list by email (epic `w`) is released");
    expect(note).toContain("It covers:\n- `a`");
    expect(note).toContain("No further steps.");
  });

  it("lists the goals of the specs in the epic's own order, and the spec's note links the release", async () => {
    const r = rig(done());
    await mergedOnHost(r, "#ca");
    await sync(
      r.log,
      undefined,
      run(r, {
        epicGoals: () => [{ id: "a", goal: "Shoppers can rename an item" }, { id: "z" }],
      }),
    );
    const note = said(r, "cupola:released")[0] ?? "";
    expect(note).toContain("It covers:\n- Shoppers can rename an item");
    expect(note).not.toContain("`z`");
  });

  it("still says it when the title is not to be had", async () => {
    const r = rig(done());
    await mergedOnHost(r, "#ca");
    await sync(
      r.log,
      undefined,
      run(r, {
        epicTitle: () => {
          throw new Error("no document");
        },
      }),
    );
    expect(said(r, "cupola:released")[0]).toContain("Epic `w` is released");
  });
});

describe("the words of Cupola's comments", () => {
  const message = (over: Partial<Parameters<typeof renderMessage>[0]>) =>
    renderMessage({
      id: "m",
      seq: 0,
      about: W,
      messageKind: "question",
      text: "which?",
      blocking: true,
      options: [{ key: "a" }, { key: "b" }],
      ...over,
    });

  it("gives the reason line only when there is a recommendation or a stop", () => {
    expect(message({})).not.toContain("with a reason after it");
    expect(message({ recommendation: "a" })).toContain("with a reason after it");
    expect(message({ options: [{ key: "go-on" }, { key: "stop" }] })).toContain(
      "with a reason after it",
    );
    expect(
      message({ messageKind: "gate", gate: "G1", options: [{ key: "reject" }] }),
    ).not.toContain("with a reason after it");
  });

  it("asks a confirmation only for a 👍, a 👎, or words", () => {
    const text = message({
      messageKind: "confirmation",
      options: [{ key: "confirm" }, { key: "cancel" }],
      recommendation: "confirm",
    });
    expect(text).toContain("👍 to confirm, 👎 to cancel, or just write what you meant");
    expect(text).not.toContain("with a reason after it");
    expect(text).not.toContain("Nothing is waiting for this");
    expect(text).toContain("Waiting for you: ");
  });

  it("says what each answer to the hold question does", () => {
    const text = message({
      messageKind: "hold-question",
      options: [{ key: "go-on" }, { key: "rethink" }, { key: "stop" }],
      recommendation: "rethink",
    });
    expect(text).toContain("`go-on` — the pull request is ready again");
    expect(text).toContain("`rethink` ✅ recommended");
    expect(text).toContain("`stop` — the work ends for good");
    expect(text).toContain("Waiting for you: ");
  });

  it("says what is waited for, in 'Waiting for you' words, for a question the AI raised", () => {
    expect(message({})).toContain("Waiting for you: your answer, before the work goes on.");
  });

  it("explains the gate in plain words, once, with the conflict hint, in the description", async () => {
    for (const [gate, words] of [
      ["G1", "G1 = the start request."],
      ["G2", ""],
      ["G3", ""],
    ] as const) {
      const about = gate === "G2" ? spec("w", "a") : W;
      const r = rig([createEpic("w"), gateMessage("g", about, gate), openChange("c", about, gate)]);
      await sync(r.log, undefined, r.run);
      const body = r.host.changes.get("#c")?.body ?? "";
      if (words) expect(body).toContain(words);
      else expect(body).not.toContain("In plain words");
      // No gate speaks of modes; a refusal is also how to ask for a change, in the same words at each.
      expect(body).not.toContain("light/full");
      expect(body).toContain("= no, or change this first");
      expect(body).toContain("It is not a hard stop: the AI revises and asks again.");
      expect(body).not.toContain("No-Go = refuse");
      expect(body).toContain("cannot be merged because of conflicts");
    }
  });

  it("is in Japanese when the adapter is given that language, and English otherwise", async () => {
    const make = (language?: string) => {
      const r = rig([...atG1(), question("q1", W, { recommendation: "a" })]);
      return { r, run: run(r, language ? { language } : {}) };
    };
    const ja = make("ja");
    await sync(ja.r.log, undefined, ja.run);
    expect(said(ja.r, "cupola:message q1")[0]).toContain("質問");
    expect(ja.r.host.changes.get("#c1")?.body).toContain("G1 = 開始の依頼。");
    const other = make("fr");
    await sync(other.r.log, undefined, other.run);
    expect(said(other.r, "cupola:message q1")[0]).toContain("**Question**");
  });

  describe("a question is one structured card", () => {
    const q = message({
      messageKind: "question",
      blocking: false,
      text: "How are a facility's opening hours kept?",
      options: [
        { key: "same-hours", label: "one opening time for every day" },
        { key: "by-weekday", label: "a time for each weekday, or several in a day" },
      ],
      recommendation: "same-hours",
    });
    it("says each thing once, and how to answer once", () => {
      expect(q.split("`/cupola ").length - 1).toBe(1);
      expect(q.split("Any other comment").length - 1).toBe(1);
      expect(q).toContain("- `same-hours` ✅ recommended — one opening time for every day");
      expect(q).toContain("- `by-weekday` — a time for each weekday, or several in a day");
      expect(q).toContain(
        "> Nothing is waiting for this. If nobody answers, the recommendation is taken.",
      );
      expect(q).toContain("**Options**");
    });
  });
});

describe("failing loudly", () => {
  it("warns, naming the change, when the pull request could not be opened", async () => {
    const r = rig(atG1());
    r.host.openFails = "gh: boom";
    const { warnings } = await sync(r.log, undefined, r.run);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("c1");
    expect(warnings[0]).toContain("gh: boom");
  });

  it("warns, naming the change, when the host could not even be asked", async () => {
    const r = rig(atG1());
    r.host.findChange = async () => {
      throw new Error("gh: unreachable");
    };
    const { warnings } = await sync(r.log, undefined, r.run);
    expect(warnings.join("\n")).toContain("c1");
  });

  it("warns when an open change is left with no pull request", async () => {
    const r = rig(atG1());
    r.host.openChange = async () => {
      throw new Error("gh: boom");
    };
    const { warnings } = await sync(r.log, undefined, r.run);
    expect(warnings.some((w) => w.includes("c1"))).toBe(true);
  });

  it("takes 'a pull request already exists' as success and uses the existing one", async () => {
    const r = rig(atG1());
    const real = r.host.findChange.bind(r.host);
    const open = r.host.openChange.bind(r.host);
    let made = false;
    // It is not there when looked for first, but creating says it exists.
    r.host.findChange = async (b) => (made ? real(b) : undefined);
    r.host.openChange = async (o) => {
      await open(o);
      made = true;
      throw new Error('a pull request for branch "#c1" into branch "main" already exists');
    };
    const { warnings } = await sync(r.log, undefined, r.run);
    expect(warnings).toEqual([]);
    expect(r.host.changes.size).toBe(1);
  });
});
