import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  approve,
  BEHAVIOR,
  BRIEF,
  brief,
  CONFIG,
  commit,
  cupola,
  git,
  greet,
  noName,
  offered,
  ok,
  rules,
  sealed,
  write,
} from "./support.ts";

test("one epic through the three agreements to the base branch, in local mode", async () => {
  const { repo, epic, prototype } = await sealed();
  assert.equal((await cupola(repo, "epic", "1", "no-name")).code, 3, "the case is taken");
  const red = await cupola(prototype, "wait");
  assert.equal(red.code, 1, "a prototype that does not carry its use cases is not handed over");

  // 1. The use cases, on a rough prototype.
  await write(join(prototype, "hello.js"), greet("名無し"));
  await write(join(prototype, BRIEF), brief());
  const found = `${CONFIG}try: node hello.js\n`;
  await write(join(prototype, ".cupola/config.yaml"), found);
  await commit(prototype, "prototype");
  assert.match((await offered(prototype)).stdout, /ユースケースの合意を待っています/);
  ok(await cupola(repo, "review", "1", "-r", "-c", "もっと丁寧に", "--scenario", "1"));
  const back = await cupola(prototype, "wait");
  assert.equal(back.code, 0);
  assert.match(
    back.stdout,
    /人の言葉（1 件）[\s\S]*シナリオ 1: 直してほしい[\s\S]*もっと丁寧に[\s\S]*-n 1/,
  );
  ok(await cupola(prototype, "sort", "use-case", "-n", "1", "-c", "お客さまと呼ぶ"));
  await write(join(prototype, "hello.js"), greet("お客さま"));
  await write(join(prototype, BEHAVIOR), noName("お客さま"));
  await commit(prototype, "fix");
  await offered(prototype);
  assert.match((await cupola(repo, "try", "1")).stdout, /どうしたか:\n {2}- お客さまと呼ぶ/);
  ok(await approve(repo));

  // 2. The behavior, on the epic's branch, where only the documents went.
  const now = await cupola(prototype, "wait");
  assert.match(now.stdout, /ふるまいの段[\s\S]*cupola settle/);
  assert.match(await readFile(join(epic, BEHAVIOR), "utf8"), /お客さま/);
  assert.match(await readFile(join(epic, "hello.js"), "utf8"), /world/);
  assert.equal(await readFile(join(epic, ".cupola/config.yaml"), "utf8"), found);
  const asked = await cupola(epic, "ask", "名前が空白だけなら？", "--option", "名無しと同じ");
  assert.match(asked.stdout, /cupola answer 1 "<答え>" -e 1-no-name/);
  assert.match((await cupola(epic, "settle")).stderr, /答えを待っている問い/);
  assert.match((await offered(epic)).stdout, /問いの答え（1）を待っています/);
  ok(await cupola(repo, "answer", "1", "a でいい", "-e", "1"));
  assert.match((await cupola(epic, "wait")).stdout, /問い 1: 答え[\s\S]*a でいい/);
  ok(await cupola(epic, "sort", "behavior", "-n", "1", "-c", "空白だけも名無しにする"));
  await rules(epic, "promise a\n");
  await write(join(epic, "broken"), "");
  await commit(epic, "does not hold together");
  assert.match((await cupola(epic, "settle")).stderr, /確かめ/);
  await git(epic, "rm", "-q", "broken");
  await commit(epic, "holds together");
  ok(await cupola(epic, "settle"));

  // 3. The finish, made anew from the tests.
  assert.equal((await cupola(epic, "wait")).code, 1, "red until it is built");
  await write(join(epic, "hello.js"), greet("お客さま"));
  await commit(epic, "implement");
  assert.match((await offered(epic)).stdout, /仕上がりの合意を待っています/);
  assert.match((await cupola(repo, "merge", "1")).stderr, /まだ合意していません/);
  ok(await approve(repo));
  assert.match((await offered(epic)).stdout, /マージの合図を待っています/);
  assert.match((await cupola(repo, "status")).stdout, /仕上がりの段[\s\S]*cupola merge 1-no-name/);
  // The merge removes the very worktree a wait is running in.
  await write(join(repo, ".cupola/config.yaml"), CONFIG.replace("1s", "60s"));
  const waiting = cupola(epic, "wait");
  ok(await cupola(repo, "merge", "1"));
  const told = await waiting;
  assert.equal(told.code, 0, told.stderr);
  assert.match(told.stdout, /マージされ/);
  assert.match((await cupola(repo, "status")).stdout, /進んでいるエピックはありません/);

  const after = await cupola(repo, "wait", "1");
  assert.equal(after.code, 0, after.stderr);
  assert.match(after.stdout, /マージされています/);
  assert.ok(!existsSync(epic) && !existsSync(prototype));
  assert.doesNotMatch(await git(repo, "ls-remote", "origin"), /prototype/);
  assert.doesNotMatch(await git(repo, "log", "--format=%s", "origin/main"), /^prototype$/m);
});
