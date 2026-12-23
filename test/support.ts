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
/** Approves the prototype as it is, by the version `cupola try` tells. */
export async function approve(repo: string) {
  const version = / -a ([0-9a-f]{7})$/m.exec((await cupola(repo, "try", "1")).stdout)?.[1];
  assert.ok(version, "try tells the version");
  return cupola(repo, "review", "1", "-a", version);
}
/** The command succeeded; what it said is shown when it did not. */
export const ok = (r: { code: number; stderr: string }) => assert.equal(r.code, 0, r.stderr);
export const write = async (path: string, text: string) => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
};

/** A small command-line component with one behavior, pushed to a bare origin. */
export async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cupola-flow-"));
  const repo = join(dir, "repo");
  await git(dir, "init", "-q", "-b", "main", "repo");
  await git(repo, "config", "user.name", "tester");
  await git(repo, "config", "user.email", "t@example.invalid");
  await write(join(repo, "hello.js"), 'console.log("hello " + (process.argv[2] ?? "world"));\n');
  await write(
    join(repo, ".cupola/config.yaml"),
    "driver: stdio\nstart: node hello.js\ntimeouts:\n  wait: 30s\n",
  );
  await write(
    join(repo, ".cupola/behaviors/hello/name.yaml"),
    "label: 名前に挨拶する\ncondition: 名前を渡したとき\nresult: hello と名前を出す\nexamples:\n  - name: ころ\n    input: { args: [ころ] }\n    output: { stdout: hello ころ }\n",
  );
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "start");
  await git(dir, "clone", "-q", "--bare", "repo", "origin.git");
  await git(repo, "remote", "add", "origin", join(dir, "origin.git"));
  await git(repo, "fetch", "-q", "origin");
  await git(repo, "remote", "set-head", "origin", "main");
  return repo;
}

export const brief = (decided = "なし", triage = "なし", after?: string) =>
  `## AI が決めた所\n\n${decided}\n\n## シナリオで通らない振る舞い\n\nなし\n\n## レビューコメントの振り分け\n\n${triage}\n${
    after === undefined ? "" : `\n## 合意のあとに直した所\n\n${after}\n`
  }`;

export const greet = (word: string) => `console.log("hello " + (process.argv[2] ?? "${word}"));\n`;

export const noName = (word: string) =>
  `label: 名無しに挨拶する\ncondition: 名前が無いとき\nresult: hello ${word} と出す\nexamples:\n  - name: 空\n    input: { args: [] }\n    output: { stdout: hello ${word} }\n`;

export const BEHAVIOR = ".cupola/behaviors/hello/no-name.yaml";
export const BRIEF = ".cupola/epics/1-no-name/brief.md";

/** A project whose case 1 is sealed as an epic: where its two worktrees are. */
export async function sealed() {
  const repo = await project();
  assert.equal((await cupola(repo, "case", "名前が無いときは名無しに挨拶して")).code, 0);
  assert.equal((await cupola(repo, "epic", "1", "no-name")).code, 0);
  const epic = join(repo, ".cupola/worktrees/1-no-name");
  const prototype = `${epic}-prototype`;
  await write(join(prototype, BEHAVIOR), noName("名無し"));
  await write(
    join(prototype, ".cupola/epics/1-no-name/scenarios.md"),
    "1. 名前なし\n   - hello/no-name: 空\n",
  );
  const r = await cupola(prototype, "epic");
  assert.equal(r.code, 0, r.stderr);
  return { repo, epic, prototype };
}

export async function commit(cwd: string, message: string) {
  await git(cwd, "add", "-A");
  await git(cwd, "commit", "-qm", message);
}

/** A sealed epic whose green prototype was approved. */
export async function approved(before?: (p: Awaited<ReturnType<typeof sealed>>) => Promise<void>) {
  const p = await sealed();
  await write(join(p.prototype, "hello.js"), greet("名無し"));
  await write(join(p.prototype, BRIEF), brief());
  await commit(p.prototype, "prototype");
  await before?.(p);
  ok(await approve(p.repo));
  const r = await cupola(p.prototype, "wait");
  assert.equal(r.code, 0, r.stderr);
  return p;
}
