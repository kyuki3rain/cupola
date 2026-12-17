import { basename, dirname, join } from "node:path";
import { addWorktree, existingWorktree } from "../commands/worktree.js";
import { git } from "../git.js";
import { dirtyPaths } from "./checks.js";

/** Where the worktrees of a repository are made: next to it, as the old method does. */
export function worktreePath(main: string, name: string): string {
  return join(dirname(main), `${basename(main)}.worktrees`, name);
}

/**
 * The worktree of a branch, made when it is not there: the branch is origin's
 * when origin has it, else a new one from origin's default branch.
 */
export async function ensureWorktree(
  main: string,
  branch: string,
  name: string,
  opts: { from?: string } = {},
): Promise<string> {
  const found = await existingWorktree(main, branch);
  if (found) return found;
  const path = worktreePath(main, name);
  await addWorktree(main, path, branch, opts.from ? { from: opts.from } : {});
  return path;
}

/** Removes the worktree of a branch and the local branch; says what it removed. */
export async function removeTree(main: string, branch: string): Promise<string[]> {
  const removed: string[] = [];
  const path = await existingWorktree(main, branch);
  if (path) {
    // Forced: a worktree of finished work holds build output nobody keeps.
    await git(main, ["worktree", "remove", "--force", path]);
    removed.push(`worktree ${path}`);
  }
  try {
    await git(main, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    await git(main, ["branch", "-D", branch]);
    removed.push(`branch ${branch}`);
  } catch {
    // No local branch.
  }
  return removed;
}

/** What tidying would remove: the worktree and the local branch of the branch, when they exist. */
export async function treeLeft(main: string, branch: string): Promise<boolean> {
  if (await existingWorktree(main, branch)) return true;
  return git(main, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(
    () => true,
    () => false,
  );
}

/**
 * Refuses a phase's outcome while its work is not on origin: every phase commits and pushes before it
 * writes its outcome, since the next phase is a fresh agent that may start from origin. Checked here so
 * that the skills' instruction is a fact, not a hope. A branch with no worktree here has nothing to check.
 */
export async function assertPushed(main: string, branch: string): Promise<void> {
  const tree = await existingWorktree(main, branch);
  if (!tree) return;
  const dirty = await git(tree, ["status", "--porcelain"]);
  if (dirty !== "") {
    const paths = dirtyPaths(dirty);
    throw new Error(
      `${tree} has uncommitted changes (${paths.length} paths, e.g. ${paths[0]}): commit and push them, then record the outcome again`,
    );
  }
  const ahead = await git(tree, ["rev-list", "--count", "HEAD", "--not", "--remotes=origin"]);
  if (ahead !== "0")
    throw new Error(
      `${branch} has ${ahead} commit(s) origin does not have: push them (git push origin HEAD:refs/heads/${branch}), then record the outcome again`,
    );
}
