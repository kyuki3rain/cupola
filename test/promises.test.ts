import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { reviewCommand } from "../src/commands/review.ts";
import { context, resolveEpic, syncedFacts } from "../src/epics.ts";
import type { Heard } from "../src/hosts/host.ts";
import {
  agreed,
  approve,
  BEHAVIOR,
  BRIEF,
  brief,
  built,
  CONFIG,
  commit,
  cupola,
  git,
  greet,
  offered,
  ok,
  rules,
  sealed,
  write,
} from "./support.ts";

// What the model leaves to the commands: where versions, branches and files come in.
describe("the promises of the flow", { concurrency: 4 }, () => {
  test("only the version on offer can be agreed to, and the words of a refused one stay", async () => {
    const { repo, prototype } = await sealed();
    await write(join(prototype, "hello.js"), greet("名無し"));
    await write(join(prototype, BRIEF), brief());
    await commit(prototype, "prototype");
    const early = (await git(prototype, "rev-parse", "HEAD")).slice(0, 7);
    assert.match((await cupola(repo, "review", "1", "-a")).stderr, /触った版が要ります/);
    assert.match((await cupola(repo, "review", "1", "-a", early)).stderr, /まだレビューに/);
    assert.doesNotMatch((await cupola(repo, "try", "1")).stdout, / -a /);
    await offered(prototype);
    await write(join(prototype, "hello.js"), `${greet("名無し")}// more\n`);
    await commit(prototype, "after the touch");
    const stale = await cupola(repo, "review", "1", "-a", early, "-c", "色だけ直して");
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /今の版ではありません[\s\S]*言葉は記録しました/);
    assert.match((await cupola(prototype, "wait")).stdout, /色だけ直して/);
  });

  test("words said while the AI is at work are not lost, nor sorted unread", async () => {
    const { repo, epic } = await agreed();
    await write(join(epic, "notes.txt"), "half\n");
    ok(await cupola(repo, "review", "1", "-c", "一つ目"));
    await commit(epic, "work");
    ok(await cupola(repo, "review", "1", "-c", "二つ目"));
    const one = await cupola(epic, "sort", "none", "-n", "1", "-c", "読んだ");
    assert.match(one.stderr, /今 2 件/);
    assert.match((await cupola(epic, "status")).stdout, /一つ目[\s\S]*二つ目/);
    ok(await cupola(epic, "sort", "none", "-n", "2", "-c", "読んだ"));
    ok(await cupola(epic, "settle"));
    assert.equal(await readFile(join(epic, "notes.txt"), "utf8"), "half\n");
  });

  test("a fixed promise is rewritten only when said so, and loosened only on a yes", async () => {
    const { repo, epic } = await built();
    ok(await cupola(repo, "review", "1", "-r", "-c", "厳しすぎる"));
    ok(await cupola(epic, "sort", "behavior", "-n", "1", "-c", "緩める"));
    await rules(epic, "promise b\n");
    assert.match((await cupola(epic, "settle")).stderr, /書き換えています: \.ael\/hello\.k/);
    assert.match((await cupola(epic, "settle", "--loosens")).stderr, /人の了解/);
    ok(await cupola(epic, "ask", "a を b に緩めてよいか", "--loosens"));
    assert.match((await cupola(repo, "answer", "1", "うん", "-e", "1")).stderr, /--yes か --no/);
    ok(await cupola(repo, "answer", "1", "--yes", "-e", "1"));
    ok(await cupola(epic, "settle", "--loosens"));
    // What was agreed on before is not agreed on any more.
    assert.match((await cupola(repo, "merge", "1")).stderr, /まだ合意していません/);
    ok(await offered(epic).then(() => approve(repo)));
    ok(await cupola(repo, "merge", "1"));
  });

  test("what is given to touch is what was fixed, on the newest base", async () => {
    const { repo, epic } = await built();
    ok(await approve(repo));
    ok(await cupola(repo, "case", "別のこと"));
    await git(repo, "pull", "-q", "--ff-only", "origin", "main");
    await write(join(repo, "other.txt"), "other\n");
    await commit(repo, "elsewhere");
    await git(repo, "push", "-q", "origin", "main");
    assert.match((await cupola(repo, "merge", "1")).stderr, /先に進んでいます/);
    await git(epic, "fetch", "-q", "origin");
    await git(epic, "merge", "-q", "--no-edit", "origin/main");
    assert.match((await cupola(repo, "merge", "1")).stderr, /版が変わりました/);
    await rules(epic, "promise a\npromise c\n");
    assert.match((await cupola(epic, "wait")).stderr, /cupola reopen/);
    ok(await cupola(epic, "reopen", "-c", "c を足す"));
    ok(await cupola(epic, "settle"));
    await offered(epic);
    ok(await approve(repo));
    // A new case changes no product: nobody has to touch the epic again for it.
    ok(await cupola(repo, "case", "また別のこと"));
    ok(await cupola(repo, "merge", "1"));
  });

  test("back to the use cases, the documents go along and what was built stays", async () => {
    const { repo, epic, prototype } = await built();
    await write(join(epic, BRIEF), brief("- 名無しにした。"));
    await commit(epic, "brief");
    ok(await cupola(repo, "review", "1", "-c", "欲しいのはこれじゃない"));
    const sorted = await cupola(epic, "sort", "use-case", "-n", "1", "-c", "作り直す");
    ok(sorted);
    assert.match(sorted.stdout, /ユースケースの段[\s\S]*prototype/);
    assert.match(await readFile(join(prototype, BRIEF), "utf8"), /名無しにした/);
    await write(join(prototype, ".cupola/config.yaml"), `${CONFIG}try: node hello.js\n`);
    await write(join(prototype, "why.txt"), "again\n");
    await commit(prototype, "again");
    await offered(prototype);
    ok(await approve(repo));
    assert.match((await cupola(epic, "status")).stdout, /ふるまいの段/);
    assert.match(await readFile(join(epic, ".cupola/config.yaml"), "utf8"), /^try:/m);
    assert.match(await readFile(join(epic, "hello.js"), "utf8"), /名無し/);
    assert.match(await readFile(join(epic, BEHAVIOR), "utf8"), /名無し/);
    const log = await git(
      repo,
      "ls-tree",
      "--name-only",
      "origin/epic/1-no-name:.cupola/epics/1-no-name/log",
    );
    assert.ok(log.split("\n").length >= 10, "the whole record is with the work");
  });

  test("a review on the pull request counts like one given here, once", async () => {
    const { repo, prototype } = await sealed();
    await write(join(prototype, "hello.js"), greet("名無し"));
    await write(join(prototype, BRIEF), brief());
    await commit(prototype, "prototype");
    const early = await git(prototype, "rev-parse", "HEAD~1");
    await offered(prototype);
    // On GitHub a review names the branch's newest commit, which may be one of the record.
    const newest = await git(repo, "rev-parse", "origin/prototype/1-no-name");
    const ctx = await context(repo);
    const heard: Heard[] = [];
    ctx.host.incoming = async (branch) => (branch.startsWith("prototype/") ? heard : []);
    const review = (version: string, text: string, ref: string) =>
      heard.push({
        said: { kind: "approve", version, text },
        by: "koro",
        at: "2020-01-01T00:00:00Z",
        ref,
      });
    const epic = await resolveEpic(ctx, "1");
    review(early, "色だけ", "review-1");
    const refused = await syncedFacts(ctx, epic);
    assert.equal(refused.state.stage, "use-case");
    assert.deepEqual(
      refused.state.unsorted.map((w) => w.text),
      ["色だけ"],
    );
    review(newest, "", "review-2");
    const agreed = await syncedFacts(ctx, epic);
    assert.equal(agreed.state.stage, "behavior");
    assert.equal((await syncedFacts(ctx, epic)).events.length, agreed.events.length);
  });

  test("words that reach the prototype after the agreement are not lost", async () => {
    const { epic, prototype } = await agreed();
    // What a review begun before the agreement and written after it leaves behind.
    await write(
      join(prototype, ".cupola/epics/1-no-name/log/late.yaml"),
      "kind: comment\ntext: 色も変えて\nby: koro\nat: 2099-01-01T00:00:00.000Z\nref: cli-late\n",
    );
    await commit(prototype, "cupola: comment");
    await git(prototype, "push", "-q", "origin", "HEAD");
    assert.match((await cupola(epic, "wait")).stdout, /色も変えて/);
    ok(await cupola(epic, "sort", "none", "-n", "1", "-c", "次のケースに"));
    assert.doesNotMatch((await cupola(epic, "status")).stdout, /色も変えて/);
  });

  test("something written on the epic's branch before the agreement stops it", async () => {
    const { repo, epic, prototype } = await sealed();
    await write(join(prototype, "hello.js"), greet("名無し"));
    await write(join(prototype, BRIEF), brief());
    await commit(prototype, "prototype");
    await offered(prototype);
    await git(repo, "worktree", "add", "-q", epic, "epic/1-no-name");
    await git(epic, "commit", "-q", "--allow-empty", "-m", "aside");
    assert.match((await approve(repo)).stderr, /epic\/1-no-name に、main に無いコミット/);
  });

  test("words over work that is not on offer take the epic back from being mergeable", async () => {
    const { repo, epic } = await built();
    const held: string[] = [];
    const ctx = await context(repo);
    ctx.host.hold = async (branch) => void held.push(branch);
    const args = {
      epic: "1",
      comment: "色",
      scenario: undefined,
      approve: undefined,
      requestChanges: false,
    };
    await reviewCommand(ctx, args);
    assert.deepEqual(held, [], "what people were shown stays as it is");
    await git(epic, "pull", "-q", "--ff-only", "origin", "epic/1-no-name");
    await git(epic, "commit", "-q", "--allow-empty", "-m", "halfway");
    await reviewCommand(ctx, args);
    assert.deepEqual(held, ["epic/1-no-name"]);
  });
});
