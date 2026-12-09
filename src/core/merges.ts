import { fetchBranches, git, originDefaultBranch } from "../git.js";

/**
 * Merges are read from git (docs/model.md, "Events"), so that the gates work
 * on a plain git server where a person merges by whatever means they have: a
 * merge commit, a squash, a fast-forward, a rebase, or a pull request made by
 * hand. Cupola cannot ask how it was merged, so the rule looks only at what
 * ended up on the default branch.
 *
 * A change is the branch it was pushed to. It is **merged** when either:
 *
 * 1. **Its tip is an ancestor of origin's default branch.** This is a merge
 *    commit or a fast-forward, and the branch's own commits are on the default
 *    branch.
 * 2. **The files it touched are on the default branch as the change has them.**
 *    A squash (and a rebase, which rewrites the commits) leaves nothing to
 *    follow in the history, so the change's files are compared instead: the
 *    files changed between the branch's merge base with the default branch and
 *    its tip must all be identical (same blob, or all absent) to the tip's, at
 *    the default branch's head or at any of its recent first-parent commits
 *    since the merge base. Looking back through those commits, not only at the
 *    head, keeps a merge from being undone in the log's eyes by later work that
 *    edited the same files.
 *
 * What the rule does not cover, and says so: a change that touched no file
 * (nothing to merge), a squash whose branch was deleted and whose tip this
 * checkout never had (the tip recorded when the change was opened is asked
 * for, and used when the commit is known), and a branch merged and then
 * reverted entirely (it reads as not merged, which is right). Nor a squash of a change whose files
 * were also changed on the default branch meanwhile and merged with a mix of both: the content then
 * matches neither, and the change reads as not merged until someone looks.
 *
 * Rule 1 alone would call a branch with no commits of its own merged, so a
 * change is only ever opened with commits that the default branch lacks.
 */

/** How far back on the default branch rule 2 looks. A squash is one of the latest commits in practice. */
const LOOK_BACK = 200;
/** Paths given to one git command, so that a large change never exceeds the argument limit. */
const CHUNK = 200;

export interface Candidate {
  change: string;
  /** The branch the change was pushed to. */
  ref: string;
  /** The commit the change was opened at. */
  head?: string | undefined;
  /** The branch it is made against; the default branch when absent. */
  base?: string | undefined;
}

export interface Merged {
  change: string;
  how: "ancestor" | "content";
}

async function succeeds(root: string, args: string[]): Promise<boolean> {
  try {
    await git(root, args);
    return true;
  } catch {
    return false;
  }
}

/** Path to blob of the paths at a revision; a path the revision lacks is not in the map. */
async function blobs(root: string, rev: string, files: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < files.length; i += CHUNK) {
    const raw = await git(root, ["ls-tree", "-r", "-z", rev, "--", ...files.slice(i, i + CHUNK)]);
    for (const record of raw.split("\0")) {
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      out.set(record.slice(tab + 1), record.slice(0, tab).split(" ")[2] ?? "");
    }
  }
  return out;
}

function same(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([path, blob]) => b.get(path) === blob);
}

/** The default branch of origin, fetched, as a ref to read. */
export async function fetchDefaultBranch(root: string): Promise<{ name: string; ref: string }> {
  const name = await originDefaultBranch(root);
  if (!name) throw new Error("cannot tell origin's default branch");
  const ref = `refs/remotes/origin/${name}`;
  await git(root, ["fetch", "--quiet", "origin", `+refs/heads/${name}:${ref}`]);
  return { name, ref };
}

/** A branch of origin other than the default one (an epic's branch), fetched, as a ref to read. */
async function fetchBranch(
  root: string,
  name: string,
): Promise<{ name: string; ref: string } | undefined> {
  const ref = `refs/remotes/origin/${name}`;
  return (await fetchBranches(root, [name])).has(name) ? { name, ref } : undefined;
}

/**
 * Which of the changes are merged into the branch they are made against (origin's default
 * branch unless the change names another), by the rule above.
 */
export async function findMerged(root: string, candidates: Candidate[]): Promise<Merged[]> {
  if (candidates.length === 0) return [];
  const defaultName = await originDefaultBranch(root);
  // Every branch the rule reads is fetched together: one round trip, not one per branch.
  await fetchBranches(root, [
    ...(defaultName ? [defaultName] : []),
    ...candidates.flatMap((c) => (c.base ? [c.base, c.ref] : [c.ref])),
  ]);
  const defaultBase = await fetchDefaultBranch(root);
  const merged: Merged[] = [];
  for (const c of candidates) {
    // A base that is gone (an epic's branch deleted by its merge) leaves nothing to compare with.
    const base = c.base ? await fetchBranch(root, c.base) : defaultBase;
    if (!base) continue;
    let tip: string | undefined;
    const tracking = `refs/remotes/origin/${c.ref}`;
    try {
      if (!(await fetchBranches(root, [c.ref])).has(c.ref)) throw new Error("gone");
      tip = await git(root, ["rev-parse", tracking]);
    } catch {
      // The branch is gone (deleted once merged, usually): the tip it had when opened stands for it.
      tip = c.head;
    }
    if (!tip || !(await succeeds(root, ["cat-file", "-e", `${tip}^{commit}`]))) continue;

    if (await succeeds(root, ["merge-base", "--is-ancestor", tip, base.ref])) {
      merged.push({ change: c.change, how: "ancestor" });
      continue;
    }
    const mergeBase = await git(root, ["merge-base", base.ref, tip]).catch(() => undefined);
    if (!mergeBase) continue;
    const touched = (await git(root, ["diff", "--name-only", "-z", mergeBase, tip]))
      .split("\0")
      .filter((f) => f !== "");
    if (touched.length === 0) continue;
    const wanted = await blobs(root, tip, touched);
    const since = (
      await git(root, [
        "rev-list",
        "--first-parent",
        "-n",
        String(LOOK_BACK),
        `${mergeBase}..${base.ref}`,
      ])
    )
      .split("\n")
      .filter((l) => l !== "");
    for (const commit of since) {
      if (same(await blobs(root, commit, touched), wanted)) {
        merged.push({ change: c.change, how: "content" });
        break;
      }
    }
  }
  return merged;
}

/**
 * The tip of a pushed branch, and whether it has commits the default branch
 * lacks. A gate opens only on a branch that has some, so that rule 1 never
 * reads an untouched branch as merged.
 */
export async function pushedBranch(
  root: string,
  branch: string,
  against?: string,
): Promise<{ head: string; ahead: boolean; base: string } | undefined> {
  // The base and the branch are asked of origin together: two independent round trips, not in turn.
  const [base, there] = await Promise.all([
    against ? fetchBranch(root, against) : fetchDefaultBranch(root),
    fetchBranches(root, [branch]),
  ]);
  if (!base)
    throw new Error(`${against} is not on origin: the change has nothing to be made against`);
  const tracking = `refs/remotes/origin/${branch}`;
  if (!there.has(branch)) return undefined;
  const head = await git(root, ["rev-parse", tracking]);
  const ahead = !(await succeeds(root, ["merge-base", "--is-ancestor", head, base.ref]));
  return { head, ahead, base: base.name };
}
