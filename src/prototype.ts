import { prototypeOf } from "./core/epic.ts";
import { type Ctx, type Facts, foundWorktree, workAt } from "./epics.ts";
import { dropBranch, git, isClean, tip } from "./git.ts";

/**
 * Throws the prototype away once its epic is merged. Anything on it beyond what was agreed on, or
 * not committed, is someone's work and stays.
 */
export async function dropPrototype(ctx: Ctx, f: Facts): Promise<void> {
  const branch = prototypeOf(f.epic);
  const at = await tip(ctx.root, branch);
  if (!at) return;
  const agreed = (await workAt(ctx.root, f.epic, at)) === f.state.useCase;
  const wt = await foundWorktree(ctx, branch);
  if (!agreed || (wt && (wt === ctx.here || !(await isClean(wt))))) {
    console.log(`${branch} は残しました（要らなければ消してください）`);
    return;
  }
  if (wt) await git(ctx.root, ["worktree", "remove", wt]);
  await dropBranch(ctx.root, branch);
}
