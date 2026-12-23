import { BEHAVIORS } from "./core/behavior.ts";
import { branchOf, folderOf, prototypeOf } from "./core/epic.ts";
import { type Ctx, type Facts, factsOf, followBase, foundWorktree, workAt } from "./epics.ts";
import { carryPaths, dropBranch, git, isClean, moveBranch, tip } from "./git.ts";

/**
 * Takes the documents of an approved prototype to the epic's branch, and nothing else: what people
 * agreed on goes on, the prototype's code stays behind. The epic is built there from then on.
 */
export async function agree(ctx: Ctx, f: Facts): Promise<Facts> {
  const branch = branchOf(f.epic);
  const at = await followBase(ctx, f);
  if (!at) {
    throw new Error(
      `合意の前の ${branch} に、${ctx.base} に無いコミットがあります。合意した文書を移せないので、取り除いてください`,
    );
  }
  const commit = await carryPaths(
    ctx.root,
    at,
    f.tip,
    [BEHAVIORS, folderOf(f.epic)],
    "cupola: 合意した文書",
  );
  if (!(await moveBranch(ctx.root, branch, at, commit)))
    throw new Error(`${branch} が動いたので、もう一度 cupola wait してください`);
  return factsOf(ctx, f.epic);
}

/**
 * Throws the prototype away once its epic is merged. Anything on it beyond what was approved, or
 * not committed, is someone's work and stays.
 */
export async function dropPrototype(ctx: Ctx, f: Facts): Promise<void> {
  const branch = prototypeOf(f.epic);
  const at = await tip(ctx.root, branch);
  if (!at) return;
  const work = await workAt(ctx.root, f.epic, at);
  const approved = f.reviews.some((r) => r.kind === "approve" && r.commit === work);
  const wt = await foundWorktree(ctx, branch);
  if (!approved || (wt && (wt === ctx.here || !(await isClean(wt))))) {
    console.log(`${branch} は残しました（要らなければ消してください）`);
    return;
  }
  if (wt) await git(ctx.root, ["worktree", "remove", wt]);
  await dropBranch(ctx.root, branch);
}
