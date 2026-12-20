import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../src/exec.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const cupola = (cwd: string, ...args: string[]) => run(process.execPath, [CLI, ...args], { cwd });
const git = async (cwd: string, ...args: string[]) => {
  const r = await run("git", args, { cwd });
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.trim();
};
const write = async (path: string, text: string) => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
};

/** A small command-line component with one behavior, pushed to a bare origin. */
async function project(): Promise<string> {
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

test("one epic from a case to the base branch, in local mode", async () => {
  const repo = await project();
  assert.match((await cupola(repo, "case", "名前が無いときは名無しに挨拶して")).stdout, /ケース 1/);

  const claimed = await cupola(repo, "epic", "1", "no-name");
  assert.equal(claimed.code, 0, claimed.stderr);
  assert.equal((await cupola(repo, "epic", "1", "no-name")).code, 3);
  const wt = join(repo, ".cupola/worktrees/1-no-name");

  // The AI writes the behavior diff and the scenarios, then seals the epic.
  await write(
    join(wt, ".cupola/behaviors/hello/no-name.yaml"),
    "label: 名無しに挨拶する\ncondition: 名前が無いとき\nresult: hello 名無し と出す\nexamples:\n  - name: 空\n    input: { args: [] }\n    output: { stdout: hello 名無し }\n",
  );
  await write(
    join(wt, ".cupola/epics/1-no-name/scenarios.md"),
    "1. 名前なし\n   - hello/no-name: 空\n",
  );
  assert.equal((await cupola(wt, "epic")).code, 0);
  assert.equal((await cupola(wt, "test")).code, 1, "red before the prototype");
  const red = await cupola(wt, "wait");
  assert.equal(red.code, 1, "a red prototype is not handed to people");
  assert.match(red.stderr, /通らない例/);

  // The prototype makes it green, and the brief goes with it.
  await write(join(wt, "hello.js"), 'console.log("hello " + (process.argv[2] ?? "名無し"));\n');
  await write(
    join(wt, ".cupola/epics/1-no-name/brief.md"),
    "## AI が決めた所\n\nなし\n\n## シナリオで通らない振る舞い\n\nなし\n\n## レビューコメントの振り分け\n\nなし\n",
  );
  assert.equal((await cupola(wt, "test")).code, 0);
  await git(wt, "add", "-A");
  await git(wt, "commit", "-qm", "prototype");

  // A request for changes comes back to the waiting AI, and is read again by whoever picks it up.
  const first = cupola(wt, "wait");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(
    (await cupola(repo, "review", "1", "-c", "もっと丁寧に", "--scenario", "1")).code,
    0,
  );
  assert.equal((await cupola(repo, "review", "1", "-r")).code, 0);
  assert.match((await first).stdout, /request changes[\s\S]*\[シナリオ 1\] もっと丁寧に/);
  assert.match((await cupola(wt, "wait")).stdout, /もっと丁寧に[\s\S]*直しをコミットしてから/);

  await write(
    join(wt, ".cupola/epics/1-no-name/brief.md"),
    "## AI が決めた所\n\nなし\n\n## シナリオで通らない振る舞い\n\nなし\n\n## レビューコメントの振り分け\n\n- 「もっと丁寧に」: ケースの言葉の外。\n",
  );
  await git(wt, "commit", "-qam", "fix");
  const waiting = cupola(wt, "wait");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await cupola(repo, "review", "1", "-c", "いいね", "--scenario", "1")).code, 0);
  assert.equal((await cupola(repo, "review", "1", "-a")).code, 0);
  const answered = await waiting;
  assert.equal(answered.code, 0, answered.stderr);
  assert.match(answered.stdout, /approve[\s\S]*\[シナリオ 1\] いいね/);
  assert.doesNotMatch(answered.stdout, /もっと丁寧に/);

  // Whoever waits next, before any refactoring, gets the same round: nothing is skipped.
  const again = await cupola(wt, "wait");
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /いいね[\s\S]*リファクターをコミットしてから/);

  // Nothing to refactor still leaves a commit; then the wait is for the merge.
  await git(wt, "commit", "-q", "--allow-empty", "-m", "refactor: 直す所なし");
  const toMerge = cupola(wt, "wait");
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal((await cupola(repo, "merge", "1")).code, 0);
  const mergedWait = await toMerge;
  assert.equal(mergedWait.code, 0, mergedWait.stderr);
  assert.match(mergedWait.stdout, /マージの合図を待っています[\s\S]*マージされました/);

  // After the merge, waiting again says so and makes no worktree.
  const after = await cupola(repo, "wait", "1");
  assert.equal(after.code, 0, after.stderr);
  assert.match(after.stdout, /マージされています/);
  assert.doesNotMatch(await git(repo, "worktree", "list"), /1-no-name/);
  await git(repo, "fetch", "-q", "origin");
  assert.match(await git(repo, "log", "-1", "--format=%s", "origin/main"), /Merge epic\/1-no-name/);
  assert.equal((await cupola(repo, "test")).code, 0);
});
