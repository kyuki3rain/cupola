import { fetchBranches, git, pushBranch } from "../git.js";
import { fetchDefaultBranch } from "./merges.js";
import { epicBranch } from "./names.js";

/**
 * The branch work of an epic with several specs (docs/model.md, "Gates": where a spec merges).
 * Every repository a spec works in has the epic's branch, cut from its default branch; specs are
 * cut from it, merge into it at G2, and G3 merges it into the default branch. Branches take in
 * what they are cut from when it moved: textual conflicts are the AI's to resolve, behavioral
 * ones are reported; the CLI only does the merge and says which files conflict.
 */

const remoteRef = (branch: string) => `refs/remotes/origin/${branch}`;

/** Fetches a branch of origin; false when origin does not have it. */
async function fetchBranch(main: string, branch: string): Promise<boolean> {
  return (await fetchBranches(main, [branch])).has(branch);
}

/**
 * Makes sure origin has the epic's branch in this repository, from the default branch when it
 * has not (the hub has it from G1; another repository gets it with its first spec; a host that
 * deletes a merged branch takes it away, and it is made again). Returns the ref to cut from.
 */
export async function ensureEpicBranch(main: string, work: string): Promise<string> {
  const branch = epicBranch(work);
  if (!(await fetchBranch(main, branch))) {
    const base = await fetchDefaultBranch(main);
    await git(main, ["push", "--quiet", "origin", `${base.ref}:refs/heads/${branch}`]);
    await fetchBranch(main, branch);
  }
  return remoteRef(branch);
}

/**
 * Whether a spec's base (the epic's branch) has commits the spec's branch lacks, by origin's
 * branches as this checkout knows them. With `fetch` both are fetched first (one network call
 * each); without it nothing leaves the machine, and the answer is as fresh as the last fetch
 * (`cupola sync` fetches the branches of every open change). A missing branch is not ahead.
 */
export async function baseAhead(
  main: string,
  branch: string,
  base: string,
  opts: { fetch?: boolean } = {},
): Promise<boolean> {
  if (opts.fetch) {
    await fetchBranch(main, base);
    await fetchBranch(main, branch);
  }
  if (
    !(await succeeds(main, ["rev-parse", "-q", "--verify", remoteRef(base)])) ||
    !(await succeeds(main, ["rev-parse", "-q", "--verify", remoteRef(branch)]))
  )
    return false;
  return !(await succeeds(main, [
    "merge-base",
    "--is-ancestor",
    remoteRef(base),
    remoteRef(branch),
  ]));
}

/** The commit message of a base taken in by the CLI: plain, so that a reader of the history is not alarmed. */
export const takeInMessage = (ref: string): string =>
  `Take in ${ref.replace(/^refs\/remotes\/origin\//, "").replace(/^origin\//, "")} (done by the AI; no behavior of this spec changed except where the notes say)`;

export type TakeIn =
  /** Nothing to take in: the branch has everything its source has. */
  | { kind: "current" }
  /** Merged and pushed. */
  | { kind: "merged" }
  /** The merge stopped on these files, and is left in the worktree for the AI to resolve. */
  | { kind: "conflict"; files: string[] };

async function unmerged(worktree: string): Promise<string[]> {
  return (await git(worktree, ["diff", "--name-only", "--diff-filter=U"]))
    .split("\n")
    .filter((f) => f !== "");
}

async function succeeds(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

/**
 * Takes `from` (a branch of origin: the default branch, or the epic's) into the branch checked out
 * in `worktree`, and pushes it. A merge that stopped on conflicts stays in the worktree: asked again
 * once the files are resolved and staged, this finishes it (commits and pushes). An aborted merge
 * is `abortTakeIn`.
 */
export async function takeIn(
  worktree: string,
  branch: string,
  from: { ref: string },
): Promise<TakeIn> {
  if (await succeeds(worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])) {
    const files = await unmerged(worktree);
    if (files.length > 0) return { kind: "conflict", files };
    await git(worktree, ["commit", "--quiet", "--no-edit"]);
    await pushBranch(worktree, branch);
    return { kind: "merged" };
  }
  // The branch may have moved on origin since the worktree was made (the epic's branch takes in
  // the specs that merge into it): bring the worktree up to origin's before taking anything in.
  if (await fetchBranch(worktree, branch)) {
    const own = remoteRef(branch);
    if (
      !(await succeeds(worktree, ["merge-base", "--is-ancestor", own, "HEAD"])) &&
      (await succeeds(worktree, ["merge-base", "--is-ancestor", "HEAD", own]))
    )
      await git(worktree, ["merge", "--quiet", "--ff-only", own]);
  }
  if (await succeeds(worktree, ["merge-base", "--is-ancestor", from.ref, "HEAD"]))
    return { kind: "current" };
  try {
    await git(worktree, ["merge", "--quiet", "-m", takeInMessage(from.ref), from.ref]);
  } catch (error) {
    const files = await unmerged(worktree);
    if (files.length > 0) return { kind: "conflict", files };
    throw error;
  }
  await pushBranch(worktree, branch);
  return { kind: "merged" };
}

/** Gives up a merge that stopped on conflicts: the worktree is as it was. */
export async function abortTakeIn(worktree: string): Promise<void> {
  if (await succeeds(worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]))
    await git(worktree, ["merge", "--abort"]);
}
