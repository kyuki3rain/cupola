import { loadBeta } from "../beta.ts";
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
import { dropWorktree, fetch, isClean } from "../git.ts";
import { dropPrototype } from "../prototype.ts";
import { mustBeReady } from "../ready.ts";
import { t } from "../say.ts";

/**
 * Merges an epic whose finish was agreed on into the base on a person's go-ahead: the time to merge
 * is theirs, since Cupola does not know when the base is released.
 */
export async function mergeCommand(ctx: Ctx, epicArg: string | undefined): Promise<void> {
  const epic = await resolveEpic(ctx, epicArg);
  let f = await syncedFacts(ctx, epic);
  if (f.merged)
    return console.log(t(`${epic.id} is merged already`, `${epic.id} はもうマージされています`));
  const why = mergeRefusal(f.state, f.head, await isBehind(ctx, f));
  if (why) throw new Error(`${epic.id}: ${why}`);
  const wt = await workplaceOf(ctx, f);
  // Before the product's own tests, which may take minutes.
  await show(ctx, f);
  await ctx.host.mayMerge(f.branch);
  await mustBeReady(ctx, f);
  await show(ctx, f);
  // That took a while: what was said, and where the base went, in the meantime counts too.
  const checked = f.head;
  f = await syncedFacts(ctx, epic);
  const onto = await baseTipOf(ctx);
  const now =
    f.head === checked
      ? undefined
      : t(
          "The version changed while it was being checked",
          "確かめている間にバージョンが変わりました",
        );
  const since = now ?? mergeRefusal(f.state, f.head, await isBehind(ctx, f));
  if (since || !onto) {
    await show(ctx, f);
    throw new Error(
      `${epic.id}: ${since ?? t(`There is no base branch ${ctx.base}`, `ベースブランチ ${ctx.base} がありません`)}`,
    );
  }
  await ctx.host.merge(f.branch, f.tip, ctx.base, onto);
  f = await factsOf(ctx, epic);
  if (!f.merged)
    throw new Error(
      t(
        `${epic.id} should be merged by now, but it is not in ${ctx.base}`,
        `${epic.id} をマージしたはずが、${ctx.base} に入っていません`,
      ),
    );
  await show(ctx, f);
  if (await isClean(wt)) await dropWorktree(ctx.root, wt);
  await dropPrototype(ctx, f);
  await fetch(ctx.root);
  console.log(
    t(`Merged ${epic.id} into ${ctx.base}`, `${epic.id} を ${ctx.base} にマージしました`),
  );
  const more = (await loadBeta())?.afterMerge(ctx, epic.id);
  if (more) console.log(more);
}
