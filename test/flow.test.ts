import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  BEHAVIOR,
  BRIEF,
  brief,
  commit,
  cupola,
  git,
  greet,
  noName,
  ok,
  sealed,
  write,
} from "./support.ts";

test("one epic from a case to the base branch, in local mode", async () => {
  const { repo, epic, prototype } = await sealed();
  assert.equal((await cupola(repo, "epic", "1", "no-name")).code, 3, "the case is taken");
  assert.equal(await git(prototype, "branch", "--show-current"), "prototype/1-no-name");
  assert.equal((await cupola(prototype, "test")).code, 1, "red before the prototype");
  const red = await cupola(prototype, "wait");
  assert.equal(red.code, 1, "a red prototype is not handed to people");
  assert.match(red.stderr, /通らない例/);

  await write(join(prototype, "hello.js"), greet("名無し"));
  await write(join(prototype, BRIEF), brief());
  await commit(prototype, "prototype");
  assert.equal((await cupola(repo, "merge", "1")).code, 1, "a prototype is never merged");

  // A request for changes comes back to the waiting AI, and is read again by whoever picks it up.
  const first = cupola(prototype, "wait");
  ok(await cupola(repo, "review", "1", "-c", "もっと丁寧に", "--scenario", "1"));
  ok(await cupola(repo, "review", "1", "-r"));
  assert.match((await first).stdout, /request changes[\s\S]*\[シナリオ 1\] もっと丁寧に/);
  assert.match((await cupola(prototype, "wait")).stdout, /もっと丁寧に[\s\S]*直しをコミットして/);

  // The documents follow the person's words, and the brief has to say why.
  await write(join(prototype, "hello.js"), greet("お客さま"));
  await write(join(prototype, BEHAVIOR), noName("お客さま"));
  await commit(prototype, "fix");
  const silent = await cupola(prototype, "wait");
  assert.equal(silent.code, 1);
  assert.match(silent.stderr, /理由[\s\S]*hello\/no-name: 変更[\s\S]*名無し[\s\S]*お客さま/);
  await write(
    join(prototype, BRIEF),
    brief("なし", "- 「もっと丁寧に」: 文書の直し。（hello/no-name）"),
  );
  await commit(prototype, "brief");
  const waiting = cupola(prototype, "wait");
  ok(await cupola(repo, "review", "1", "-c", "いいね", "--scenario", "1"));
  ok(await cupola(repo, "review", "1", "-a"));
  const answered = await waiting;
  assert.equal(answered.code, 0, answered.stderr);
  assert.match(answered.stdout, /approve[\s\S]*\[シナリオ 1\] いいね[\s\S]*本実装です/);
  assert.doesNotMatch(answered.stdout, /もっと丁寧に/);

  // Only the documents went over: the implementation starts from red.
  assert.match(await readFile(join(epic, BEHAVIOR), "utf8"), /お客さま/);
  assert.match(await readFile(join(epic, "hello.js"), "utf8"), /world/);
  assert.equal((await cupola(epic, "test")).code, 1);
  assert.equal((await cupola(prototype, "test")).code, 0, "the prototype stays to compare with");
  assert.match((await cupola(epic, "wait")).stdout, /いいね[\s\S]*本実装です/, "told again");
  assert.match((await cupola(repo, "merge", "1")).stderr, /本実装がありません/);

  await write(join(epic, "hello.js"), greet("お客さま"));
  await commit(epic, "implement");
  const toMerge = cupola(epic, "wait");
  assert.equal((await cupola(repo, "merge", "1")).code, 0);
  const mergedWait = await toMerge;
  assert.equal(mergedWait.code, 0, mergedWait.stderr);
  assert.match(mergedWait.stdout, /マージされ/);

  // After the merge, waiting again says so and makes no worktree; the prototype is gone.
  const after = await cupola(repo, "wait", "1");
  assert.equal(after.code, 0, after.stderr);
  assert.match(after.stdout, /マージされています/);
  assert.ok(!existsSync(epic) && !existsSync(prototype));
  assert.doesNotMatch(await git(repo, "branch", "-a"), /prototype/);
  assert.doesNotMatch(await git(repo, "ls-remote", "origin"), /prototype/);
  assert.match(await git(repo, "log", "-1", "--format=%s", "origin/main"), /Merge epic\/1-no-name/);
  assert.doesNotMatch(await git(repo, "log", "--format=%s", "origin/main"), /^prototype$/m);
});
