import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { reviewCommand } from "../src/commands/review.ts";
import { parseConfig } from "../src/config.ts";
import { context, resolveEpic, show, syncedFacts } from "../src/epics.ts";
import type { EpicView, Heard } from "../src/hosts/host.ts";
import {
  agreed,
  approve,
  BRIEF,
  brief,
  built,
  CONFIG,
  commit,
  cupola,
  expects,
  git,
  greet,
  MODEL,
  offered,
  ok,
  pin,
  project,
  RULES,
  rules,
  SCENARIOS,
  sealed,
  write,
} from "./support.ts";

// What the model leaves to the commands: where versions, branches and files come in.
describe("the promises of the flow", { concurrency: 4 }, () => {
  test("only the version on offer can be agreed to, and the words of a refused one stay", async () => {
    const { repo, prototype } = await sealed();
    await write(join(prototype, "hello.js"), greet("stranger"));
    await write(join(prototype, BRIEF), brief());
    await commit(prototype, "prototype");
    const early = (await git(prototype, "rev-parse", "HEAD")).slice(0, 7);
    assert.match((await cupola(repo, "review", "1", "-a")).stderr, /name the version you touched/);
    assert.match(
      (await cupola(repo, "review", "1", "-a", early)).stderr,
      /not offered for review yet/,
    );
    assert.doesNotMatch((await cupola(repo, "status", "1")).stdout, / -a /);
    await offered(prototype);
    await write(join(prototype, "hello.js"), `${greet("stranger")}// more\n`);
    await commit(prototype, "after the touch");
    const stale = await cupola(repo, "review", "1", "-a", early, "-c", "only fix the color");
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /not the newest version[\s\S]*words with it are recorded/);
    assert.match((await cupola(prototype, "wait")).stdout, /only fix the color/);
  });

  test("words said while the AI is at work are not lost, nor sorted unread", async () => {
    const { repo, epic } = await agreed();
    await write(join(epic, "notes.txt"), "half\n");
    ok(await cupola(repo, "review", "1", "-c", "the first"));
    await commit(epic, "work");
    ok(await cupola(repo, "review", "1", "-c", "the second"));
    const one = await cupola(epic, "sort", "none", "-n", "1", "-c", "read");
    assert.match(one.stderr, /said 2 things/);
    assert.match((await cupola(epic, "status")).stdout, /the first[\s\S]*the second/);
    ok(await cupola(epic, "sort", "none", "-n", "2", "-c", "read"));
    ok(await cupola(epic, "settle"));
    assert.equal(await readFile(join(epic, "notes.txt"), "utf8"), "half\n");
  });

  test("a fixed promise is rewritten only when said so, and loosened only on a yes", async () => {
    const { repo, epic } = await built();
    ok(await cupola(repo, "review", "1", "-r", "-c", "too strict"));
    ok(await cupola(epic, "sort", "behavior", "-n", "1", "-c", "loosen it"));
    await rules(epic, "promise b\n");
    assert.match((await cupola(epic, "settle")).stderr, /are rewritten: \.ael\/hello\.k/);
    assert.match((await cupola(epic, "settle", "--loosens")).stderr, /a person's consent/);
    ok(await cupola(epic, "ask", "May a be loosened to b?", "--loosens"));
    assert.match((await cupola(repo, "answer", "1", "sure", "-e", "1")).stderr, /--yes or --no/);
    ok(await cupola(repo, "answer", "1", "--yes", "-e", "1"));
    ok(await cupola(epic, "settle", "--loosens"));
    // What a person asked for by other words needs no yes of its own.
    ok(await cupola(repo, "review", "1", "-r", "-c", "c instead"));
    ok(await cupola(epic, "sort", "behavior", "-n", "1", "-c", "c"));
    await rules(epic, "promise c\n");
    ok(await cupola(epic, "settle", "--loosens", "-c", "c instead"));
    assert.match(await git(repo, "log", "-p", "refs/cupola-origin/1-no-name"), /asked: c instead/);
    // What was agreed on before is not agreed on any more.
    assert.match((await cupola(repo, "merge", "1")).stderr, /not agreed on yet/);
    ok(await offered(epic).then(() => approve(repo)));
    ok(await cupola(repo, "merge", "1"));
  });

  test("while what the product does today waits to be merged, that is what comes next", async () => {
    const { repo, epic } = await agreed();
    const next = async () => (await cupola(epic, "status")).stdout;
    assert.match(await next(), /work out the behavior/);
    await git(repo, "switch", "-qc", "capture/1-no-name");
    await write(join(repo, "today.txt"), "hello world\n");
    await commit(repo, "capture");
    assert.match(await next(), /today's behavior \(capture\/1-no-name\)/);
    ok(await cupola(epic, "ask", "Spaces?"));
    assert.match(await next(), /Spaces\?[\s\S]*Also waiting[\s\S]*capture\/1-no-name/);
    ok(await cupola(epic, "withdraw", "1", "-c", "settled"));
    assert.match((await offered(epic)).stdout, /Waiting for capture\/1-no-name to be accepted/);
    await git(repo, "switch", "-q", "main");
    await git(repo, "merge", "-q", "--no-ff", "--no-edit", "capture/1-no-name");
    await git(repo, "push", "-q", "origin", "main");
    assert.match(await next(), /First merge it into .*\n.*work out the behavior/);
    const now = await cupola(epic, "wait");
    ok(now);
    assert.match(now.stdout, /First merge it into/);
    await git(epic, "fetch", "-q", "origin");
    await git(epic, "merge", "-q", "--no-edit", "origin/main");
    assert.doesNotMatch(await next(), /merge it into/);
  });

  test("after the behavior is settled only links to tests may be added", async () => {
    const { epic } = await agreed();
    await rules(epic, "promise a\n");
    ok(await cupola(epic, "settle"));
    await write(join(epic, "test.sh"), expects("stranger"));
    await write(join(epic, "hello.js"), greet("stranger"));
    const link = 'impl.Bind(ref.requirement("a")) { verified_by = [impl.file("test.sh")] }\n';
    await write(join(epic, RULES), `promise a\n${link}`);
    await pin(epic, MODEL, "test.sh");
    await commit(epic, "a test for it");
    await offered(epic);
    const stopped = async (path: string, text: string, why: RegExp) => {
      await write(join(epic, path), text);
      await commit(epic, "more");
      assert.match((await cupola(epic, "wait")).stderr, why);
      await git(epic, "revert", "--no-edit", "HEAD");
    };
    await stopped(RULES, `promise b\n${link}`, /has changed: \.ael\/hello\.k/);
    await stopped(MODEL, "// weaker\n", /has changed: \.quintael\/models\/hello\.qnt/);
    await stopped(".ael/ael.pins", "{}", /has changed: requirement\.a \.quintael/);
    await offered(epic);
  });

  test("the finish is not offered without the product's tests", async () => {
    const { epic } = await agreed();
    await write(join(epic, ".cupola/config.yaml"), CONFIG.replace("test: sh test.sh\n", ""));
    await commit(epic, "no tests");
    ok(await cupola(epic, "settle"));
    assert.match((await cupola(epic, "wait")).stderr, /Write test in/);
  });

  test("status tells a person how to answer each question", async () => {
    const { repo, epic } = await agreed();
    ok(await cupola(epic, "ask", "What if it is only spaces?"));
    ok(await cupola(epic, "ask", "May a be loosened?", "--loosens"));
    const { stdout } = await cupola(repo, "status", "1");
    assert.match(
      stdout,
      /cupola answer 1 "…" -e 1-no-name\n {2}cupola answer 2 <--yes \| --no> -e/,
    );
  });

  test("questions put at once can be answered in any order, one of loosening among them", async () => {
    const { repo, epic } = await agreed();
    ok(await cupola(epic, "ask", "What if it is only spaces?"));
    ok(await cupola(epic, "ask", "May a be loosened?", "--loosens"));
    ok(await cupola(repo, "answer", "1", "as with none", "-e", "1"));
    ok(await cupola(repo, "answer", "2", "--yes", "-e", "1"));
    ok(await cupola(epic, "sort", "behavior", "-n", "1", "-c", "make it the same"));
    ok(await cupola(epic, "settle", "--loosens"));
  });

  test("test cases left from before a change are made anew, not fixed as they are", async () => {
    const { epic } = await agreed();
    await write(
      join(epic, ".cupola/config.yaml"),
      `${CONFIG.replace(/^generate.*\n/m, "")}generate: cp .ael/hello.k cases\n`,
    );
    await write(join(epic, "cases"), "promise a\n");
    await rules(epic, "promise b\n");
    assert.match((await cupola(epic, "settle")).stderr, /test cases were out of date/);
    assert.equal(await readFile(join(epic, "cases"), "utf8"), "promise b\n");
    assert.match((await cupola(epic, "settle")).stderr, /uncommitted/);
    await commit(epic, "made anew");
    ok(await cupola(epic, "settle"));
  });

  test("what is given to touch is what was fixed, on the newest base", async () => {
    const { repo, epic } = await built();
    ok(await approve(repo));
    ok(await cupola(repo, "case", "something else"));
    await git(repo, "pull", "-q", "--ff-only", "origin", "main");
    await write(join(repo, "other.txt"), "other\n");
    await commit(repo, "elsewhere");
    await git(repo, "push", "-q", "origin", "main");
    assert.match((await cupola(repo, "merge", "1")).stderr, /has gone on/);
    await git(epic, "fetch", "-q", "origin");
    await git(epic, "merge", "-q", "--no-edit", "origin/main");
    assert.match((await cupola(repo, "merge", "1")).stderr, /version changed/);
    await rules(epic, "promise a\npromise c\n");
    assert.match((await cupola(epic, "wait")).stderr, /cupola reopen/);
    ok(await cupola(epic, "reopen", "-c", "add c"));
    ok(await cupola(epic, "settle"));
    await offered(epic);
    ok(await approve(repo));
    // A new case changes no product: nobody has to touch the epic again for it.
    ok(await cupola(repo, "case", "something else again"));
    ok(await cupola(repo, "merge", "1"));
  });

  test("back to the use cases, the documents go along and what was built stays", async () => {
    const { repo, epic, prototype } = await built();
    await write(join(epic, BRIEF), brief("- Made it stranger."));
    await commit(epic, "brief");
    ok(await cupola(repo, "review", "1", "-c", "This is not what I want"));
    const sorted = await cupola(epic, "sort", "use-case", "-n", "1", "-c", "make it anew");
    ok(sorted);
    assert.match(sorted.stdout, /the use case stage[\s\S]*prototype/);
    assert.match(await readFile(join(prototype, BRIEF), "utf8"), /Made it stranger/);
    await write(join(prototype, ".cupola/run.md"), "node rough.js\n");
    await write(join(prototype, "why.txt"), "again\n");
    await commit(prototype, "again");
    await offered(prototype);
    ok(await approve(repo));
    assert.match((await cupola(epic, "status")).stdout, /the behavior stage/);
    assert.ok(!existsSync(join(epic, ".cupola/run.md")), "the implementation keeps its own");
    assert.match(await readFile(join(epic, "hello.js"), "utf8"), /stranger/);
    assert.match(await readFile(join(epic, SCENARIOS), "utf8"), /stranger/);
    const record = await git(repo, "ls-remote", "origin", "refs/cupola/*");
    assert.match(record, /refs\/cupola\/1-no-name$/);
    assert.doesNotMatch(await git(epic, "log", "--format=%s"), /^cupola: (offer|approve|sort)/m);
  });

  test("a review on the pull request counts like one given here, once", async () => {
    const { repo, prototype } = await sealed();
    await write(join(prototype, "hello.js"), greet("stranger"));
    await write(join(prototype, BRIEF), brief());
    await commit(prototype, "prototype");
    const early = await git(prototype, "rev-parse", "HEAD~1");
    await offered(prototype);
    // On GitHub a review names the branch's newest commit.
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
    review(early, "only the color", "review-1");
    const refused = await syncedFacts(ctx, epic);
    assert.equal(refused.state.stage, "use-case");
    assert.deepEqual(
      refused.state.unsorted.map((w) => w.text),
      ["only the color"],
    );
    review(newest, "", "review-2");
    const agreed = await syncedFacts(ctx, epic);
    assert.equal(agreed.state.stage, "behavior");
    assert.equal((await syncedFacts(ctx, epic)).events.length, agreed.events.length);
  });

  test("words that reach the prototype after the agreement are not lost", async () => {
    const { epic, prototype } = await agreed();
    ok(await cupola(prototype, "review", "-c", "change the color too"));
    assert.match((await cupola(epic, "wait")).stdout, /change the color too/);
    ok(await cupola(epic, "sort", "none", "-n", "1", "-c", "in the next case"));
    assert.doesNotMatch((await cupola(epic, "status")).stdout, /change the color too/);
  });

  test("something written on the epic's branch before the agreement stops it", async () => {
    const { repo, epic, prototype } = await sealed();
    await write(join(prototype, "hello.js"), greet("stranger"));
    await write(join(prototype, BRIEF), brief());
    await commit(prototype, "prototype");
    await offered(prototype);
    await git(repo, "worktree", "add", "-q", epic, "epic/1-no-name");
    await git(epic, "commit", "-q", "--allow-empty", "-m", "aside");
    assert.match((await approve(repo)).stderr, /epic\/1-no-name has commits that are not in main/);
  });

  test("words over an agreed finish take the epic back from being mergeable", async () => {
    const { repo, epic } = await built();
    const held: string[] = [];
    const ctx = await context(repo);
    ctx.host.hold = async (branch) => void held.push(branch);
    const args = {
      epic: "1",
      comment: "color",
      scenario: undefined,
      approve: undefined,
      requestChanges: false,
    };
    await reviewCommand(ctx, args);
    assert.deepEqual(held, [], "what people were shown stays as it is");
    ok(await cupola(epic, "sort", "none", "-n", "1", "-c", "read"));
    ok(await approve(repo));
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
      assert.match(r.stdout, /could not be removed[\s\S]*Merged/);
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
    ok(await cupola(repo, "review", "1", "-c", "fix the wording"));
    const unread = await shown();
    assert.equal(unread?.ready, false);
    assert.match(unread?.status ?? "", /do not merge yet/);
    assert.deepEqual(held, ["epic/1-no-name"]);
    ok(await cupola(epic, "sort", "none", "-n", "1", "-c", "nothing to change"));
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
    await arm(`${CUPOLA} review 1 -c "wait"`);
    assert.match((await cupola(epic, "settle")).stderr, /not sorted yet/);
    ok(await cupola(epic, "sort", "none", "-n", "1", "-c", "read"));
    ok(await cupola(epic, "settle"));
  });

  test("what is said, or enters the base, while a merge is checked stops it", async () => {
    const { repo, epic } = await agreed();
    const arm = await during(epic, repo);
    await rules(epic, "promise a\n");
    ok(await cupola(epic, "settle"));
    await write(join(epic, "test.sh"), expects("stranger"));
    await write(join(epic, "hello.js"), greet("stranger"));
    await commit(epic, "implement");
    await offered(epic);
    ok(await approve(repo));
    const main = await git(repo, "rev-parse", "origin/main");
    await arm(`${CUPOLA} review 1 -r -c "wait after all"`);
    assert.match((await cupola(repo, "merge", "1")).stderr, /not sorted yet/);
    ok(await cupola(epic, "sort", "none", "-n", "1", "-c", "waited"));
    await offered(epic);
    ok(await approve(repo));
    await arm(
      "echo x > other.txt\ngit add other.txt\ngit commit -qm other\ngit push -q origin main",
    );
    assert.match((await cupola(repo, "merge", "1")).stderr, /has gone on/);
    await git(repo, "fetch", "-q");
    assert.equal(await git(repo, "rev-parse", "origin/main~1"), main, "nothing was merged");
    // Whoever waits for the merge is told to take the base in, since nobody can merge it so.
    const told = await cupola(epic, "wait");
    assert.equal(told.code, 0, told.stderr);
    assert.match(told.stdout, /has gone on[\s\S]*Merge it into/);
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
    assert.match((await cupola(epic, "wait")).stderr, /is gone: .ael\/約束.k/);
    ok(await cupola(epic, "reopen", "-c", "merge it again"));
    assert.match((await cupola(epic, "settle")).stderr, /are rewritten: .ael\/約束.k/);
    await write(join(epic, ".ael/約束.k"), "promise b\n");
    await commit(epic, "put back");
    ok(await cupola(epic, "settle"));
    await offered(epic);
  });

  test("a yes with a word added is still a yes, once the word is read", async () => {
    const { repo, epic } = await built();
    ok(await cupola(epic, "ask", "May it be dropped?", "--loosens"));
    ok(await cupola(repo, "answer", "1", "yes, that is fine", "--yes", "-e", "1"));
    ok(await cupola(epic, "sort", "behavior", "-n", "1", "-c", "do so"));
    await rules(epic, "");
    ok(await cupola(epic, "settle", "--loosens"));
  });

  test("nothing a person writes on the command line is dropped in silence", async () => {
    const { repo, epic } = await agreed();
    ok(await cupola(epic, "ask", "How many minutes?"));
    ok(await cupola(repo, "answer", "1", "30 minutes", "-c", "but only admins", "-e", "1"));
    assert.match((await cupola(epic, "status")).stdout, /30 minutes[\s\S]*but only admins/);
    assert.match(
      (await cupola(repo, "review", "1", "-c", "the color", "is faint")).stderr,
      /Too many arguments/,
    );
    assert.match((await cupola(repo, "merge", "1", "-c", "go ahead")).stderr, /has no --comment/);
    ok(await cupola(repo, "review", "1", "-c", "- the color is faint\n- the text is small"));
    assert.match(
      (await cupola(epic, "status")).stdout,
      /- the color is faint\n\s*- the text is small/,
    );
    ok(await cupola(epic, "sort", "none", "-n", "2", "-c", "read"));
    ok(await cupola(epic, "ask", "Which color?"));
    ok(await cupola(epic, "withdraw", "2", "-c", "settled"));
    const late = await cupola(repo, "answer", "2", "blue", "-e", "1");
    assert.match(late.stderr, /words with it are recorded/);
    assert.match((await cupola(epic, "status")).stdout, /To question 2: blue/);
  });

  test("without an origin, words are taken while the AI has work not committed", async () => {
    const { repo, prototype } = await sealed({ origin: false });
    await write(join(prototype, "hello.js"), greet("halfway"));
    ok(await cupola(repo, "review", "1", "-c", "take your time"));
    assert.match((await cupola(prototype, "status")).stdout, /take your time/);
    assert.equal(await readFile(join(prototype, "hello.js"), "utf8"), greet("halfway"));
  });

  test("what Cupola says is in the language the project is set to, in every worktree", async () => {
    const { repo, epic } = await agreed();
    await write(join(repo, ".cupola/config.yaml"), `language: ja\n${CONFIG}`);
    assert.match((await cupola(epic, "status")).stdout, /ふるまいのステージ[\s\S]*次: /);
    assert.match((await cupola(repo, "nothing")).stderr, /知らないコマンド/);
    assert.match((await cupola(join(repo, ".."), "nothing")).stderr, /Unknown command/);
  });

  test("a repository is set up in the language that is asked for", async () => {
    const repo = await project();
    await git(repo, "rm", "-q", ".cupola/config.yaml");
    const made = await cupola(repo, "init", "--language", "ja");
    ok(made);
    assert.match(made.stdout, /作成: \.cupola\/config\.yaml/);
    const config = await readFile(join(repo, ".cupola/config.yaml"), "utf8");
    assert.match(config, /^language: ja .*人が読むもの/);
    assert.equal(parseConfig(config).language, "ja");
    assert.match((await cupola(repo, "init")).stdout, /そのまま|次: /);
  });

  test("an origin that says no is not taken for someone else having been first", async () => {
    const repo = await project();
    const hook = join(repo, "../origin.git/hooks/pre-receive");
    await write(hook, "#!/bin/sh\necho main is protected >&2\nexit 1\n");
    await chmod(hook, 0o755);
    assert.match((await cupola(repo, "case", "one")).stderr, /main is protected/);
  });

  test("commits not pushed yet do not go along with a case", async () => {
    const repo = await project();
    await write(join(repo, "draft.txt"), "x\n");
    await commit(repo, "not for others yet");
    ok(await cupola(repo, "case", "one"));
    const files = await git(repo, "ls-tree", "-r", "--name-only", "origin/main");
    assert.match(files, /cases\/1\.md/);
    assert.doesNotMatch(files, /draft/);
    assert.match((await cupola(repo, "epic", "1", "x")).stderr, /commits that are not pushed/);
  });

  test("a clone that tried an older version is given the newest", async () => {
    const { repo, prototype } = await sealed();
    const other = join(repo, "../other");
    await git(repo, "clone", "-q", "../origin.git", other);
    await write(join(prototype, "hello.js"), greet("stranger"));
    await write(join(prototype, BRIEF), brief());
    await commit(prototype, "one");
    await offered(prototype);
    ok(await cupola(other, "status", "1"));
    await write(join(prototype, "hello.js"), `${greet("stranger")}// two\n`);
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
    assert.match((await cupola(other, "status", "1")).stdout, new RegExp(` -a ${version}`));
  });
});
