import { type Ctx, factsOf, resolveEpic, show, syncedFacts, worktreeOf } from "../epics.ts";
import { fetch, git, isClean } from "../git.ts";
import { describeResult, green } from "../runner/run.ts";
import { testCheckout } from "./test.ts";

/**
 * Merges an approved, refactored epic into the base on a person's go-ahead: the time to merge is
 * theirs, since Cupola does not know when the base is released.
 */
export async function mergeCommand(ctx: Ctx, epicArg: string | undefined): Promise<void> {
  const epic = await resolveEpic(ctx, epicArg);
  let f = await syncedFacts(ctx, epic);
  if (f.stage === "merged") return console.log(`${epic.id} はもうマージされています`);
  if (f.stage !== "refactor") throw new Error(`${epic.id} はまだ approve されていません`);
  const wt = await worktreeOf(ctx, epic);
  const result = await testCheckout(ctx, wt);
  if (!green(result)) {
    console.log(describeResult(result));
    throw new Error("テストが red なのでマージしません");
  }
  await show(ctx, f, "merge");
  await ctx.host.merge(epic, f.tip, ctx.base);
  f = await factsOf(ctx, epic);
  if (f.stage !== "merged")
    throw new Error(`${epic.id} をマージしたはずが、${ctx.base} に入っていません`);
  await show(ctx, f, undefined);
  if (await isClean(wt)) await git(ctx.root, ["worktree", "remove", wt]);
  await fetch(ctx.root);
  console.log(`${epic.id} を ${ctx.base} にマージしました`);
}
