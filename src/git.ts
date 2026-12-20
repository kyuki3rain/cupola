import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { must, run } from "./exec.ts";

const ZERO = "0000000000000000000000000000000000000000";

export const git = (cwd: string, args: string[], input?: string) =>
  must("git", args, input === undefined ? { cwd } : { cwd, input });

/** The root of the checkout `cwd` is in (possibly a worktree). */
export const rootOf = (cwd: string) => git(cwd, ["rev-parse", "--show-toplevel"]);

/** The main checkout of the repository, whichever worktree `cwd` is in. */
export async function mainCheckout(cwd: string): Promise<string> {
  const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return basename(common) === ".git" ? dirname(common) : rootOf(cwd);
}

export async function hasOrigin(cwd: string): Promise<boolean> {
  return (await git(cwd, ["remote"])).split("\n").includes("origin");
}

/** A ref's commit, or undefined when it does not exist. */
export async function sha(cwd: string, ref: string): Promise<string | undefined> {
  const r = await run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd });
  return r.code === 0 ? r.stdout.trim() : undefined;
}

export async function isAncestor(cwd: string, a: string, b: string): Promise<boolean> {
  return (await run("git", ["merge-base", "--is-ancestor", a, b], { cwd })).code === 0;
}

/** Brings origin's branches up to date; a repository without origin has nothing to fetch. */
export async function fetch(cwd: string): Promise<void> {
  if (await hasOrigin(cwd)) await git(cwd, ["fetch", "--quiet", "--prune", "origin"]);
}

/**
 * Where a branch stands: origin's copy when there is an origin (everyone writes there), else the
 * local branch. Fetch first.
 */
export async function tip(cwd: string, branch: string): Promise<string | undefined> {
  if (await hasOrigin(cwd)) {
    const remote = await sha(cwd, `refs/remotes/origin/${branch}`);
    const local = await sha(cwd, `refs/heads/${branch}`);
    // Unpushed commits of this checkout are still the newest word on the branch.
    if (remote && local && local !== remote && (await isAncestor(cwd, remote, local))) return local;
    return remote ?? local;
  }
  return sha(cwd, `refs/heads/${branch}`);
}

/** origin's default branch, when it can be told. */
export async function originDefault(cwd: string): Promise<string | undefined> {
  if (!(await hasOrigin(cwd))) return undefined;
  const head = await run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd });
  if (head.code === 0) return head.stdout.trim().replace(/^origin\//, "");
  const ls = await run("git", ["ls-remote", "--symref", "origin", "HEAD"], { cwd });
  return /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(ls.stdout)?.[1];
}

export async function currentBranch(cwd: string): Promise<string | undefined> {
  const r = await run("git", ["symbolic-ref", "--short", "HEAD"], { cwd });
  return r.code === 0 ? r.stdout.trim() : undefined;
}

export async function userName(cwd: string): Promise<string> {
  const r = await run("git", ["config", "user.name"], { cwd });
  return r.stdout.trim() || "unknown";
}

interface Worktree {
  path: string;
  branch?: string;
}

export async function worktrees(cwd: string): Promise<Worktree[]> {
  const out = await git(cwd, ["worktree", "list", "--porcelain"]);
  return out
    .split("\n\n")
    .filter((b) => b.trim() !== "")
    .map((block) => {
      const path = /^worktree (.+)$/m.exec(block)?.[1] ?? "";
      const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
      return branch ? { path, branch } : { path };
    });
}

export async function isClean(cwd: string): Promise<boolean> {
  return (await git(cwd, ["status", "--porcelain"])) === "";
}

/**
 * Moves a branch to `commit`, a descendant of `from` (where the writer saw it). With an origin the
 * push decides, and fails when someone moved the branch first; without one, the local ref does.
 * A checkout that has the branch is fast-forwarded when it is clean. False: it moved under us.
 */
async function advance(cwd: string, branch: string, from: string | undefined, commit: string) {
  const origin = await hasOrigin(cwd);
  if (origin) {
    const lease = `--force-with-lease=refs/heads/${branch}:${from ?? ""}`;
    const pushed = await run(
      "git",
      ["push", "--quiet", lease, "origin", `${commit}:refs/heads/${branch}`],
      { cwd },
    );
    if (pushed.code !== 0) {
      if (/stale info|rejected|fetch first|non-fast-forward/i.test(pushed.stderr)) return false;
      throw new Error(`git push: ${pushed.stderr.trim()}`);
    }
    await run("git", ["fetch", "--quiet", "origin", branch], { cwd });
  }
  const local = await sha(cwd, `refs/heads/${branch}`);
  if (local === commit) return true;
  const ff = !local || (await isAncestor(cwd, local, commit));
  const holder = (await worktrees(cwd)).find((w) => w.branch === branch);
  if (!ff || (holder && !(await isClean(holder.path)))) {
    // Origin has it; this checkout catches up when it is clean again.
    if (origin) return true;
    if (!ff) return false;
    throw new Error(`${holder?.path} に未コミットの変更があるため ${branch} を進められません`);
  }
  if (holder) {
    return (
      (await run("git", ["merge", "--quiet", "--ff-only", commit], { cwd: holder.path })).code === 0
    );
  }
  const moved = await run("git", ["update-ref", `refs/heads/${branch}`, commit, local ?? ZERO], {
    cwd,
  });
  return moved.code === 0 || origin;
}

export interface FileChange {
  path: string;
  content: string;
}

/**
 * Commits files onto a branch without touching any checkout's files, retrying on top of whatever
 * landed first. The callback sees the branch's current tree and returns what to write, so a
 * number chosen from the tree is chosen again on a retry.
 */
export async function commitOnto(
  cwd: string,
  branch: string,
  message: string,
  build: (
    read: (path: string) => Promise<string | undefined>,
    list: (dir: string) => Promise<string[]>,
  ) => Promise<FileChange[]>,
): Promise<{ commit: string; files: FileChange[] }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    await fetch(cwd);
    const parent = await tip(cwd, branch);
    if (!parent) throw new Error(`ブランチ ${branch} がありません`);
    const read = async (path: string) => {
      const r = await run("git", ["show", `${parent}:${path}`], { cwd });
      return r.code === 0 ? r.stdout : undefined;
    };
    const list = async (dir: string) => {
      const r = await run("git", ["ls-tree", "--name-only", `${parent}:${dir}`], { cwd });
      return r.code === 0 ? r.stdout.split("\n").filter((x) => x !== "") : [];
    };
    const files = await build(read, list);
    if (files.length === 0) return { commit: parent, files };
    const commit = await commitFiles(cwd, parent, files, message);
    if (await moveBranch(cwd, branch, parent, commit)) return { commit, files };
  }
  throw new Error(`${branch} への書き込みが何度もぶつかりました。少し待ってからやり直してください`);
}

/** Builds a commit of `parent` plus the given files, through a scratch index. */
async function commitFiles(cwd: string, parent: string, files: FileChange[], message: string) {
  const dir = await mkdtemp(join(tmpdir(), "cupola-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    const g = (args: string[], input?: string) =>
      must("git", args, input === undefined ? { cwd, env } : { cwd, env, input });
    await g(["read-tree", parent]);
    for (const f of files) {
      const blob = await g(["hash-object", "-w", "--stdin"], f.content);
      await g(["update-index", "--add", "--cacheinfo", `100644,${blob},${f.path}`]);
    }
    const tree = await g(["write-tree"]);
    return await g(["commit-tree", tree, "-p", parent, "-F", "-"], message);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Creates a branch at `start` only if it does not exist anywhere yet. Of two sessions that try at
 * once, exactly one succeeds: the push with an empty lease, or the local update-ref, decides.
 */
export async function claimBranch(cwd: string, branch: string, start: string): Promise<boolean> {
  await fetch(cwd);
  if (await sha(cwd, `refs/heads/${branch}`)) return false;
  if (await hasOrigin(cwd)) {
    const r = await run(
      "git",
      [
        "push",
        "--porcelain",
        `--force-with-lease=refs/heads/${branch}:`,
        "origin",
        `${start}:refs/heads/${branch}`,
      ],
      { cwd },
    );
    // Only a newly made ref ("*") is ours: a push that finds the ref already at the same commit
    // reports it up to date ("=") without asking the lease.
    const made = r.stdout.split("\n").some((l) => l.startsWith("*\t"));
    if (r.code !== 0 || !made) {
      if (r.code === 0 || /stale info|rejected|already exists/i.test(r.stdout + r.stderr))
        return false;
      throw new Error(`git push: ${r.stderr.trim()}`);
    }
    await git(cwd, ["fetch", "--quiet", "origin", branch]);
  }
  const r = await run("git", ["update-ref", `refs/heads/${branch}`, start, ZERO], { cwd });
  return r.code === 0;
}

/** A merge commit of `theirs` into `ours`, or undefined when they conflict. */
export async function mergeCommit(cwd: string, ours: string, theirs: string, message: string) {
  const r = await run("git", ["merge-tree", "--write-tree", ours, theirs], { cwd });
  if (r.code !== 0) return undefined;
  const tree = r.stdout.split("\n")[0]?.trim() ?? "";
  return git(cwd, ["commit-tree", tree, "-p", ours, "-p", theirs, "-F", "-"], message);
}

/** Moves `branch` to `commit`, a descendant of `parent` (its tip as last read). */
export async function moveBranch(cwd: string, branch: string, parent: string, commit: string) {
  const seen = (await hasOrigin(cwd)) ? await sha(cwd, `refs/remotes/origin/${branch}`) : parent;
  return advance(cwd, branch, seen, commit);
}
