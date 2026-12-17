import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { forgetRemotes } from "../../src/git.js";
import { main } from "../../src/main.js";
import { commitWork, cupola, EPIC, git, merge, NOTE, runPhases, S1, world } from "./world.js";

/**
 * The whole flow of one epic with one light spec, on a bare origin: the test
 * plays the human and the phase agents (see world.ts), and calls the CLI as
 * the skills do.
 */

beforeEach(() => forgetRemotes());

describe("one epic with one light spec, from its creation to its release", () => {
  for (const style of ["merge commit", "squash", "fast-forward"] as const) {
    it(`goes through G1 and G2 when the human merges by ${style}`, async () => {
      const w = world();

      // The epic is written, and G1 opens.
      const created = await cupola(w, [
        "epic",
        "new",
        "csv-export",
        "--file",
        w.epicFile,
        "--from",
        "a request",
      ]);
      expect(created.code, created.err).toBe(0);
      expect(created.json).toMatchObject({ work: "csv-export", branch: "epic/csv-export" });
      expect(git(w.remote, "rev-parse", "--verify", "refs/heads/epic/csv-export")).toMatch(
        /^[0-9a-f]{40}$/,
      );
      let st = await cupola(w, ["status"]);
      expect(st.json.works["csv-export"].state).toBe("before-g1");
      expect(st.json.turn.persons.map((m: Record<string, string>) => m.gate)).toEqual(["G1"]);
      expect(st.json.steps[0]).toMatchObject({ who: "person", skill: "cupola-run csv-export" });
      // Nothing of the spec starts before G1.
      expect((await cupola(w, ["run", "next", "csv-export"])).json).toMatchObject({
        kind: "waiting",
      });

      // The human merges the epic. Nothing has told Cupola; sync reads it from git.
      merge(w, "epic/csv-export", style);
      const sync = await cupola(w, ["sync"]);
      expect(sync.json.ingested.map((e: Record<string, string>) => e.kind)).toEqual([
        "change.merged",
      ]);
      expect((await cupola(w, ["sync"])).json.ingested).toEqual([]);
      st = await cupola(w, ["status"]);
      expect(st.json.works["csv-export"].state).toBe("running");
      expect(st.json.turn.persons).toEqual([]);
      expect(st.json.steps[0]).toMatchObject({ who: "ai", skill: "cupola-run csv-export" });

      // The session sees the spec; the spec runner gets the phases in the CLI's order.
      expect((await cupola(w, ["run", "next", "csv-export"])).json).toMatchObject({
        kind: "run",
        runnable: ["api"],
      });
      expect(await runPhases(w)).toEqual(["note", "build", "verify", "review"]);

      // Every phase is done: the next ask opens G2, and the run stops at the gate.
      const gate = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
      expect(gate.json).toMatchObject({
        kind: "waiting",
        reason: "gate",
        gate: "G2",
        opened: true,
        branch: "spec/csv-export/api",
      });
      st = await cupola(w, ["status"]);
      expect(st.json.works["csv-export"].state).toBe("running");
      expect(st.json.locks).toEqual({});
      expect(st.json.steps[0]).toMatchObject({ who: "person", spec: "api" });
      // The one spec's G2 is the release, and says so.
      const g2text = st.json.open.find(
        (m: Record<string, string>) => m.id === gate.json.message,
      ).text;
      expect(g2text).toMatch(/merging it is the release/);
      expect(g2text).toMatch(/After you merge: the epic is released\./);
      // Asking again changes nothing and does not open a second gate.
      const again = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
      expect(again.json).toMatchObject({ kind: "waiting", reason: "gate" });
      expect(again.json.opened).toBeUndefined();

      // The human merges the spec: with one spec, that is the release.
      merge(w, "spec/csv-export/api", style);
      expect((await cupola(w, ["sync"])).json.ingested).toHaveLength(1);
      st = await cupola(w, ["status"]);
      expect(st.json.works["csv-export"].state).toBe("done");
      expect(st.json.turn.persons).toEqual([]);
      expect(st.json.rejected).toEqual([]);
      expect((await cupola(w, ["run", "next", "csv-export/api", ...S1])).json).toMatchObject({
        kind: "done",
      });
      expect((await cupola(w, ["run", "next", "csv-export"])).json).toMatchObject({ kind: "done" });

      // Tidying up is the run's finish.
      const specTree = join(w.base, "hub.worktrees", "csv-export--api");
      expect(existsSync(specTree)).toBe(true);
      expect(st.json.steps[0]).toMatchObject({ who: "ai", skill: "cupola-run csv-export" });
      const fin = await cupola(w, ["run", "finish", "csv-export"]);
      expect(fin.json.removed.length).toBeGreaterThanOrEqual(2);
      expect(existsSync(specTree)).toBe(false);
      expect(git(w.hub, "branch", "--list", "spec/*")).toBe("");
      st = await cupola(w, ["status"]);
      // A tidied-up work shows only its state line, no step.
      expect(st.json.steps).toEqual([]);
    }, 60_000);
  }

  it("starts a full spec with the cc-sdd route, and refuses a second epic with the same id", async () => {
    const w = world();
    const full = join(w.base, "full.md");
    writeFileSync(full, EPIC.replace("mode: light", "mode: full"));
    const r = await cupola(w, ["epic", "new", "csv-export", "--file", full]);
    expect(r.code, r.err).toBe(0);
    merge(w, "epic/csv-export", "squash");
    await cupola(w, ["sync"]);
    const next = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(next.json).toMatchObject({
      kind: "phase",
      phase: "acceptance",
      skill: "cupola-phase-spec",
    });
    expect(next.json.phases).toEqual([
      "acceptance",
      "model",
      "design",
      "impl",
      "mutation",
      "doc",
      "review",
      "e2e",
    ]);
    const again = await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    expect(again.code).toBe(1);
    expect(again.out + again.err).toMatch(/exists/);
  });

  it("answers G1 with No-Go: the draft is rewritten and G1 opens again", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    // While G1 is open, a rewrite is one more commit on the same change.
    const same = await cupola(w, ["epic", "revise", "csv-export", "--file", w.epicFile]);
    expect(same.json).toMatchObject({ reopened: false });

    const gate = (await cupola(w, ["status"])).json.turn.persons[0];
    const no = await cupola(w, [
      "choose",
      gate.id,
      "reject",
      "--by",
      "alice",
      "--why",
      "the goals are not checkable",
    ]);
    expect(no.code, no.err).toBe(0);
    let st = await cupola(w, ["status"]);
    expect(st.json.turn.persons).toEqual([]);
    expect(st.json.works["csv-export"].state).toBe("before-g1");
    expect(st.json.steps[0]).toMatchObject({ who: "ai", skill: "cupola-epic csv-export" });

    git(w.hub, "pull", "-q", "origin", "main");
    const revised = await cupola(w, ["epic", "revise", "csv-export", "--file", w.epicFile]);
    expect(revised.json).toMatchObject({ reopened: true });
    st = await cupola(w, ["status"]);
    expect(st.json.turn.persons.map((m: Record<string, string>) => m.gate)).toEqual(["G1"]);
    // The first round's change is closed; only the new one counts.
    const changes = Object.values<Record<string, string>>(st.json.changes);
    expect(changes.map((c) => c.status).sort()).toEqual(["closed", "open"]);

    merge(w, "epic/csv-export", "squash");
    await cupola(w, ["sync"]);
    expect((await cupola(w, ["status"])).json.works["csv-export"].state).toBe("running");
  }, 60_000);

  it("answers G2 with No-Go: the spec goes back to build, and a new round opens the gate again", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    merge(w, "epic/csv-export", "merge commit");
    await cupola(w, ["sync"]);
    await runPhases(w);
    await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    const gate = (await cupola(w, ["status"])).json.turn.persons[0];
    expect(gate.gate).toBe("G2");

    await cupola(w, [
      "choose",
      gate.id,
      "reject",
      "--by",
      "alice",
      "--why",
      "the header is missing",
    ]);
    let st = await cupola(w, ["status"]);
    expect(st.json.works["csv-export"].state).toBe("running");
    expect(st.json.turn.persons).toEqual([]);

    // The redo starts at build, not at the note, and is given the reason.
    const next = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(next.json).toMatchObject({ kind: "phase", phase: "build" });
    expect(next.json.given.redoReason).toBe("the header is missing");
    commitWork(next.json.given.worktree, next.json.given.branch, "src/header.txt", "h\n");
    await cupola(w, ["run", "record", "csv-export/api", ...S1], { stdin: { outcome: "done" } });
    expect(await runPhases(w, ["verify", "review"])).toEqual(["verify", "review"]);
    const reopened = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(reopened.json).toMatchObject({ kind: "waiting", reason: "gate", opened: true });
    st = await cupola(w, ["status"]);
    expect(
      Object.values<Record<string, string>>(st.json.changes)
        .filter((c) => c.gate === "G2")
        .map((c) => c.status)
        .sort(),
    ).toEqual(["closed", "open"]);

    merge(w, "spec/csv-export/api", "squash");
    await cupola(w, ["sync"]);
    expect((await cupola(w, ["status"])).json.works["csv-export"].state).toBe("done");
  }, 90_000);

  it("what a person decided stands through redos: the phases are given the answers and the refusals", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    // A question the AI settled by its recommendation, which alice answers differently.
    const asked = await cupola(w, ["ask", "work:csv-export", "--kind", "question"], {
      stdin: {
        text: "Where is the file kept?",
        options: [{ key: "cwd" }, { key: "home" }],
        recommendation: "cwd",
      },
    });
    expect(asked.code, asked.err).toBe(0);
    expect(
      (
        await cupola(w, [
          "choose",
          asked.json.message,
          "home",
          "--by",
          "alice",
          "--why",
          "many dirs",
        ])
      ).code,
    ).toBe(0);
    merge(w, "epic/csv-export", "merge commit");
    await cupola(w, ["sync"]);
    const first = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(first.json.given.decided).toEqual([
      { question: "Where is the file kept?", chose: "home", departed: true, why: "many dirs" },
    ]);
    expect(first.json.given.refused).toBeUndefined();
    commitWork(first.json.given.worktree, first.json.given.branch, first.json.given.note, NOTE);
    await cupola(w, ["run", "record", "csv-export/api", ...S1], { stdin: { outcome: "done" } });
    expect(await runPhases(w, ["build", "verify", "review"])).toEqual([
      "build",
      "verify",
      "review",
    ]);
    await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    const gate = (await cupola(w, ["status"])).json.turn.persons[0];
    await cupola(w, ["choose", gate.id, "reject", "--by", "alice", "--why", "not in my home"]);

    // The refusal goes back to build; a later redo (the review's) replaces the redo reason, not the decisions.
    const build = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(build.json.given.refused).toEqual([expect.objectContaining({ why: "not in my home" })]);
    commitWork(build.json.given.worktree, build.json.given.branch, "src/h.txt", "h\n");
    await cupola(w, ["run", "record", "csv-export/api", ...S1], { stdin: { outcome: "done" } });
    await runPhases(w, ["verify"]);
    await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    await cupola(w, ["run", "record", "csv-export/api", ...S1], {
      stdin: { outcome: "redo", from: "note", note: "the reviewer's words" },
    });
    const note = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(note.json.given.redoReason).toBe("the reviewer's words");
    expect(note.json.given.refused).toEqual([expect.objectContaining({ why: "not in my home" })]);
    expect(note.json.given.decided).toHaveLength(1);
  }, 90_000);

  it("a redo sends the spec back to the phase it names", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    merge(w, "epic/csv-export", "squash");
    await cupola(w, ["sync"]);
    await runPhases(w, ["note", "build", "verify"]);
    // Review asks for the design to be redone.
    const review = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(review.json.phase).toBe("review");
    const rec = await cupola(w, ["run", "record", "csv-export/api", ...S1], {
      stdin: { outcome: "redo", from: "note", note: "the note misses the empty list" },
    });
    expect(rec.json.next).toMatchObject({ kind: "phase", phase: "note" });
    const again = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(again.json).toMatchObject({ phase: "note" });
    expect(again.json.given.redoReason).toBe("the note misses the empty list");
    // A redo to a phase that has not been reached is refused.
    const bad = await cupola(w, ["run", "record", "csv-export/api", ...S1], {
      stdin: { outcome: "redo", from: "review" },
    });
    expect(bad.code).toBe(1);
  }, 60_000);

  it("a finished phase is recorded only once its work is committed and pushed", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    merge(w, "epic/csv-export", "squash");
    await cupola(w, ["sync"]);
    await runPhases(w, ["note"]);
    const build = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    const { worktree, branch } = build.json.given;
    const record = () =>
      cupola(w, ["run", "record", "csv-export/api", ...S1], { stdin: { outcome: "done" } });

    // A committed file changed and left: refused, naming that file.
    const note = build.json.given.note as string;
    writeFileSync(join(worktree, note), "# changed\n");
    const changed = await record();
    expect(changed.code).toBe(1);
    expect(changed.out).toContain(`e.g. ${note}): commit and push`);
    git(worktree, "checkout", "--", note);
    // Left uncommitted: refused, saying what to do.
    writeFileSync(join(worktree, "export.txt"), "csv\n");
    const dirty = await record();
    expect(dirty.code).toBe(1);
    expect(dirty.out).toMatch(/uncommitted changes .*export\.txt.*commit and push/);
    // Committed but not pushed: refused too.
    git(worktree, "add", "-A");
    git(worktree, "commit", "-qm", "export");
    const unpushed = await record();
    expect(unpushed.code).toBe(1);
    expect(unpushed.out).toMatch(/1 commit\(s\) origin does not have: push them/);
    // Pushed: recorded, and nothing was recorded before.
    git(worktree, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
    const ok = await record();
    expect(ok.code, ok.err).toBe(0);
    expect(ok.json.next).toMatchObject({ kind: "phase", phase: "verify" });
  }, 60_000);

  it("a note's How to try is recorded only once it is fit to show a person", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    merge(w, "epic/csv-export", "squash");
    await cupola(w, ["sync"]);
    const note = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(note.json.phase).toBe("note");
    const { worktree, branch } = note.json.given;
    const write = (text: string) => commitWork(worktree, branch, note.json.given.note, text);
    const record = () =>
      cupola(w, ["run", "record", "csv-export/api", ...S1], { stdin: { outcome: "done" } });

    write("# note\n\nThe design.\n");
    const missing = await record();
    expect(missing.code).toBe(1);
    expect(missing.out).toMatch(/no `## How to try` section.*record the outcome again/);
    write("# note\n\n## How to try\n\nRun the export for E1 of csv-export and check $?.\n");
    const shown = await record();
    expect(shown.code).toBe(1);
    expect(shown.out).toMatch(/no command to copy/);
    expect(shown.out).toMatch(/exit code with `\$\?`/);
    expect(shown.out).toMatch(/internal IDs \(E1, csv-export\)/);
    expect(shown.out).toMatch(/no part for the person judging/);
    write(NOTE.replace("The version is shown.", "The version of csv-export is shown (E1)."));
    const layer = await record();
    expect(layer.code).toBe(1);
    expect(layer.out).toMatch(/part for the person judging names internal IDs \(E1, csv-export\)/);
    write(NOTE);
    const ok = await record();
    expect(ok.code, ok.err).toBe(0);
    expect(ok.json.next).toMatchObject({ kind: "phase", phase: "build" });
  }, 60_000);

  it("a blocked phase opens a blocking message, and waits for a person's fix", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    merge(w, "epic/csv-export", "squash");
    await cupola(w, ["sync"]);
    await runPhases(w, ["note"]);
    const build = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(build.json.phase).toBe("build");

    const rec = await cupola(w, ["run", "record", "csv-export/api", ...S1], {
      stdin: { outcome: "blocked", note: "the test database is down" },
    });
    expect(rec.json).toMatchObject({
      outcome: "blocked",
      next: { kind: "waiting", reason: "blocked" },
    });
    const st = await cupola(w, ["status"]);
    expect(st.json.turn.persons.map((m: Record<string, string>) => m.messageKind)).toEqual([
      "blocked",
    ]);
    expect(st.json.turn.persons[0].text).toMatch(/test database is down/);
    expect(st.json.locks).toEqual({});
    expect(st.json.steps[0]).toMatchObject({ who: "person", skill: "cupola-run csv-export" });
    // Nothing runs while it is open.
    expect((await cupola(w, ["run", "next", "csv-export/api", ...S1])).json).toMatchObject({
      kind: "waiting",
      reason: "blocked",
    });

    // wait: not yet, then once a person has fixed it.
    const message = rec.json.message;
    const waiting = await cupola(w, [
      "wait",
      "--until",
      "no-open-blocking:spec:csv-export/api",
      "--timeout",
      "1",
    ]);
    expect(waiting.code).toBe(2);
    const fixed = await cupola(w, ["choose", message, "fixed", "--by", "alice"]);
    expect(fixed.code, fixed.err).toBe(0);
    const held = await cupola(w, [
      "wait",
      "--until",
      "no-open-blocking:spec:csv-export/api",
      "--timeout",
      "1",
    ]);
    expect(held.code).toBe(0);

    // The same phase runs again.
    expect((await cupola(w, ["run", "next", "csv-export/api", ...S1])).json).toMatchObject({
      kind: "phase",
      phase: "build",
    });
  }, 60_000);

  it("the right to run a spec is exclusive, and a waiter that gives up leaves the queue", async () => {
    const w = world();
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    merge(w, "epic/csv-export", "squash");
    await cupola(w, ["sync"]);

    const first = await cupola(w, ["run", "next", "csv-export/api", "--session", "s1"]);
    expect(first.json.phase).toBe("note");
    // A second runner is told who holds it, and does not start the phase.
    const second = await cupola(w, [
      "run",
      "next",
      "csv-export/api",
      "--session",
      "s2",
      "--timeout",
      "1",
    ]);
    expect(second.json).toMatchObject({ kind: "waiting", reason: "lock", holder: "s1" });
    let st = await cupola(w, ["status"]);
    expect(st.json.locks["run:csv-export/api"].holder.by.session).toBe("s1");
    expect(st.json.locks["run:csv-export/api"].waiting).toEqual([]);
    // Only the session that runs a phase records its outcome.
    const stolen = await cupola(w, ["run", "record", "csv-export/api", "--session", "s2"], {
      stdin: { outcome: "done" },
    });
    expect(stolen.code).toBe(1);

    // The same session asking again keeps its right instead of queueing behind itself.
    expect((await cupola(w, ["run", "next", "csv-export/api", "--session", "s1"])).json.phase).toBe(
      "note",
    );
    st = await cupola(w, ["status"]);
    expect(Object.keys(st.json.locks)).toEqual(["run:csv-export/api"]);
    expect(st.json.locks["run:csv-export/api"].waiting).toEqual([]);

    // A person takes over from a session that is gone, giving a reason; then s2 runs.
    const noReason = await cupola(w, ["run", "release", "csv-export/api"]);
    expect(noReason.code).toBe(1);
    const released = await cupola(w, [
      "run",
      "release",
      "csv-export/api",
      "--reason",
      "s1's session ended",
    ]);
    expect(released.json.released).toHaveLength(1);
    const third = await cupola(w, ["run", "next", "csv-export/api", "--session", "s2"]);
    expect(third.json).toMatchObject({ kind: "phase", phase: "note" });
    expect((await cupola(w, ["status"])).json.locks["run:csv-export/api"].holder.by.session).toBe(
      "s2",
    );
  }, 60_000);

  it("a run asks for a session", async () => {
    const w = world();
    const r = await cupola(w, ["run", "next", "csv-export/api"]);
    expect(r.code).toBe(1);
    expect(r.out + r.err).toMatch(/--session/);
  });

  it("prints the template, and the next step in words", async () => {
    const w = world();
    const lines: string[] = [];
    const say = (argv: string[]) =>
      main([...argv], {
        out: (l) => lines.push(l),
        err: () => {},
        cwd: w.hub,
        env: {},
      });
    expect(await say(["epic", "template"])).toBe(0);
    expect(lines.join("\n")).toContain("kind: epic");
    lines.length = 0;
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    expect(await say(["status"])).toBe(0);
    expect(lines.join("\n")).toMatch(
      /step \(person, csv-export\): Review epic csv-export on branch epic\/csv-export .* cupola-run csv-export/,
    );
    // A question the AI could not settle stays open without blocking.
    const q = await cupola(w, ["append"], {
      stdin: {
        kind: "message.opened",
        about: { kind: "work", id: "csv-export" },
        messageKind: "question",
        text: "Which format for dates?",
        blocking: false,
        options: [{ key: "iso" }, { key: "local" }],
        recommendation: "iso",
      },
    });
    expect(q.code, q.err).toBe(0);
    const st = await cupola(w, ["status"]);
    expect(st.json.turn.nonBlocking.map((m: Record<string, string>) => m.messageKind)).toEqual([
      "question",
    ]);
    expect(st.json.turn.persons).toHaveLength(1);
  }, 60_000);
});
