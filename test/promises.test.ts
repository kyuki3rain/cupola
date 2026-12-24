import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { reviewCommand } from "../src/commands/review.ts";
import { context, resolveEpic, show, syncedFacts } from "../src/epics.ts";
import type { EpicView, Heard } from "../src/hosts/host.ts";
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
  project,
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

  test("while what the product does today waits to be merged, that is what comes next", async () => {
    const { repo, epic } = await agreed();
    const next = async () => (await cupola(epic, "status")).stdout;
    assert.match(await next(), /ふるまいを詰め/);
    await git(repo, "switch", "-qc", "capture/1-no-name");
    await write(join(repo, "today.txt"), "hello world\n");
    await commit(repo, "capture");
    assert.match(await next(), /書き起こし（capture\/1-no-name）/);
    await git(repo, "switch", "-q", "main");
    await git(repo, "merge", "-q", "--no-ff", "--no-edit", "capture/1-no-name");
    await git(repo, "push", "-q", "origin", "main");
    assert.match(await next(), /先に .* に取り込みます\n.*ふるまいを詰め/);
    await git(epic, "fetch", "-q", "origin");
    await git(epic, "merge", "-q", "--no-edit", "origin/main");
    assert.doesNotMatch(await next(), /取り込みます/);
  });

  test("questions put at once can be answered in any order, one of loosening among them", async () => {
    const { repo, epic } = await agreed();
    ok(await cupola(epic, "ask", "空白だけなら？"));
    ok(await cupola(epic, "ask", "a を緩めてよいか", "--loosens"));
    ok(await cupola(repo, "answer", "1", "名無しと同じ", "-e", "1"));
    ok(await cupola(repo, "answer", "2", "--yes", "-e", "1"));
    ok(await cupola(epic, "sort", "behavior", "-n", "1", "-c", "同じにする"));
    ok(await cupola(epic, "settle", "--loosens"));
  });

  test("test cases left from before a change are made anew, not fixed as they are", async () => {
    const { epic } = await agreed();
    await write(join(epic, ".cupola/config.yaml"), `${CONFIG}generate: cp .ael/hello.k cases\n`);
    await write(join(epic, "cases"), "promise a\n");
    await rules(epic, "promise b\n");
    assert.match((await cupola(epic, "settle")).stderr, /テストケースが古いまま/);
    assert.equal(await readFile(join(epic, "cases"), "utf8"), "promise b\n");
    assert.match((await cupola(epic, "settle")).stderr, /未コミット/);
    await commit(epic, "made anew");
    ok(await cupola(epic, "settle"));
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
    await write(join(prototype, ".cupola/config.yaml"), `${CONFIG}try: node rough.js\n`);
    await write(join(prototype, "why.txt"), "again\n");
    await commit(prototype, "again");
    await offered(prototype);
    ok(await approve(repo));
    assert.match((await cupola(epic, "status")).stdout, /ふるまいの段/);
    assert.equal(await readFile(join(epic, ".cupola/config.yaml"), "utf8"), CONFIG);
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

  test("a merge is not a failure for a worktree that cannot be tidied away", async () => {
    const { repo, epic, prototype } = await built();
    ok(await approve(repo));
    await write(join(repo, ".git/info/exclude"), "/.cupola/worktrees/\nstuck/\n");
    await write(join(epic, "stuck/file"), "x");
    await chmod(join(epic, "stuck"), 0o555);
    try {
      const r = await cupola(repo, "merge", "1");
      ok(r);
      assert.match(r.stdout, /消しきれませんでした[\s\S]*マージしました/);
      assert.ok(!existsSync(prototype));
    } finally {
      await chmod(join(epic, "stuck"), 0o755);
    }
  });

  test("the pull request says it can be merged only while it can", async () => {
    const { repo, epic } = await built();
    ok(await approve(repo));
    const ctx = await context(repo);
    const held: string[] = [];
    const views: EpicView[] = [];
    ctx.host.hold = async (branch) => void held.push(branch);
    ctx.host.show = async (view) => void views.push(view);
    const shown = async () => {
      await show(ctx, await syncedFacts(ctx, await resolveEpic(ctx, "1")));
      return views.at(-1);
    };
    assert.equal((await shown())?.ready, true);
    assert.deepEqual(held, []);
    ok(await cupola(repo, "review", "1", "-c", "文言は直して"));
    const unread = await shown();
    assert.equal(unread?.ready, false);
    assert.match(unread?.status ?? "", /まだマージしないで/);
    assert.deepEqual(held, ["epic/1-no-name"]);
    ok(await cupola(epic, "sort", "none", "-n", "1", "-c", "直すものは無い"));
    assert.equal((await shown())?.ready, true);
    await write(join(repo, "other.txt"), "x\n");
    await commit(repo, "other");
    await git(repo, "push", "-q", "origin", "main");
    assert.equal((await shown())?.ready, false);
  });

  /** Lets something happen while the epic is checked, once: what is armed runs as its check. */
  async function during(epic: string, repo: string) {
    const hook = join(repo, "../during.sh");
    await write(hook, "true\n");
    await write(
      join(epic, ".cupola/config.yaml"),
      CONFIG.replace("test ! -e broken", `sh ${hook}`),
    );
    await commit(epic, "config");
    // In braces the shell has read all of it before it is replaced.
    return (script: string) =>
      write(hook, `{\necho true > ${hook}\ncd ${repo}\n${script}\nexit\n}\n`);
  }
  const CUPOLA = `${process.execPath} ${fileURLToPath(new URL("../src/cli.ts", import.meta.url))}`;

  test("what is said while the behavior is checked is read before it is fixed", async () => {
    const { repo, epic } = await agreed();
    const arm = await during(epic, repo);
    await rules(epic, "promise a\n");
    await arm(`${CUPOLA} review 1 -c "待って"`);
    assert.match((await cupola(epic, "settle")).stderr, /まだ振り分けていない/);
    ok(await cupola(epic, "sort", "none", "-n", "1", "-c", "読んだ"));
    ok(await cupola(epic, "settle"));
  });

  test("what is said, or enters the base, while a merge is checked stops it", async () => {
    const { repo, epic } = await agreed();
    const arm = await during(epic, repo);
    await rules(epic, "promise a\n");
    ok(await cupola(epic, "settle"));
    await write(join(epic, "hello.js"), greet("名無し"));
    await commit(epic, "implement");
    await offered(epic);
    ok(await approve(repo));
    const main = await git(repo, "rev-parse", "origin/main");
    await arm(`${CUPOLA} review 1 -r -c "やっぱり待って"`);
    assert.match((await cupola(repo, "merge", "1")).stderr, /まだ振り分けていない/);
    ok(await cupola(epic, "sort", "none", "-n", "1", "-c", "待った"));
    await offered(epic);
    ok(await approve(repo));
    await arm(
      "echo x > other.txt\ngit add other.txt\ngit commit -qm other\ngit push -q origin main",
    );
    assert.match((await cupola(repo, "merge", "1")).stderr, /先に進んでいます/);
    await git(repo, "fetch", "-q");
    assert.equal(await git(repo, "rev-parse", "origin/main~1"), main, "nothing was merged");
    // Whoever waits for the merge is told to take the base in, since nobody can merge it so.
    const told = await cupola(epic, "wait");
    assert.equal(told.code, 0, told.stderr);
    assert.match(told.stdout, /先に進んでいます[\s\S]*取り込み/);
  });

  test("another epic's promises are not dropped by taking the base in", async () => {
    const { repo, epic } = await built();
    await write(join(repo, ".ael/約束.k"), "promise b\n");
    await commit(repo, "another epic");
    await git(repo, "push", "-q", "origin", "main");
    await git(epic, "fetch", "-q");
    await git(epic, "merge", "-q", "--no-edit", "origin/main");
    await git(epic, "rm", "-q", ".ael/約束.k");
    await commit(epic, "keep ours");
    assert.match((await cupola(epic, "wait")).stderr, /約束が消えています: .ael\/約束.k/);
    ok(await cupola(epic, "reopen", "-c", "取り込み直す"));
    assert.match((await cupola(epic, "settle")).stderr, /書き換えています: .ael\/約束.k/);
    await write(join(epic, ".ael/約束.k"), "promise b\n");
    await commit(epic, "put back");
    ok(await cupola(epic, "settle"));
    await offered(epic);
  });

  test("a yes with a word added is still a yes, once the word is read", async () => {
    const { repo, epic } = await built();
    ok(await cupola(epic, "ask", "やめてよいですか", "--loosens"));
    ok(await cupola(repo, "answer", "1", "はい、それでいいよ", "--yes", "-e", "1"));
    ok(await cupola(epic, "sort", "behavior", "-n", "1", "-c", "そのとおりにする"));
    await rules(epic, "");
    ok(await cupola(epic, "settle", "--loosens"));
  });

  test("nothing a person writes on the command line is dropped in silence", async () => {
    const { repo, epic } = await agreed();
    ok(await cupola(epic, "ask", "何分ですか"));
    ok(await cupola(repo, "answer", "1", "30 分", "-c", "ただし管理者だけ", "-e", "1"));
    assert.match((await cupola(epic, "status")).stdout, /30 分[\s\S]*ただし管理者だけ/);
    assert.match((await cupola(repo, "review", "1", "-c", "色が", "薄い")).stderr, /余分な引数/);
    assert.match(
      (await cupola(repo, "merge", "1", "-c", "どうぞ")).stderr,
      /--comment はありません/,
    );
    ok(await cupola(repo, "review", "1", "-c", "- 色が薄い\n- 字が小さい"));
    assert.match((await cupola(epic, "status")).stdout, /- 色が薄い\n\s*- 字が小さい/);
    ok(await cupola(epic, "sort", "none", "-n", "2", "-c", "読んだ"));
    ok(await cupola(epic, "ask", "何色ですか"));
    ok(await cupola(epic, "withdraw", "2", "-c", "決まった"));
    const late = await cupola(repo, "answer", "2", "青がいい", "-e", "1");
    assert.match(late.stderr, /言葉は記録しました/);
    assert.match((await cupola(epic, "status")).stdout, /問い 2 に: 青がいい/);
  });

  test("without an origin, words are taken while the AI has work not committed", async () => {
    const { repo, prototype } = await sealed({ origin: false });
    await write(join(prototype, "hello.js"), greet("途中"));
    ok(await cupola(repo, "review", "1", "-c", "急がないで"));
    assert.match((await cupola(prototype, "status")).stdout, /急がないで/);
    assert.equal(await readFile(join(prototype, "hello.js"), "utf8"), greet("途中"));
  });

  test("an origin that says no is not taken for someone else having been first", async () => {
    const repo = await project();
    const hook = join(repo, "../origin.git/hooks/pre-receive");
    await write(hook, "#!/bin/sh\necho main is protected >&2\nexit 1\n");
    await chmod(hook, 0o755);
    assert.match((await cupola(repo, "case", "一つ")).stderr, /main is protected/);
  });

  test("commits not pushed yet do not go along with a case", async () => {
    const repo = await project();
    await write(join(repo, "draft.txt"), "x\n");
    await commit(repo, "not for others yet");
    ok(await cupola(repo, "case", "一つ"));
    const files = await git(repo, "ls-tree", "-r", "--name-only", "origin/main");
    assert.match(files, /cases\/1\.md/);
    assert.doesNotMatch(files, /draft/);
    assert.match((await cupola(repo, "epic", "1", "x")).stderr, /push していないコミット/);
  });

  test("a clone that tried an older version is given the newest", async () => {
    const { repo, prototype } = await sealed();
    const other = join(repo, "../other");
    await git(repo, "clone", "-q", "../origin.git", other);
    await write(join(prototype, "hello.js"), greet("名無し"));
    await write(join(prototype, BRIEF), brief());
    await commit(prototype, "one");
    await offered(prototype);
    ok(await cupola(other, "try", "1"));
    await write(join(prototype, "hello.js"), `${greet("名無し")}// two\n`);
    await commit(prototype, "two");
    await offered(prototype);
    const version = await git(
      prototype,
      "log",
      "-1",
      "--format=%h",
      "--abbrev=7",
      "--",
      "hello.js",
    );
    assert.match((await cupola(other, "try", "1")).stdout, new RegExp(` -a ${version}`));
  });
});
