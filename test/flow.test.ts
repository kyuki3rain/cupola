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
  await write(join(prototype, "hello.js"), greet("stranger"));
  await write(join(prototype, BRIEF), brief());
  const found = `${CONFIG}try: node hello.js\n`;
  await write(join(prototype, ".cupola/config.yaml"), found);
  await commit(prototype, "prototype");
  assert.match((await offered(prototype)).stdout, /Waiting for agreement to the use cases/);
  ok(await cupola(repo, "review", "1", "-r", "-c", "more politely", "--scenario", "1"));
  const back = await cupola(prototype, "wait");
  assert.equal(back.code, 0);
  assert.match(
    back.stdout,
    /What people said \(1\)[\s\S]*scenario 1: asks for changes[\s\S]*more politely[\s\S]*-n 1/,
  );
  ok(await cupola(prototype, "sort", "use-case", "-n", "1", "-c", "say guest"));
  await write(join(prototype, "hello.js"), greet("guest"));
  await write(join(prototype, BEHAVIOR), noName("guest"));
  await commit(prototype, "fix");
  await offered(prototype);
  assert.match((await cupola(repo, "try", "1")).stdout, /version before:\n {2}- say guest/);
  ok(await approve(repo));

  // 2. The behavior, on the epic's branch, where only the documents went.
  const now = await cupola(prototype, "wait");
  assert.match(now.stdout, /the behavior stage[\s\S]*cupola settle/);
  assert.match(await readFile(join(epic, BEHAVIOR), "utf8"), /guest/);
  assert.match(await readFile(join(epic, "hello.js"), "utf8"), /world/);
  assert.equal(await readFile(join(epic, ".cupola/config.yaml"), "utf8"), found);
  const asked = await cupola(
    epic,
    "ask",
    "What if the name is only spaces?",
    "--option",
    "As with none",
  );
  assert.match(asked.stdout, /cupola answer 1 "<answer>" -e 1-no-name/);
  assert.match((await cupola(epic, "settle")).stderr, /waiting for an answer/);
  assert.match((await offered(epic)).stdout, /Waiting for answers \(1\)/);
  ok(await cupola(repo, "answer", "1", "a is fine", "-e", "1"));
  assert.match((await cupola(epic, "wait")).stdout, /question 1: answer[\s\S]*a is fine/);
  ok(await cupola(epic, "sort", "behavior", "-n", "1", "-c", "spaces count as none"));
  await rules(epic, "promise a\n");
  await write(join(epic, "broken"), "");
  await commit(epic, "does not hold together");
  assert.match((await cupola(epic, "settle")).stderr, /check of the behavior/);
  await git(epic, "rm", "-q", "broken");
  await commit(epic, "holds together");
  ok(await cupola(epic, "settle"));

  // 3. The finish, made anew from the tests.
  assert.equal((await cupola(epic, "wait")).code, 1, "red until it is built");
  await write(join(epic, "hello.js"), greet("guest"));
  await commit(epic, "implement");
  assert.match((await offered(epic)).stdout, /Waiting for agreement to the finish/);
  assert.match((await cupola(repo, "merge", "1")).stderr, /not agreed on yet/);
  ok(await approve(repo));
  assert.match((await offered(epic)).stdout, /Waiting for the word to merge/);
  assert.match(
    (await cupola(repo, "status")).stdout,
    /the finish stage[\s\S]*cupola merge 1-no-name/,
  );
  // The merge removes the very worktree a wait is running in.
  await write(join(repo, ".cupola/config.yaml"), CONFIG.replace("1s", "60s"));
  const waiting = cupola(epic, "wait");
  ok(await cupola(repo, "merge", "1"));
  const told = await waiting;
  assert.equal(told.code, 0, told.stderr);
  assert.match(told.stdout, /merged/);
  assert.match((await cupola(repo, "status")).stdout, /No epic is under way/);

  const after = await cupola(repo, "wait", "1");
  assert.equal(after.code, 0, after.stderr);
  assert.match(after.stdout, /It is merged/);
  assert.ok(!existsSync(epic) && !existsSync(prototype));
  assert.doesNotMatch(after.stdout, /cupola-feedback/, "nothing is proposed without its skill");
  ok(await cupola(repo, "init"));
  assert.match((await cupola(repo, "wait", "1")).stdout, /cupola-feedback 1-no-name/);
  const numbers = await cupola(repo, "feedback", "1-no-name");
  assert.match(numbers.stdout, /\| Use cases \| 2 \| 1 \| 0 \|[\s\S]*Questions asked: 1 /);
  assert.doesNotMatch(numbers.stdout, /no-name|polite|spaces/);
  assert.doesNotMatch(await git(repo, "ls-remote", "origin"), /prototype/);
  assert.doesNotMatch(await git(repo, "log", "--format=%s", "origin/main"), /^prototype$/m);
});
