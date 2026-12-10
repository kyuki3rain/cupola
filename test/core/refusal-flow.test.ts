import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { describeChange, epicTitleOfGate } from "../../src/adapters/github.js";
import { changedSince, inSentence } from "../../src/core/gates.js";
import { forgetRemotes } from "../../src/git.js";
import { createEpic, ev, person, spec } from "./builders.js";
import { commitWork, cupola, EPIC, git, merge, runPhases, S1, world } from "./world.js";

/** What a person is told after a No-Go, and what they are told has changed since. */

beforeEach(() => forgetRemotes());

const gateText = async (w: ReturnType<typeof world>, gate: string) =>
  (await cupola(w, ["status"])).json.open.find((m: { gate?: string }) => m.gate === gate)?.text as
    | string
    | undefined;

describe("epic new --from-file", () => {
  it("keeps the person's words verbatim, quotes and backticks included", async () => {
    const w = world();
    const words = 'make `export` say "CSV" \\ it\'s $HOME\n';
    const file = join(w.base, "words.txt");
    writeFileSync(file, words);
    const made = await cupola(w, [
      "epic",
      "new",
      "csv-export",
      "--file",
      w.epicFile,
      "--from-file",
      file,
    ]);
    expect(made.code, made.err).toBe(0);
    const log = git(w.hub, "log", "--format=%B", "origin/cupola/log").toString();
    expect(log).toContain("work.created");
    const events = git(w.hub, "grep", "-h", "work.created", "origin/cupola/log");
    expect(events).toContain(JSON.stringify('make `export` say "CSV" \\ it\'s $HOME').slice(1, -1));
  });

  it("is an alternative to --from, and is for epic new", async () => {
    const w = world();
    const file = join(w.base, "words.txt");
    writeFileSync(file, "words\n");
    const both = await cupola(w, [
      "epic",
      "new",
      "csv-export",
      "--file",
      w.epicFile,
      "--from",
      "x",
      "--from-file",
      file,
    ]);
    expect(both.code).toBe(1);
    expect(both.out + both.err).toMatch(/alternatives/);
    writeFileSync(file, "\n");
    const empty = await cupola(w, [
      "epic",
      "new",
      "csv-export",
      "--file",
      w.epicFile,
      "--from-file",
      file,
    ]);
    expect(empty.code).toBe(1);
    expect(empty.out + empty.err).toMatch(/empty/);
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    const revise = await cupola(w, [
      "epic",
      "revise",
      "csv-export",
      "--file",
      w.epicFile,
      "--from-file",
      file,
    ]);
    expect(revise.code).toBe(1);
    const note = await cupola(w, [
      "epic",
      "new",
      "other",
      "--file",
      w.epicFile,
      "--note",
      "changed",
    ]);
    expect(note.code).toBe(1);
  });
});

describe("a No-Go at G1", () => {
  it("says how each spec is planned, then what to do, then what changed", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    const first = await gateText(w, "G1");
    expect(first).toContain("Planned as: A user can export a list as CSV: quick path.");
    expect(first).not.toMatch(/light|full(?! design)/);
    expect(first).not.toContain("Changed since the refusal");

    const gate = (await cupola(w, ["status"])).json.turn.persons[0];
    await cupola(w, [
      "choose",
      gate.id,
      "reject",
      "--by",
      "alice",
      "--why",
      "split it in two, then start again.",
    ]);
    const st = await cupola(w, ["status"]);
    const step = st.json.steps.find(
      (s: { skill?: string }) => s.skill === "cupola-epic csv-export",
    );
    expect(step.do).toContain(
      "Rewrite the plan to answer the refusal: split it in two, then start again (",
    );
    expect(step.do).not.toContain("..");

    git(w.hub, "pull", "-q", "origin", "main");
    const full = EPIC.replace("mode: light", "mode: full").replace(
      'title: "A user can export a list as CSV"',
      'title: "A user can export a list as CSV or JSON"',
    );
    writeFileSync(w.epicFile, full);
    const revised = await cupola(w, [
      "epic",
      "revise",
      "csv-export",
      "--file",
      w.epicFile,
      "--note",
      "now a full design, and JSON too",
    ]);
    expect(revised.json).toMatchObject({ reopened: true });
    const text = await gateText(w, "G1");
    expect(text).toContain("(the second attempt; the last was refused:");
    expect(text).toContain(
      "Planned as: A user can export a list as CSV or JSON: full design path.",
    );
    expect(text).toContain("Changed since the refusal: now a full design, and JSON too");
    expect(text).toContain("accept epic csv-export: A user can export a list as CSV or JSON");
  }, 60_000);
});

describe("a No-Go at G2", () => {
  it("says what to redo, and the reopened gate says what the phases since did", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    merge(w, "epic/csv-export", "merge commit");
    await cupola(w, ["sync"]);
    await runPhases(w);
    await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    const gate = (await cupola(w, ["status"])).json.turn.persons[0];
    await cupola(w, [
      "choose",
      gate.id,
      "reject",
      "--by",
      "alice",
      "--why",
      "the header is missing.",
    ]);
    const st = await cupola(w, ["status"]);
    const step = st.json.steps.find((s: { spec?: string }) => s.spec === "api");
    expect(step.do).toMatch(
      /^Redo what was refused: the header is missing; run phase build of api/,
    );

    const next = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    commitWork(next.json.given.worktree, next.json.given.branch, "src/header.txt", "h\n");
    await cupola(w, ["run", "record", "csv-export/api", ...S1], {
      stdin: { outcome: "done", note: "added the header row" },
    });
    await runPhases(w, ["verify", "review"]);
    await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    const text = await gateText(w, "G2");
    expect(text).toContain("Changed since the refusal: added the header row");
  }, 90_000);
});

describe("what is shown", () => {
  const A = spec("w", "a");

  it("takes a reason's full stop out of a sentence, and cuts it short", () => {
    expect(inSentence("do it again.")).toBe("do it again");
    expect(inSentence("really?!  ")).toBe("really");
    expect(inSentence("やり直して。")).toBe("やり直して");
    expect(inSentence("x".repeat(200))).toHaveLength(140);
    expect(inSentence("first line\nsecond")).toBe("first line");
  });

  it("changed-since reads the notes of the finished phases after the last refusal only", () => {
    const events = [
      createEpic("w"),
      ev("phase.finished", A, { phase: "build", outcome: { kind: "done" }, note: "before" }),
      ev("message.opened", A, {
        id: "gate-w-a-g2-1",
        messageKind: "gate",
        text: "G2",
        blocking: true,
        options: [{ key: "reject" }],
        gate: "G2",
      }),
      ev("choice.made", A, { message: "gate-w-a-g2-1", option: "reject", why: "no" }, person("al")),
      ev("phase.finished", A, {
        phase: "verify",
        outcome: { kind: "redo", from: "build" },
        note: "what was wrong",
      }),
      ev("phase.finished", A, { phase: "build", outcome: { kind: "done" }, note: "fixed it" }),
      ev("phase.finished", A, { phase: "verify", outcome: { kind: "done" }, note: "fixed it" }),
      ev("phase.finished", A, { phase: "review", outcome: { kind: "done" } }),
    ];
    expect(changedSince(events, A, "G2")).toBe("fixed it");
    expect(changedSince(events.slice(0, 2), A, "G2")).toBe("");
  });

  it("the pull request of G1 carries the epic's title, which follows a revision of it", () => {
    const text = (title: string, note = "") =>
      `G1: accept epic w: ${title}${note}. Accept it by merging x into main; or answer No-Go (reject) with the reason.\nPlanned as: a: quick path.`;
    expect(epicTitleOfGate(text("Export lists"))).toBe("Export lists");
    expect(
      epicTitleOfGate(
        text("Export lists", ' (the second attempt; the last was refused: "no (really)")'),
      ),
    ).toBe("Export lists");
    expect(epicTitleOfGate("G2: accept a")).toBeUndefined();
    const c = {
      change: "c",
      about: { kind: "work" as const, id: "w" },
      gate: "G1" as const,
      status: "open" as const,
      repo: "r",
      ref: "epic/w",
      head: "h",
    };
    // biome-ignore lint/suspicious/noExplicitAny: a change as the derivation holds it, enough for a title
    const gate = (title: string) => ({ id: "gate-w-g1-1", text: text(title) }) as any;
    // biome-ignore lint/suspicious/noExplicitAny: as above
    const before = describeChange(c as any, "main", gate("Export lists"));
    // biome-ignore lint/suspicious/noExplicitAny: as above
    const after = describeChange(c as any, "main", gate("Export lists and users"));
    expect(before.title).toBe("G1 start: w (Export lists)");
    expect(after.title).toBe("G1 start: w (Export lists and users)");
  });
});
