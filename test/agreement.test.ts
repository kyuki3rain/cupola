import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { BRIEF, brief, commit, cupola, git, greet, ok, sealed, write } from "./support.ts";

const OTHER = ".cupola/behaviors/hello/other.yaml";
const other =
  "label: 二つ目は見ない\ncondition: 名前を二つ渡したとき\nresult: 一つ目だけ出す\nexamples:\n  - name: 二つ\n    input: { args: [a, b] }\n    output: { stdout: hello a }\n";

/** A sealed epic whose green prototype was approved. */
async function approved(before?: (p: Awaited<ReturnType<typeof sealed>>) => Promise<void>) {
  const p = await sealed();
  await write(join(p.prototype, "hello.js"), greet("名無し"));
  await write(join(p.prototype, BRIEF), brief());
  await commit(p.prototype, "prototype");
  await before?.(p);
  assert.equal((await cupola(p.repo, "review", "1", "-a")).code, 0);
  const r = await cupola(p.prototype, "wait");
  assert.equal(r.code, 0, r.stderr);
  return p;
}

describe("the agreement", { concurrency: 3 }, () => {
  test("a prototype that took the base in brings that base to the epic with its documents", async () => {
    const { epic, prototype } = await approved(async ({ repo, prototype }) => {
      await write(join(repo, OTHER), other);
      await write(join(repo, "new.txt"), "from the base\n");
      await git(repo, "pull", "-q", "--ff-only", "origin", "main");
      await commit(repo, "elsewhere");
      await git(repo, "push", "-q", "origin", "main");
      await git(prototype, "merge", "-q", "--no-edit", "main");
      await git(prototype, "push", "-q", "origin", "HEAD");
    });
    assert.equal(await readFile(join(epic, "new.txt"), "utf8"), "from the base\n");
    assert.equal(await readFile(join(epic, OTHER), "utf8"), other);
    assert.match(await readFile(join(epic, "hello.js"), "utf8"), /world/, "no prototype code");
    assert.equal(await git(prototype, "status", "--porcelain"), "");
  });

  test("what is built can be sent back, and documents changed after the agreement need a reason", async () => {
    const { repo, epic } = await approved();
    await write(join(epic, "hello.js"), greet("名無し"));
    await write(join(epic, OTHER), other);
    await commit(epic, "implement");
    const silent = await cupola(epic, "wait");
    assert.equal(silent.code, 1);
    assert.match(silent.stderr, /合意のあとに直した所[\s\S]*hello\/other: 追加/);

    await write(
      join(epic, BRIEF),
      brief("なし", "なし", "- 二つ渡すと一つ目だけ。（hello/other）"),
    );
    await commit(epic, "brief");
    const waiting = cupola(epic, "wait");
    ok(await cupola(repo, "review", "1", "-r", "-c", "読みにくい"));
    assert.match((await waiting).stdout, /request changes[\s\S]*読みにくい[\s\S]*マージの合図/);
    assert.match((await cupola(repo, "merge", "1")).stderr, /直している途中/);

    await git(epic, "commit", "-q", "--allow-empty", "-m", "rework");
    assert.equal((await cupola(repo, "merge", "1")).code, 0);
  });

  test("a commit after the approve is not what was approved; a prototype left over is kept", async () => {
    const { repo, epic, prototype } = await sealed();
    await write(join(prototype, "hello.js"), greet("名無し"));
    await write(join(prototype, BRIEF), brief());
    await commit(prototype, "prototype");
    ok(await cupola(repo, "review", "1", "-a"));
    await git(prototype, "commit", "-q", "--allow-empty", "-m", "one more");
    const waiting = cupola(prototype, "wait");
    assert.match((await cupola(repo, "merge", "1")).stderr, /まだ文書に合意していません/);
    ok(await cupola(repo, "review", "1", "-a"));
    assert.match((await waiting).stdout, /本実装です/);

    await write(join(prototype, "notes.txt"), "mine\n");
    await write(join(epic, "hello.js"), greet("名無し"));
    await commit(epic, "implement");
    const merged = await cupola(repo, "merge", "1");
    assert.equal(merged.code, 0, merged.stderr);
    assert.match(merged.stdout, /prototype\/1-no-name は残しました/);
    assert.equal(await readFile(join(prototype, "notes.txt"), "utf8"), "mine\n");
  });

  test("nothing is on the epic's branch before the agreement, and what is stops it", async () => {
    const { repo, epic, prototype } = await sealed();
    assert.ok(!existsSync(epic));
    const start = await git(repo, "rev-parse", "origin/main");
    assert.equal(await git(repo, "rev-parse", "origin/epic/1-no-name"), start);
    await write(join(prototype, "hello.js"), greet("名無し"));
    await write(join(prototype, BRIEF), brief());
    await commit(prototype, "prototype");
    await git(repo, "worktree", "add", "-q", epic, "epic/1-no-name");
    await git(epic, "commit", "-q", "--allow-empty", "-m", "aside");
    ok(await cupola(repo, "review", "1", "-a"));
    const r = await cupola(prototype, "wait");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /合意の前の epic\/1-no-name/);
  });

  test("try shows the work, what changed in it, and tells the approved prototype apart", async () => {
    const { repo, epic, prototype } = await approved(async ({ repo, prototype }) => {
      await write(join(prototype, OTHER), other);
      await commit(prototype, "more");
      const shown = await cupola(repo, "try", "1");
      assert.match(
        shown.stdout,
        /1-no-name-prototype[\s\S]*封じてから変わった文書[\s\S]*hello\/other/,
      );
    });
    assert.match((await cupola(prototype, "try")).stdout, /合意したときのプロトタイプ/);
    assert.match((await cupola(epic, "try")).stdout, /cupola review/);
    assert.match(
      (await cupola(repo, "try", "1")).stdout,
      /worktrees\/1-no-name（|worktrees\/1-no-name）/,
    );
  });
});
