import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { must, run } from "./exec.ts";
import { t } from "./say.ts";

/**
 * Where the records are: refs that are no branches, so that writing one starts no build, shows in no
 * pull request and lands in no base.
 */
export const RECORDS = "refs/cupola/";
export const RECORDS_AT_ORIGIN = "refs/cupola-origin/";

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

/** Origin's branches, and its records, which are kept outside branches. */
const FETCHED = ["+refs/heads/*:refs/remotes/origin/*", `+${RECORDS}*:${RECORDS_AT_ORIGIN}*`];

/**
 * Brings origin's branches up to date; a repository without origin has nothing to fetch. Another
 * command here (a wait, while a person reviews) may be fetching too: whoever loses a ref tries again.
 */
export async function fetch(cwd: string): Promise<void> {
  if (!(await hasOrigin(cwd))) return;
  for (let attempt = 1; ; attempt++) {
    const r = await run("git", ["fetch", "--quiet", "--prune", "origin", ...FETCHED], { cwd });
    if (r.code === 0) return;
    if (attempt === 5 || !/cannot lock ref/i.test(r.stderr))
      throw new Error(`git fetch: ${r.stderr.trim()}`);
    await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
  }
}

/**
 * Brings into a clean checkout what was written on its branch at origin while it was being worked
 * on, such as a person's words. Fetch first.
 */
export async function catchUp(cwd: string): Promise<void> {
  const remote = `refs/remotes/origin/${await currentBranch(cwd)}`;
  const there = (await hasOrigin(cwd)) ? await sha(cwd, remote) : undefined;
  if (!there || (await isAncestor(cwd, there, "HEAD")) || !(await isClean(cwd))) return;
  const r = await run("git", ["merge", "--quiet", "--no-edit", there], { cwd });
  if (r.code === 0) return;
  await run("git", ["merge", "--abort"], { cwd });
  throw new Error(
    t(
      `What changed on origin cannot be merged into ${cwd}. Merge it by hand`,
      `origin の変更を ${cwd} にマージできません。手でマージしてください`,
    ),
  );
}

/** Pushes a checkout's branch. Origin having gone past it already, with a review on top, is fine. */
export async function publish(cwd: string): Promise<void> {
  if (!(await hasOrigin(cwd))) return;
  const branch = await currentBranch(cwd);
  const head = await git(cwd, ["rev-parse", "HEAD"]);
  const r = await run("git", ["push", "--quiet", "origin", `${head}:refs/heads/${branch}`], {
    cwd,
  });
  if (r.code === 0) return;
  await fetch(cwd);
  const there = await sha(cwd, `refs/remotes/origin/${branch}`);
  if (!there || !(await isAncestor(cwd, head, there)))
    throw new Error(`git push: ${r.stderr.trim()}`);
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

/** Where a branch everyone shares stands: origin's copy alone, since commits not pushed are nobody else's yet. */
export async function sharedTip(cwd: string, branch: string): Promise<string | undefined> {
  const remote = await sha(cwd, `refs/remotes/origin/${branch}`);
  return remote ?? sha(cwd, `refs/heads/${branch}`);
}

/** Whether a push failed only because someone moved the ref first; origin may also just say no. */
const movedFirst = (said: string) =>
  /stale info|rejected|fetch first|non-fast-forward|already exists/i.test(said) &&
  !/hook declined|protected branch|GH0\d\d|not allowed|denied|checked out/i.test(said);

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
  // What git would sign a commit with, also where no name is configured.
  const r = await run("git", ["var", "GIT_AUTHOR_IDENT"], { cwd });
  return /^(.+?) </.exec(r.stdout)?.[1] ?? "unknown";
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
 * A checkout that has the branch goes along, unless what is being changed there is in the way.
 * False: it moved under us.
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
      if (movedFirst(pushed.stderr)) return false;
      throw new Error(`git push: ${pushed.stderr.trim()}`);
    }
    await run("git", ["fetch", "--quiet", "origin", branch], { cwd });
  }
  const local = await sha(cwd, `refs/heads/${branch}`);
  if (local === commit) return true;
  const ff = !local || (await isAncestor(cwd, local, commit));
  const holder = (await worktrees(cwd)).find((w) => w.branch === branch);
  // When origin has it, this checkout can catch up later.
  if (!ff) return origin;
  if (holder) {
    const r = await run("git", ["merge", "--quiet", "--ff-only", commit], { cwd: holder.path });
    if (r.code === 0 || origin) return true;
    if ((await sha(cwd, `refs/heads/${branch}`)) !== local) return false;
    throw new Error(
      t(
        `${branch} cannot go on: it conflicts with uncommitted changes in ${holder.path}`,
        `${holder.path} の未コミットの変更とぶつかるため ${branch} を進められません`,
      ),
    );
  }
  const moved = await run("git", ["update-ref", `refs/heads/${branch}`, commit, local ?? ZERO], {
    cwd,
  });
  return moved.code === 0 || origin;
}

/** Where a record stands: origin's copy when there is one, else the one here. Fetch first. */
export const recordTip = async (cwd: string, name: string) =>
  (await sha(cwd, `${RECORDS_AT_ORIGIN}${name}`)) ?? (await sha(cwd, `${RECORDS}${name}`));

/**
 * Adds files to a record, retrying on top of whatever landed first. `build` is given the names there
 * by now, and returns what to add.
 */
export async function addToRecord(
  cwd: string,
  name: string,
  message: string,
  build: (have: string[]) => FileChange[],
): Promise<void> {
  const origin = await hasOrigin(cwd);
  for (let attempt = 1; attempt <= 8; attempt++) {
    const parent = await recordTip(cwd, name);
    const have = parent ? (await git(cwd, ["ls-tree", "--name-only", parent])).split("\n") : [];
    const files = build(have);
    if (files.length === 0) return;
    const commit = await commitFiles(cwd, parent, files, message);
    if (origin) {
      const seen = await sha(cwd, `${RECORDS_AT_ORIGIN}${name}`);
      const lease = `--force-with-lease=${RECORDS}${name}:${seen ?? ""}`;
      const args = ["push", "--quiet", lease, "origin", `${commit}:${RECORDS}${name}`];
      const pushed = await run("git", args, { cwd });
      if (pushed.code === 0) {
        // Another command here may have fetched it, or what came after it, already.
        const now = seen ?? ZERO;
        await run("git", ["update-ref", `${RECORDS_AT_ORIGIN}${name}`, commit, now], { cwd });
        return;
      }
      if (!movedFirst(pushed.stderr)) throw new Error(`git push: ${pushed.stderr.trim()}`);
    } else {
      const moved = ["update-ref", `${RECORDS}${name}`, commit, parent ?? ZERO];
      if ((await run("git", moved, { cwd })).code === 0) return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    await fetch(cwd);
  }
  throw new Error(
    t(
      `Writes to the record of ${name} kept colliding. Wait a little and try again`,
      `${name} の記録への書き込みが何度もぶつかりました。少し待ってからやり直してください`,
    ),
  );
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
  tipOf = tip,
): Promise<{ commit: string; files: FileChange[] }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    await fetch(cwd);
    const parent = await tipOf(cwd, branch);
    if (!parent)
      throw new Error(t(`There is no branch ${branch}`, `ブランチ ${branch} がありません`));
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
  throw new Error(
    t(
      `Writes to ${branch} kept colliding. Wait a little and try again`,
      `${branch} への書き込みが何度もぶつかりました。少し待ってからやり直してください`,
    ),
  );
}

/** Builds a commit of `parent` plus the given files, through a scratch index. */
const commitFiles = (
  cwd: string,
  parent: string | undefined,
  files: FileChange[],
  message: string,
) => carryPaths(cwd, parent, parent, [], message, files);

/**
 * Creates branches at `start`, all or none, only if none of them exists anywhere yet. Of two
 * sessions that try at once, exactly one succeeds: the push with empty leases, or the local
 * update-ref, decides.
 */
export async function claimBranches(cwd: string, branches: string[], start: string) {
  await fetch(cwd);
  for (const b of branches) if (await tip(cwd, b)) return false;
  if (await hasOrigin(cwd)) {
    const leases = branches.map((b) => `--force-with-lease=refs/heads/${b}:`);
    const refs = branches.map((b) => `${start}:refs/heads/${b}`);
    const r = await run("git", ["push", "--porcelain", "--atomic", ...leases, "origin", ...refs], {
      cwd,
    });
    // Only newly made refs ("*") are ours: a push that finds a ref already at the same commit
    // reports it up to date ("=") without asking the lease.
    const made = r.stdout.split("\n").filter((l) => l.startsWith("*\t")).length;
    if (r.code !== 0 || made !== branches.length) {
      if (r.code === 0 || movedFirst(r.stdout + r.stderr)) return false;
      throw new Error(`git push: ${r.stderr.trim()}`);
    }
    await fetch(cwd);
  }
  const updates = branches.map((b) => `create refs/heads/${b} ${start}\n`).join("");
  return (await run("git", ["update-ref", "--stdin"], { cwd, input: updates })).code === 0;
}

/**
 * A commit on `onto` whose files under `paths` are exactly those of `from`, everything else as it
 * was, then `files` on top: how documents go from one branch to another without the code beside them.
 */
export async function carryPaths(
  cwd: string,
  onto: string | undefined,
  from: string | undefined,
  paths: string[],
  message: string,
  files: FileChange[] = [],
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cupola-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    const g = (args: string[], input?: string) =>
      must("git", args, input === undefined ? { cwd, env } : { cwd, env, input });
    await g(["read-tree", onto ?? "--empty"]);
    for (const path of paths) {
      const old = await g(["ls-files", "-z", "--", path]);
      if (old !== "") await g(["update-index", "--force-remove", "-z", "--stdin"], old);
      const there = await run("git", ["cat-file", "-e", `${from}:${path}`], { cwd });
      if (there.code === 0) await g(["read-tree", `--prefix=${path}/`, `${from}:${path}`]);
    }
    for (const f of files) {
      const blob = await g(["hash-object", "-w", "--stdin"], f.content);
      await g(["update-index", "--add", "--cacheinfo", `100644,${blob},${f.path}`]);
    }
    const parent = onto ? ["-p", onto] : [];
    return await g(["commit-tree", await g(["write-tree"]), ...parent, "-F", "-"], message);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The newest commit both have, if any. */
export async function mergeBase(cwd: string, a: string, b: string): Promise<string | undefined> {
  const r = await run("git", ["merge-base", a, b], { cwd });
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/**
 * Removes a clean worktree. Something still running there, such as a server, may be writing files
 * git ignores: what cannot be removed is told, and stops nothing.
 */
export async function dropWorktree(cwd: string, path: string): Promise<void> {
  if ((await run("git", ["worktree", "remove", path], { cwd })).code === 0) return;
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    console.log(
      t(
        `${path} could not be removed altogether (remove it if you do not need it)`,
        `${path} を消しきれませんでした（要らなければ消してください）`,
      ),
    );
  }
  await run("git", ["worktree", "prune"], { cwd });
}

/** Deletes a branch here and at origin, if both are still where they were seen. */
export async function dropBranch(cwd: string, branch: string): Promise<void> {
  const remote = await sha(cwd, `refs/remotes/origin/${branch}`);
  if (remote) {
    const lease = `--force-with-lease=refs/heads/${branch}:${remote}`;
    await git(cwd, ["push", "--quiet", lease, "origin", `:refs/heads/${branch}`]);
  }
  const local = await sha(cwd, `refs/heads/${branch}`);
  if (local) await git(cwd, ["update-ref", "-d", `refs/heads/${branch}`, local]);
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
