import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { reviewCommand } from "../src/commands/review.ts";
import { context } from "../src/epics.ts";
import {
  approve,
  approved,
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

// Orders of events that broke a promise of spec/flow.qnt, played against the real commands.
describe("the promises of the flow", { concurrency: 3 }, () => {
  test("an approve of a red prototype, or of an unexplained change, is no agreement", async () => {
    const { repo, prototype } = await sealed();
    ok(await approve(repo));
    const red = await cupola(prototype, "wait");
    assert.equal(red.code, 1, red.stdout);
    assert.match(red.stderr, /通らない例/);

    await write(join(prototype, "hello.js"), greet("お客さま"));
    await write(join(prototype, BEHAVIOR), noName("お客さま"));
    await write(join(prototype, BRIEF), brief());
    await commit(prototype, "changed in silence");
    ok(await approve(repo));
    const silent = await cupola(prototype, "wait");
    assert.equal(silent.code, 1, silent.stdout);
    assert.match(silent.stderr, /hello\/no-name/);
  });

  test("only the version that was touched can be approved, and only while it is the newest", async () => {
    const { repo, prototype } = await sealed();
    const touched = (await git(prototype, "rev-parse", "HEAD")).slice(0, 7);
    assert.match((await cupola(repo, "review", "1", "-a")).stderr, /触った版が要ります/);
    assert.match((await cupola(repo, "review", "1", "-a", "-c", "いいね")).stderr, /触った版/);
    await write(join(prototype, "hello.js"), greet("名無し"));
    const dirty = (await cupola(repo, "try", "1")).stdout;
    assert.match(dirty, /まだ approve できる版ではありません/);
    assert.doesNotMatch(dirty, / -a /);
    await commit(prototype, "after the touch");
    const stale = await cupola(repo, "review", "1", "-a", touched);
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /今の版ではありません/);
    ok(await cupola(repo, "review", "1", "-c", "色"));
    ok(await approve(repo));
  });

  test("what is merged is what was tested, with its documents accounted for", async () => {
    const { repo, epic } = await approved();
    await git(epic, "commit", "-q", "--allow-empty", "-m", "red");
    await write(join(epic, "hello.js"), greet("名無し"));
    const dirty = await cupola(repo, "merge", "1");
    assert.equal(dirty.code, 1, dirty.stdout);
    assert.match(dirty.stderr, /未コミット/);

    await write(join(epic, "hello.js"), greet("お客さま"));
    await write(join(epic, BEHAVIOR), noName("お客さま"));
    await commit(epic, "green, but changed in silence");
    const silent = await cupola(repo, "merge", "1");
    assert.equal(silent.code, 1, silent.stdout);
    assert.match(silent.stderr, /hello\/no-name/);
  });

  test("a review that reaches the prototype after the agreement is not lost", async () => {
    const { repo, epic } = await approved();
    // What a review started before the agreement and written after it leaves behind.
    const file = ".cupola/epics/1-no-name/reviews/late.yaml";
    const late = `${epic}-prototype`;
    const work = await git(late, "log", "-1", "--format=%H", "--grep=^prototype$");
    await write(
      join(late, file),
      `kind: comment\ntext: 色も変えて\ncommit: ${work}\nby: koro\nat: 2099-01-01T00:00:00Z\nvia: cli\nref: cli-late\n`,
    );
    await commit(late, "cupola: review comment");
    await git(late, "push", "-q", "origin", "HEAD");
    assert.match((await cupola(epic, "wait")).stdout, /色も変えて/);
    assert.match(await git(repo, "grep", "色も変えて", "origin/epic/1-no-name"), /reviews/);
  });

  test("a review over work no wait has found ready takes the epic back from being mergeable", async () => {
    const { repo, epic } = await approved();
    await write(join(epic, "hello.js"), greet("名無し"));
    await commit(epic, "implement");
    await git(epic, "push", "-q", "origin", "HEAD");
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
    assert.deepEqual(held, [], "what people were shown stays mergeable");
    await git(epic, "commit", "-q", "--allow-empty", "-m", "halfway");
    await reviewCommand(ctx, args);
    assert.deepEqual(held, ["epic/1-no-name"]);
  });
});
