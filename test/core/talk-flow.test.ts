import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { forgetRemotes } from "../../src/git.js";
import { commitWork, cupola, EPIC, git, merge, S1, type World, world } from "./world.js";

/**
 * Talk and hold on a bare origin: words are recorded and moved nothing; the AI's reading is
 * shown back; only the person's confirmation holds; the hold question is answered with go on,
 * rethink, or stop. The test plays the person (`alice`) and the AI (the skill `cupola-talk`).
 */

beforeEach(() => forgetRemotes());

const REVISED = (epic: string) =>
  epic.replace("A user can export a list as CSV", "A user can export a list as CSV, with a header");

async function started(w: World) {
  expect((await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile])).code).toBe(0);
  // A merge commit: the revision after a rethink is merged on top of it.
  merge(w, "epic/csv-export", "merge commit");
  await cupola(w, ["sync"]);
}

/** alice says "wait"; the AI shows it back as a hold; alice confirms. Returns the confirmation's id. */
async function holdByWords(w: World) {
  const said = await cupola(w, [
    "say",
    "work:csv-export",
    "--by",
    "alice",
    "--text",
    "wait, let me think about this",
  ]);
  expect(said.code, said.err).toBe(0);
  let st = await cupola(w, ["status"]);
  // Words are kept and move nothing: the work still runs, and the AI's turn is to read them.
  expect(st.json.works["csv-export"].state).toBe("running");
  expect(st.json.uninterpreted.map((x: { id: string }) => x.id)).toEqual([said.json.id]);
  expect(st.json.turn.next).toMatchObject({ kind: "ai", step: "talk" });

  const shown = await cupola(w, ["interpret", said.json.id], {
    stdin: {
      reading: "hold",
      text: "Recorded as a hold on csv-export; the run stops at the next phase boundary.",
    },
  });
  expect(shown.code, shown.err).toBe(0);
  st = await cupola(w, ["status", "--by", "alice"]);
  expect(st.json.works["csv-export"].state).toBe("running");
  expect(st.json.uninterpreted).toEqual([]);
  expect(st.json.turn.next).toMatchObject({ kind: "person", message: { id: shown.json.message } });
  const confirmed = await cupola(w, ["choose", shown.json.message, "confirm", "--by", "alice"]);
  expect(confirmed.code, confirmed.err).toBe(0);
  expect((await cupola(w, ["status"])).json.works["csv-export"].state).toBe("held");
}

async function askHoldQuestion(w: World, recommendation?: string) {
  const st = await cupola(w, ["status"]);
  expect(st.json.turn.next).toMatchObject({ kind: "ai", step: "hold-question", heldBy: "alice" });
  const asked = await cupola(w, ["ask", "work:csv-export", "--kind", "hold-question"], {
    stdin: recommendation ? { recommendation } : {},
  });
  expect(asked.code, asked.err).toBe(0);
  expect(asked.json.to).toBe("alice");
  return asked.json.message as string;
}

describe("hold, the hold question, and what follows", () => {
  it("holds at the phase boundary, rethinks through G1 keeping the spec's work, and goes on", async () => {
    const w = world();
    await started(w);

    // A phase is in flight when alice says wait: it finishes and is recorded normally.
    const note = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    commitWork(note.json.given.worktree, note.json.given.branch, note.json.given.note, "# note\n");
    expect(note.json.phase).toBe("note");
    await holdByWords(w);
    // While the confirmation was open the run was blocked; held, it stops at the boundary.
    const rec = await cupola(w, ["run", "record", "csv-export/api", ...S1], {
      stdin: { outcome: "done", note: "note done" },
    });
    expect(rec.code, rec.err).toBe(0);
    expect(rec.json.next).toMatchObject({ kind: "waiting", reason: "held" });
    expect((await cupola(w, ["run", "next", "csv-export/api", ...S1])).json).toMatchObject({
      kind: "waiting",
      reason: "held",
    });
    expect((await cupola(w, ["status"])).json.locks).toEqual({});
    expect(
      (await cupola(w, ["wait", "--until", "state:work:csv-export=held", "--timeout", "1"])).code,
    ).toBe(0);

    // The hold question goes to alice. Stopping takes a reason; departing from the recommendation does too.
    const question = await askHoldQuestion(w, "rethink");
    const bare = await cupola(w, ["choose", question, "go-on", "--by", "alice"]);
    expect(bare.code).toBe(1);
    expect(bare.out + bare.err).toMatch(/departing from the recommendation/);
    const rethink = await cupola(w, ["choose", question, "rethink", "--by", "alice"]);
    expect(rethink.code, rethink.err).toBe(0);
    let st = await cupola(w, ["status"]);
    expect(st.json.works["csv-export"]).toMatchObject({ state: "before-g1", rethinking: true });
    expect(st.json.steps[0]).toMatchObject({ who: "ai", skill: "cupola-epic csv-export" });

    // The AI rewrites the epic, deciding the spec: every spec needs a decision, and a drop needs the spec out of the document.
    writeFileSync(w.epicFile, REVISED(EPIC));
    const missing = await cupola(w, ["epic", "revise", "csv-export", "--file", w.epicFile]);
    expect(missing.out + missing.err).toMatch(/what happens to spec api/);
    const dropped = await cupola(w, [
      "epic",
      "revise",
      "csv-export",
      "--file",
      w.epicFile,
      "--spec",
      "api=drop",
    ]);
    expect(dropped.out + dropped.err).toMatch(/spec api is dropped but still in the revised epic/);
    git(w.hub, "pull", "-q", "origin", "main");
    const revised = await cupola(w, [
      "epic",
      "revise",
      "csv-export",
      "--file",
      w.epicFile,
      "--spec",
      "api=keep",
    ]);
    expect(revised.json, revised.err).toMatchObject({ reopened: true });
    st = await cupola(w, ["status"]);
    expect(st.json.turn.persons.map((m: { gate: string }) => m.gate)).toEqual(["G1"]);
    expect((await cupola(w, ["run", "next", "csv-export"])).json).toMatchObject({
      kind: "waiting",
    });

    // G1 again: merged, the spec resumes after the phase it had done (kept).
    merge(w, "epic/csv-export", "merge commit");
    await cupola(w, ["sync"]);
    st = await cupola(w, ["status"]);
    expect(st.json.works["csv-export"].state).toBe("running");
    expect(st.json.rejected).toEqual([]);
    expect((await cupola(w, ["run", "next", "csv-export/api", ...S1])).json).toMatchObject({
      kind: "phase",
      phase: "build",
    });
    await cupola(w, ["run", "record", "csv-export/api", ...S1], { stdin: { outcome: "done" } });

    // A second hold, answered go on: the work returns to running, and the person runs cupola-run.
    await holdByWords(w);
    const again = await askHoldQuestion(w);
    expect((await cupola(w, ["choose", again, "go-on", "--by", "alice"])).code).toBe(0);
    st = await cupola(w, ["status"]);
    expect(st.json.works["csv-export"].state).toBe("running");
    expect(st.json.steps[0]).toMatchObject({ who: "ai", skill: "cupola-run csv-export" });
    expect((await cupola(w, ["run", "next", "csv-export/api", ...S1])).json).toMatchObject({
      kind: "phase",
      phase: "verify",
    });
  }, 120_000);

  it("redoes the spec on a rethink, and stop ends the work, releases its lock and cleans up", async () => {
    const w = world();
    await started(w);
    const note = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    commitWork(note.json.given.worktree, note.json.given.branch, note.json.given.note, "# note\n");
    await cupola(w, ["run", "record", "csv-export/api", ...S1], { stdin: { outcome: "done" } });

    await holdByWords(w);
    const q = await askHoldQuestion(w);
    await cupola(w, ["choose", q, "rethink", "--by", "alice"]);
    writeFileSync(w.epicFile, REVISED(EPIC));
    git(w.hub, "pull", "-q", "origin", "main");
    const revised = await cupola(w, [
      "epic",
      "revise",
      "csv-export",
      "--file",
      w.epicFile,
      "--spec",
      "api=redo",
    ]);
    expect(revised.code, revised.err).toBe(0);
    merge(w, "epic/csv-export", "merge commit");
    await cupola(w, ["sync"]);
    // Redone: the note is run again, with the reason.
    const again = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(again.json).toMatchObject({ kind: "phase", phase: "note" });
    expect(again.json.given.redoReason).toMatch(/rethought/);

    // alice holds again, and stops with a reason.
    await holdByWords(w);
    const stop = await askHoldQuestion(w);
    const noReason = await cupola(w, ["choose", stop, "stop", "--by", "alice"]);
    expect(noReason.code).toBe(1);
    expect(noReason.out + noReason.err).toMatch(/stopping takes a reason/);
    expect((await cupola(w, ["status"])).json.works["csv-export"].state).toBe("held");
    const stopped = await cupola(w, [
      "choose",
      stop,
      "stop",
      "--by",
      "alice",
      "--why",
      "no longer needed",
    ]);
    expect(stopped.code, stopped.err).toBe(0);
    let st = await cupola(w, ["status"]);
    expect(st.json.works["csv-export"]).toMatchObject({
      state: "stopped",
      stopReason: "no longer needed",
    });
    expect(st.json.turn.persons).toEqual([]);
    // The spec's lock is still held by the run that was in flight; the epic's worktrees still exist.
    expect(st.json.steps[0]).toMatchObject({ who: "ai", skill: "cupola-run csv-export" });
    const tree = join(w.base, "hub.worktrees", "csv-export--api");
    expect(existsSync(tree)).toBe(true);
    const fin = await cupola(w, ["run", "finish", "csv-export"]);
    expect(fin.code, fin.err).toBe(0);
    expect(existsSync(tree)).toBe(false);
    expect(git(w.hub, "branch", "--list", "spec/*", "epic/*")).toBe("");
    st = await cupola(w, ["status"]);
    expect(st.json.locks).toEqual({});
    expect(st.json.steps).toEqual([]);
    expect((await cupola(w, ["run", "next", "csv-export/api", ...S1])).json).toMatchObject({
      kind: "waiting",
      reason: "stopped",
    });
  }, 120_000);

  it("takes a change closed by hand as a hold by whoever closed it", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    const closed = await cupola(w, ["change", "closed", "change-csv-export-g1-1", "--by", "bob"]);
    expect(closed.code, closed.err).toBe(0);
    let st = await cupola(w, ["status"]);
    expect(st.json.works["csv-export"]).toMatchObject({
      state: "held",
      heldBy: "bob",
      heldFrom: "before-g1",
    });
    expect(st.json.turn.next).toMatchObject({ kind: "ai", step: "hold-question", heldBy: "bob" });
    const asked = await cupola(w, ["ask", "work:csv-export", "--kind", "hold-question"], {
      stdin: {},
    });
    expect(asked.json.to).toBe("bob");
    expect((await cupola(w, ["choose", asked.json.message, "go-on", "--by", "bob"])).code).toBe(0);
    // Back to before G1, with nothing open to accept: G1 opens again.
    st = await cupola(w, ["status"]);
    expect(st.json.works["csv-export"].state).toBe("before-g1");
    expect(st.json.steps[0]).toMatchObject({ who: "ai", skill: "cupola-epic csv-export" });
    const reopened = await cupola(w, ["epic", "revise", "csv-export", "--file", w.epicFile]);
    expect(reopened.json).toMatchObject({ reopened: true });
    expect(
      (await cupola(w, ["status"])).json.turn.persons.map((m: { gate: string }) => m.gate),
    ).toEqual(["G1"]);
  }, 60_000);

  it("follows up a No-Go that gave no reason with its author, and counts only trusted words", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    const gate = (await cupola(w, ["status"])).json.turn.persons[0].id;
    expect((await cupola(w, ["choose", gate, "reject", "--by", "alice"])).code).toBe(0);
    let st = await cupola(w, ["status"]);
    expect(st.json.turn.next).toMatchObject({ kind: "ai", step: "no-go-follow-up" });
    expect(st.json.steps[0]).toMatchObject({ who: "ai", skill: "cupola-talk" });
    const asked = await cupola(w, ["ask", "work:csv-export", "--kind", "no-go-follow-up"], {
      stdin: { follows: gate },
    });
    expect(asked.code, asked.err).toBe(0);
    expect(asked.json).toMatchObject({ blocking: true, to: "alice" });
    st = await cupola(w, ["status", "--by", "alice"]);
    expect(st.json.turn.next).toMatchObject({
      kind: "person",
      message: { id: asked.json.message },
    });
    expect(
      (
        await cupola(w, [
          "choose",
          asked.json.message,
          "rewrite",
          "--by",
          "alice",
          "--why",
          "the goals are not checkable",
        ])
      ).code,
    ).toBe(0);
    st = await cupola(w, ["status"]);
    expect(st.json.turn.persons).toEqual([]);
    expect(st.json.steps[0]).toMatchObject({ who: "ai", skill: "cupola-epic csv-export" });

    // Whose words count: the environment overrides the configuration's trusted logins.
    const trusted = { CUPOLA_TRUSTED: "alice" };
    const said = await cupola(
      w,
      ["say", "work:csv-export", "--by", "mallory", "--text", "stop it"],
      { env: trusted },
    );
    expect(said.json.trusted).toBe(false);
    expect((await cupola(w, ["status"], { env: trusted })).json.uninterpreted).toEqual([]);
  }, 60_000);
});
