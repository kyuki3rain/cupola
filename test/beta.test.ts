import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { measure } from "../src/beta/measure.ts";
import type { Act, Event } from "../src/core/flow.ts";
import { run } from "../src/exec.ts";
import { cupola, ok, project } from "./support.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKILL = ".claude/skills/cupola-feedback";

/** The package as it would be built at a version. */
async function built(version: string) {
  const at = await mkdtemp(join(tmpdir(), "cupola-build-"));
  const args = [join(ROOT, "scripts/build.mjs"), "--out", join(at, "dist"), "--version", version];
  ok(await run(process.execPath, args, { cwd: ROOT }));
  await writeFile(join(at, "package.json"), JSON.stringify({ type: "module", version }));
  for (const x of ["skills", "node_modules"]) await symlink(join(ROOT, x), join(at, x));
  return {
    dist: join(at, "dist"),
    cupola: (cwd: string, ...a: string[]) =>
      run(process.execPath, [join(at, "dist/cli.js"), ...a], { cwd }),
  };
}

test("feedback is in a prerelease build, and not at all in a released one", async () => {
  const [pre, released, repo] = await Promise.all([
    built("9.0.0-beta.1"),
    built("9.0.0"),
    project(),
  ]);
  ok(await pre.cupola(repo, "init"));
  assert.ok(existsSync(join(repo, SKILL, "SKILL.md")));
  assert.match((await pre.cupola(repo, "help")).stdout, /feedback \[epic\]/);
  const said = await pre.cupola(repo, "feedback");
  assert.equal(said.stdout.trim(), "Cupola 9.0.0-beta.1 / local / stdio");

  const files = await readdir(released.dist, { recursive: true });
  assert.deepEqual(
    files.filter((f) => f.startsWith("beta/") || f === "beta"),
    [],
  );
  assert.doesNotMatch((await released.cupola(repo, "help")).stdout, /feedback/);
  assert.match((await released.cupola(repo, "feedback")).stderr, /Unknown command/);
  // Moving to a released build takes the skill away, and nobody else's.
  await mkdir(join(repo, ".claude/skills/cupola-mine"), { recursive: true });
  await writeFile(join(repo, ".claude/skills/cupola-mine/SKILL.md"), "mine\n");
  ok(await released.cupola(repo, "init", "--renew-skills"));
  assert.ok(!existsSync(join(repo, SKILL)));
  assert.ok(existsSync(join(repo, ".claude/skills/cupola-mine/SKILL.md")));
  assert.ok(existsSync(join(repo, ".claude/skills/cupola-case/SKILL.md")));
});

test("the numbers count what was done over, and hold no words", async () => {
  const acts: Act[] = [
    { kind: "offer", version: "a" },
    { kind: "request-changes", text: "secret" },
    { kind: "sort", to: "use-case", text: "secret", count: 1 },
    { kind: "offer", version: "b" },
    { kind: "approve", version: "b", text: "" },
    { kind: "ask", question: 1, text: "secret" },
    { kind: "answer", question: 1, text: "secret" },
    { kind: "sort", to: "behavior", text: "secret", count: 1 },
    { kind: "settle", version: "b", pins: "p", loosens: false },
    { kind: "reopen", text: "secret" },
    { kind: "settle", version: "c", pins: "p", loosens: false },
    { kind: "offer", version: "c" },
    { kind: "request-changes", text: "secret" },
    { kind: "sort", to: "use-case", text: "secret", count: 1 },
  ];
  const events = acts.map(
    (a, i): Event => ({ ...a, by: "secret", at: `2026-01-01T00:00:${10 + i}Z`, ref: `r${i}` }),
  );
  const m = measure(events);
  assert.deepEqual(m, {
    stages: {
      "use-case": { offered: 2, changes: 1, back: 0 },
      behavior: { offered: 0, changes: 0, back: 0 },
      finish: { offered: 1, changes: 1, back: 2 },
    },
    questions: 1,
    withdrawn: 0,
    reopened: 1,
  });
  assert.doesNotMatch(JSON.stringify(m), /secret/);
});

test("the numbers are refused for an epic without a record", async () => {
  const repo = await project();
  assert.match((await cupola(repo, "feedback", "9-none")).stderr, /has no record/);
});
