import { git } from "../git.js";
import { fetchDefaultBranch } from "./merges.js";

/**
 * A warning when the checkout on the default branch is behind origin's (so that what a person or the
 * AI reads and starts from is stale), or undefined: it is current, it is on another branch (an
 * epic's worktree), or origin cannot be asked (offline: nothing is said). Cheap: one quiet fetch of
 * the default branch, which the commands that read the state do anyway.
 */
export async function checkoutBehind(root: string): Promise<string | undefined> {
  try {
    const base = await fetchDefaultBranch(root);
    if ((await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])) !== base.name) return undefined;
    const behind = Number(await git(root, ["rev-list", "--count", `HEAD..${base.ref}`]));
    if (!Number.isFinite(behind) || behind <= 0) return undefined;
    return `your checkout is ${behind} commit${behind === 1 ? "" : "s"} behind origin/${base.name}: run \`git pull --ff-only\` before starting`;
  } catch {
    return undefined;
  }
}
