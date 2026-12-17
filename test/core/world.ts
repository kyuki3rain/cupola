import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import { forgetRemotes } from "../../src/git.js";
import type { Io } from "../../src/io.js";
import { main } from "../../src/main.js";

/**
 * A bare origin, a human's clone, and the hub the CLI is run in: shared by the tests that play
 * the human (who merges, by whatever means) and the phase agents (who commit and push, then
 * say how the phase went), calling the CLI as the skills do.
 */

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export const EPIC = `---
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

export function world() {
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
export type World = ReturnType<typeof world>;

export async function cupola(
  w: World,
  argv: string[],
  opts: { stdin?: unknown; env?: NodeJS.ProcessEnv; io?: Partial<Io> } = {},
) {
  forgetRemotes();
  const out: string[] = [];
  const err: string[] = [];
  const code = await main([...argv, "--json"], {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    cwd: w.hub,
    env: opts.env ?? {},
    sleep: async () => {},
    ...opts.io,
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

export type MergeStyle = "merge commit" | "squash" | "fast-forward";

/** A human's clone merges a branch into another (`main` by default), in the way they have, and pushes. */
export function mergeIn(dir: string, branch: string, style: MergeStyle, into = "main") {
  git(dir, "fetch", "-q", "origin", into);
  git(dir, "checkout", "-q", "-B", into, `origin/${into}`);
  git(dir, "fetch", "-q", "origin", branch);
  if (style === "merge commit")
    git(dir, "merge", "-q", "--no-ff", "-m", `merge ${branch}`, "FETCH_HEAD");
  else if (style === "fast-forward") git(dir, "merge", "-q", "--ff-only", "FETCH_HEAD");
  else {
    git(dir, "merge", "-q", "--squash", "FETCH_HEAD");
    git(dir, "commit", "-qm", `${branch} (#1)`);
  }
  git(dir, "push", "-q", "origin", `HEAD:${into}`);
}

/** The human merges a branch into main, in the way they have, and pushes. */
export function merge(w: World, branch: string, style: MergeStyle, into = "main") {
  mergeIn(w.human, branch, style, into);
}

/** A phase agent's work: a file committed and pushed from the spec's worktree. */
export function commitWork(worktree: string, branch: string, file: string, text: string) {
  mkdirSync(dirname(join(worktree, file)), { recursive: true });
  writeFileSync(join(worktree, file), text);
  git(worktree, "add", "-A");
  git(worktree, "commit", "-qm", `work on ${file}`);
  git(worktree, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
}

export const S1 = ["--session", "s1"];

/** A note as a phase writes it: its part for the person judging and its "How to try" are what `run record` checks. */
export const NOTE =
  "## What changes\n\nThe version is shown.\n\n<!-- precise layer -->\n\n# note\n\n## How to try\n\n1. run: `cupola --version` -> you see: the version.\n";

/** Runs the four light phases as the spec runner and its fresh agents do; returns the phases in the order given. */
export async function runPhases(
  w: World,
  phases: string[] = ["note", "build", "verify", "review"],
  target = "csv-export/api",
  files: Record<string, string> = { "src/export.txt": "csv\n" },
  /** What a phase says when it is not simply done (a full spec's design may skip e2e). */
  outcomes: Record<string, unknown> = {},
) {
  const seen: string[] = [];
  for (let i = 0; i < phases.length; i++) {
    const next = await cupola(w, ["run", "next", target, ...S1]);
    expect(next.json.kind, next.out).toBe("phase");
    seen.push(next.json.phase);
    const { worktree, branch, note } = next.json.given;
    if (next.json.phase === "note") commitWork(worktree, branch, note, NOTE);
    if (next.json.phase === "impl")
      commitWork(worktree, branch, `${next.json.given.notes}/impl.md`, NOTE);
    if (next.json.phase === "build" || next.json.phase === "impl")
      for (const [file, text] of Object.entries(files)) commitWork(worktree, branch, file, text);
    const rec = await cupola(w, ["run", "record", target, ...S1], {
      stdin: outcomes[next.json.phase] ?? { outcome: "done", note: `${next.json.phase} done` },
    });
    expect(rec.code, rec.err).toBe(0);
  }
  return seen;
}

/**
 * The epic's accept phase, as the session and its fresh agent run it: `run accept` gives the phase
 * (or what stops it), the agent checks and writes its outcome, and the session records it.
 */
export async function acceptEpic(
  w: World,
  work: string,
  outcome: Record<string, unknown> = { outcome: "done", note: "goals pass" },
) {
  const phase = await cupola(w, ["run", "accept", work, ...S1]);
  expect(phase.json.kind, phase.out + phase.err).toBe("phase");
  const rec = await cupola(w, ["run", "record", work, ...S1], { stdin: outcome });
  expect(rec.code, rec.err).toBe(0);
  return { phase: phase.json, rec: rec.json };
}
