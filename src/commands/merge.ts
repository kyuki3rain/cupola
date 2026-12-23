import { mergeRefusal } from "../core/flow.ts";
import {
  baseTipOf,
  type Ctx,
  factsOf,
  isBehind,
  resolveEpic,
  show,
  syncedFacts,
  workplaceOf,
} from "../epics.ts";
import { fetch, git, isClean } from "../git.ts";
import { dropPrototype } from "../prototype.ts";
import { mustBeReady } from "../ready.ts";

/**
 * Merges an epic whose finish was agreed on into the base on a person's go-ahead: the time to merge
 * is theirs, since Cupola does not know when the base is released.
 */
export async function mergeCommand(ctx: Ctx, epicArg: string | undefined): Promise<void> {
  const epic = await resolveEpic(ctx, epicArg);
  let f = await syncedFacts(ctx, epic);
  if (f.merged) return console.log(`${epic.id} はもうマージされています`);
  const why = mergeRefusal(f.state, f.head, await isBehind(ctx, f));
  if (why) throw new Error(`${epic.id}: ${why}`);
  const wt = await workplaceOf(ctx, f);
  await mustBeReady(ctx, f);
  await show(ctx, f);
  // That took a while: what was said, and where the base went, in the meantime counts too.
  const checked = f.head;
  f = await syncedFacts(ctx, epic);
  const onto = await baseTipOf(ctx);
  const now = f.head === checked ? undefined : "確かめている間に版が変わりました";
  const since = now ?? mergeRefusal(f.state, f.head, await isBehind(ctx, f));
  if (since || !onto) {
    await show(ctx, f);
    throw new Error(`${epic.id}: ${since ?? `ベースブランチ ${ctx.base} がありません`}`);
  }
  await ctx.host.merge(f.branch, f.tip, ctx.base, onto);
  f = await factsOf(ctx, epic);
  if (!f.merged) throw new Error(`${epic.id} をマージしたはずが、${ctx.base} に入っていません`);
  await show(ctx, f);
  if (await isClean(wt)) await git(ctx.root, ["worktree", "remove", wt]);
  await dropPrototype(ctx, f);
  await fetch(ctx.root);
  console.log(`${epic.id} を ${ctx.base} にマージしました`);
}
