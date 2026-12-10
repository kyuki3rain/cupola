import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { git, originDefaultBranch } from "../git.js";
import type { Change } from "../host/host.js";
import { codeHostAt } from "../host/index.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { mainCheckout, workspace } from "../workspace.js";

/**
 * The branch of work done outside the flow (setting a project up, an ADR, a steering change):
 * the name the skills give it, under `cupola/`.
 */
export function branchOf(name: string): string {
  assertName(name);
  return `cupola/${name}`;
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Names are kebab-case: they become a branch and a directory. */
export function assertName(name: string | undefined): asserts name is string {
  if (name === undefined || !NAME.test(name))
    throw new Error(`${JSON.stringify(name)} is not a name (kebab-case)`);
}

/** The main checkout the work is done in: the component's repository, or this one. */
async function checkoutFor(io: Io, component: string | undefined): Promise<string> {
  if (component === undefined) return mainCheckout(await repoRoot(io.cwd));
  const ws = await workspace(io);
  return ws.checkout(ws.repoOf(component)).main;
}

const prunedAt = new Map<string, Promise<void>>();

export async function existingWorktree(cwd: string, branch: string): Promise<string | undefined> {
  // Forget worktrees whose directories were deleted, so a missing path is never returned.
  // Once per checkout in a run: every lookup of every work asked it, and it is not a thing that changes in between.
  let pruned = prunedAt.get(cwd);
  if (!pruned) {
    pruned = git(cwd, ["worktree", "prune"]).then(() => undefined);
    prunedAt.set(cwd, pruned);
  }
  await pruned;
  const list = await git(cwd, ["worktree", "list", "--porcelain"]);
  let path: string | undefined;
  for (const line of list.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    if (line === `branch refs/heads/${branch}`) return path;
  }
  return undefined;
}

export async function hasRef(cwd: string, ref: string): Promise<boolean> {
  try {
    await git(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Adds a worktree of `branch` at `path`: the local branch, origin's, or a new
 * branch from `from` (origin's default branch when not given).
 */
export async function addWorktree(
  main: string,
  path: string,
  branch: string,
  opts: { from?: string | undefined },
): Promise<void> {
  if (existsSync(path)) throw new Error(`${path} exists but is not the worktree of ${branch}`);
  const remotes = (await git(main, ["remote"])).split("\n");
  let onOrigin = false;
  if (remotes.includes("origin")) {
    try {
      await git(main, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
      onOrigin = true;
    } catch (error) {
      // Exit code 2: origin is reachable and the branch is not on it. Anything else
      // must stop: creating the branch afresh would fork someone else's progress.
      if ((error as { code?: number }).code !== 2) {
        throw new Error(
          `cannot reach origin to look for ${branch}; try again when it is reachable`,
        );
      }
    }
    if (onOrigin) {
      await git(main, [
        "fetch",
        "--quiet",
        "origin",
        `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
      ]);
    }
  }
  if (await hasRef(main, `refs/heads/${branch}`)) {
    await git(main, ["worktree", "add", "--quiet", path, branch]);
  } else if (onOrigin) {
    await git(main, [
      "worktree",
      "add",
      "--quiet",
      "--track",
      "-b",
      branch,
      path,
      `origin/${branch}`,
    ]);
  } else {
    let from = opts.from;
    if (!from) {
      const base = await originDefaultBranch(main);
      if (!base)
        throw new Error(
          "cannot tell origin's default branch; name the starting point with --from <ref>",
        );
      await git(main, ["fetch", "--quiet", "origin", base]);
      from = `origin/${base}`;
    }
    await git(main, ["worktree", "add", "--quiet", "--no-track", "-b", branch, path, from]);
  }
}

/**
 * `cupola worktree <name>`: creates or finds the worktree of work done outside the flow, on its
 * branch `cupola/<name>`, next to the repository (`<repo>.worktrees/<name>`), and prints its
 * path. A new branch starts from `--from`, or origin's default branch.
 */
export async function worktree(
  io: Io,
  name: string | undefined,
  opts: { json: boolean; from?: string | undefined; component?: string | undefined },
): Promise<number> {
  assertName(name);
  const branch = branchOf(name);
  const main = await checkoutFor(io, opts.component);
  let path = await existingWorktree(main, branch);
  let created = false;
  if (!path) {
    path = join(dirname(main), `${basename(main)}.worktrees`, name);
    await addWorktree(main, path, branch, { from: opts.from });
    created = true;
  }
  io.out(opts.json ? JSON.stringify({ path, branch, created }) : path);
  return 0;
}

/**
 * `cupola worktree <name> --remove`: removes the worktree and the local branch of work whose
 * change is merged or closed (or whose commits are all on origin's default branch). A worktree
 * with uncommitted changes, or a branch with commits nobody has, is kept.
 */
export async function worktreeRemove(
  io: Io,
  name: string | undefined,
  opts: { json: boolean; component?: string | undefined },
): Promise<number> {
  assertName(name);
  const branch = branchOf(name);
  const main = await checkoutFor(io, opts.component);
  const host = await (io.host ? Promise.resolve(io.host(main)) : codeHostAt(main));
  const change = await host?.findChange(branch);
  if (change?.state === "open") {
    throw new Error(
      `${name}'s change is open (${change.url}); worktrees are removed after the merge`,
    );
  }
  const path = await existingWorktree(main, branch);
  if (path) {
    const rel = relative(path, resolve(io.cwd));
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      throw new Error(`this command runs inside ${path}; run it from ${main}`);
    }
    if ((await git(path, ["status", "--porcelain"])) !== "")
      throw new Error(`${path} has uncommitted changes; commit or discard them first`);
  }
  const local = (await hasRef(main, `refs/heads/${branch}`))
    ? await git(main, ["rev-parse", `refs/heads/${branch}`])
    : undefined;
  if (local && !(await holds(main, change, local))) {
    throw new Error(
      `${branch} has commits that are not on origin's default branch or in its change; push them or drop them first`,
    );
  }
  if (path) await git(main, ["worktree", "remove", path]);
  if (local) await git(main, ["branch", "-D", branch]);
  io.out(
    opts.json
      ? JSON.stringify({ removed: path ?? null, branchDeleted: local !== undefined })
      : path
        ? `removed ${path}${local ? ` and the local branch ${branch}` : ""}`
        : local
          ? `removed the local branch ${branch} (no worktree was left)`
          : `nothing to remove: ${name} has no worktree here (already removed)`,
  );
  return 0;
}

/**
 * Whether every commit of the local branch is kept elsewhere: in the closed or merged change, or
 * on origin's default branch. When neither can be checked, the answer is no.
 */
async function holds(main: string, change: Change | undefined, local: string): Promise<boolean> {
  if (change?.head === local) return true;
  const contains = async (ref: string) => {
    try {
      await git(main, ["merge-base", "--is-ancestor", local, ref]);
      return true;
    } catch {
      return false;
    }
  };
  if (change) {
    try {
      await git(main, ["fetch", "--quiet", "origin", `refs/pull/${change.number}/head`]);
      if (await contains("FETCH_HEAD")) return true;
    } catch {
      // not a GitHub remote, or unreachable
    }
  }
  const base = await originDefaultBranch(main);
  if (!base) return false;
  try {
    await git(main, ["fetch", "--quiet", "origin", base]);
  } catch {
    return false;
  }
  return contains("FETCH_HEAD");
}
