import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../src/exec.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
export const cupola = (cwd: string, ...args: string[]) =>
  run(process.execPath, [CLI, ...args], { cwd });
export const git = async (cwd: string, ...args: string[]) => {
  const r = await run("git", args, { cwd });
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.trim();
};
/** Agrees to the version on offer, as `cupola try` tells it. */
export async function approve(repo: string, ...more: string[]) {
  const version = / -a ([0-9a-f]{7})$/m.exec((await cupola(repo, "try", "1")).stdout)?.[1];
  assert.ok(version, "try tells the version");
  return cupola(repo, "review", "1", "-a", version, ...more);
}
/** The command succeeded; what it said is shown when it did not. */
export const ok = (r: { code: number; stderr: string }) => assert.equal(r.code, 0, r.stderr);
export const write = async (path: string, text: string) => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
};

export const CONFIG =
  "driver: stdio\nstart: node hello.js\ncheck: test ! -e broken\ntimeouts:\n  wait: 1s\n";

/** A small command-line component with one behavior, pushed to a bare origin. */
export async function project(origin = true): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cupola-flow-"));
  const repo = join(dir, "repo");
  await git(dir, "init", "-q", "-b", "main", "repo");
  await git(repo, "config", "user.name", "tester");
  await git(repo, "config", "user.email", "t@example.invalid");
  await write(join(repo, "hello.js"), 'console.log("hello " + (process.argv[2] ?? "world"));\n');
  await write(join(repo, ".cupola/config.yaml"), CONFIG);
  await write(
    join(repo, ".cupola/behaviors/hello/name.yaml"),
    "label: Greet by name\ncondition: a name is given\nresult: hello and the name\nexamples:\n  - name: koro\n    input: { args: [koro] }\n    output: { stdout: hello koro }\n",
  );
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "start");
  if (!origin) return repo;
  await git(dir, "clone", "-q", "--bare", "repo", "origin.git");
  await git(repo, "remote", "add", "origin", join(dir, "origin.git"));
  await git(repo, "fetch", "-q", "origin");
  await git(repo, "remote", "set-head", "origin", "main");
  return repo;
}

export const brief = (decided = "None") =>
  `# Brief\n\n<!-- cupola:decided -->\n## What the AI decided\n\n${decided}\n`;

export const greet = (word: string) => `console.log("hello " + (process.argv[2] ?? "${word}"));\n`;

export const noName = (word: string) =>
  `label: Greet nobody\ncondition: no name is given\nresult: hello ${word}\nexamples:\n  - name: empty\n    input: { args: [] }\n    output: { stdout: hello ${word} }\n`;

export const BEHAVIOR = ".cupola/behaviors/hello/no-name.yaml";
export const RULES = ".ael/hello.k";
export const PINS = ".ael/ael.pins";
export const BRIEF = ".cupola/epics/1-no-name/brief.md";

/** A project whose case 1 is sealed as an epic: where its two worktrees are. */
export async function sealed({ origin = true } = {}) {
  const repo = await project(origin);
  assert.equal((await cupola(repo, "case", "Greet a stranger when there is no name")).code, 0);
  assert.equal((await cupola(repo, "epic", "1", "no-name")).code, 0);
  const epic = join(repo, ".cupola/worktrees/1-no-name");
  const prototype = `${epic}-prototype`;
  await write(join(prototype, BEHAVIOR), noName("stranger"));
  await write(
    join(prototype, ".cupola/epics/1-no-name/scenarios.md"),
    "1. No name\n   - hello/no-name: empty\n",
  );
  const r = await cupola(prototype, "epic");
  assert.equal(r.code, 0, r.stderr);
  return { repo, epic, prototype };
}

export async function commit(cwd: string, message: string) {
  await git(cwd, "add", "-A");
  await git(cwd, "commit", "-qm", message);
}

/** Waits until people are asked, and leaves the epic so: the time given is up at once. */
export async function offered(checkout: string) {
  const r = await cupola(checkout, "wait");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /the time is up/);
  return r;
}

/** An epic whose use cases were agreed on: its work is on the epic's branch, at the behavior. */
export async function agreed() {
  const p = await sealed();
  await write(join(p.prototype, "hello.js"), greet("stranger"));
  await write(join(p.prototype, BRIEF), brief());
  await commit(p.prototype, "prototype");
  await offered(p.prototype);
  ok(await approve(p.repo));
  const r = await cupola(p.prototype, "wait");
  assert.equal(r.code, 0, r.stderr);
  return p;
}

/** Writes the behavior down as Quintael would leave it: a requirement and its pin. */
export async function rules(epic: string, text: string) {
  await write(join(epic, RULES), text);
  await write(join(epic, PINS), `pins of ${text}`);
  await commit(epic, "behavior");
}

/** An epic built from its settled behavior, on offer to be touched. */
export async function built() {
  const p = await agreed();
  await rules(p.epic, "promise a\n");
  ok(await cupola(p.epic, "settle"));
  await write(join(p.epic, "hello.js"), greet("stranger"));
  await commit(p.epic, "implement");
  await offered(p.epic);
  return p;
}
