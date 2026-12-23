import { dropPrototype } from "../agreement.ts";
import { type Ctx, factsOf, resolveEpic, show, syncedFacts, workplaceOf } from "../epics.ts";
import { fetch, git, isClean } from "../git.ts";
import { describeResult, green } from "../runner/run.ts";
import { testCheckout } from "./test.ts";

/**
 * Merges an epic built from its agreed documents into the base on a person's go-ahead: the time to merge is
 * theirs, since Cupola does not know when the base is released.
 */
export async function mergeCommand(ctx: Ctx, epicArg: string | undefined): Promise<void> {
  const epic = await resolveEpic(ctx, epicArg);
  let f = await syncedFacts(ctx, epic);
  if (f.stage === "merged") return console.log(`${epic.id} はもうマージされています`);
  if (!f.agreed)
    throw new Error(`${epic.id} はまだ文書に合意していません（approve と cupola wait）`);
  if (!f.built) throw new Error(`${epic.id} はまだ本実装がありません`);
  if (f.stage === "reworking")
    throw new Error(`${epic.id} は request changes を受けて直している途中です`);
  const wt = await workplaceOf(ctx, f);
  const result = await testCheckout(ctx, wt);
  if (!green(result)) {
    console.log(describeResult(result));
    throw new Error("テストが red なのでマージしません");
  }
  await show(ctx, f, "merge");
  await ctx.host.merge(f.branch, f.tip, ctx.base);
  f = await factsOf(ctx, epic);
  if (f.stage !== "merged")
    throw new Error(`${epic.id} をマージしたはずが、${ctx.base} に入っていません`);
  await show(ctx, f, undefined);
  if (await isClean(wt)) await git(ctx.root, ["worktree", "remove", wt]);
  await dropPrototype(ctx, f);
  await fetch(ctx.root);
  console.log(`${epic.id} を ${ctx.base} にマージしました`);
}
