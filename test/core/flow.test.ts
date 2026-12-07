import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { CORE_GROUP } from "../../src/core/cli.js";
import { forgetRemotes } from "../../src/git.js";
import { main } from "../../src/main.js";

/**
 * The whole flow of one epic with one light spec, on a bare origin: the test
 * plays the human (who merges, by whatever means) and the phase agents (who
 * commit and push, then say how the phase went), and calls the CLI as the
 * skills do.
 */

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const EPIC = `---
kind: epic
method: 1
id: csv-export
title: "A user can export a list as CSV"
specs:
  - id: api
    component: api
    mode: light
    delivery: deploy
---

# A user can export a list as CSV

## Goals

### E1 The export has a header row
- verify: npm test
`;

function world() {
  const base = mkdtempSync(join(tmpdir(), "cupola-flow-"));
  const remote = join(base, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const clone = (name: string) => {
    const dir = join(base, name);
    execFileSync("git", ["clone", "-q", remote, dir], { stdio: "ignore" });
    git(dir, "config", "user.email", "t@example.test");
    git(dir, "config", "user.name", "t");
    return dir;
  };
  const human = clone("human");
  writeFileSync(join(human, "README.md"), "hello\n");
  git(human, "add", "-A");
  git(human, "commit", "-qm", "init");
  git(human, "push", "-q", "origin", "HEAD:main");
  const hub = clone("hub");
  const epicFile = join(base, "epic.md");
  writeFileSync(epicFile, EPIC);
  return { base, remote, human, hub, epicFile };
}
type World = ReturnType<typeof world>;

async function cupola(
  w: World,
  argv: string[],
  opts: { stdin?: unknown; env?: NodeJS.ProcessEnv } = {},
) {
  forgetRemotes();
  const out: string[] = [];
  const err: string[] = [];
  const code = await main([CORE_GROUP, ...argv, "--json"], {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    cwd: w.hub,
    env: opts.env ?? {},
    sleep: async () => {},
    ...(opts.stdin === undefined ? {} : { stdin: async () => JSON.stringify(opts.stdin) }),
  });
  const text = out.join("\n");
  // biome-ignore lint/suspicious/noExplicitAny: the test reads whatever JSON the CLI printed
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { code, json, out: text, err: err.join("\n") };
}

type MergeStyle = "merge commit" | "squash" | "fast-forward";

/** The human merges a branch into main, in the way they have, and pushes. */
function merge(w: World, branch: string, style: MergeStyle) {
  git(w.human, "checkout", "-q", "main");
  git(w.human, "pull", "-q", "--ff-only", "origin", "main");
  git(w.human, "fetch", "-q", "origin", branch);
  if (style === "merge commit")
    git(w.human, "merge", "-q", "--no-ff", "-m", `merge ${branch}`, "FETCH_HEAD");
  else if (style === "fast-forward") git(w.human, "merge", "-q", "--ff-only", "FETCH_HEAD");
  else {
    git(w.human, "merge", "-q", "--squash", "FETCH_HEAD");
    git(w.human, "commit", "-qm", `${branch} (#1)`);
  }
  git(w.human, "push", "-q", "origin", "HEAD:main");
}

/** A phase agent's work: a file committed and pushed from the spec's worktree. */
function work(worktree: string, branch: string, file: string, text: string) {
  mkdirSync(dirname(join(worktree, file)), { recursive: true });
  writeFileSync(join(worktree, file), text);
  git(worktree, "add", "-A");
  git(worktree, "commit", "-qm", `work on ${file}`);
  git(worktree, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
}

const S1 = ["--session", "s1"];

/** Runs the four light phases as the spec runner and its fresh agents do; returns the phases in the order given. */
async function runPhases(w: World, phases: string[] = ["note", "build", "verify", "review"]) {
  const seen: string[] = [];
  for (let i = 0; i < phases.length; i++) {
    const next = await cupola(w, ["run", "next", "csv-export/api", ...S1]);
    expect(next.json.kind, next.out).toBe("phase");
    seen.push(next.json.phase);
    const { worktree, branch, note } = next.json.given;
    if (next.json.phase === "note") work(worktree, branch, note, "# note\n");
    if (next.json.phase === "build") work(worktree, branch, "src/export.txt", "csv\n");
    const rec = await cupola(w, ["run", "record", "csv-export/api", ...S1], {
      stdin: { outcome: "done", note: `${next.json.phase} done` },
    });
    expect(rec.code, rec.err).toBe(0);
  }
  return seen;
}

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
      expect(st.json.steps[0]).toMatchObject({ who: "none" });
    }, 60_000);
  }

  it("refuses an epic the first version does not run, and a second one with the same id", async () => {
    const w = world();
    const full = join(w.base, "full.md");
    writeFileSync(full, EPIC.replace("mode: light", "mode: full"));
    const r = await cupola(w, ["epic", "new", "csv-export", "--file", full]);
    expect(r.code).toBe(1);
    expect(r.out + r.err).toMatch(/only light specs/);
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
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
    work(next.json.given.worktree, next.json.given.branch, "src/header.txt", "h\n");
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
      main([CORE_GROUP, ...argv], {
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
