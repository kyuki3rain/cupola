import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { mountWork } from "../code.js";
import { git, originDefaultBranch } from "../git.js";
import type { Change } from "../host/host.js";
import { codeHost } from "../host/index.js";
import type { Io } from "../io.js";
import { assertWorkId, workBranchName } from "../work.js";
import { locateWork, type Workspace, workspace } from "../workspace.js";

/** The main checkout of the repository the work lives in. */
async function workCheckout(
  io: Io,
  id: string,
  branch: string,
  component: string | undefined,
): Promise<{ main: string; ws: Workspace }> {
  const ws = await workspace(io);
  // An epic's own record runs on the hub's epic branch.
  if (branch.startsWith("epic/")) return { main: ws.hub.main, ws };
  return { main: (await locateWork(ws, id, { component, branch })).main, ws };
}

export async function existingWorktree(cwd: string, branch: string): Promise<string | undefined> {
  // Forget worktrees whose directories were deleted, so a missing path is never returned.
  await git(cwd, ["worktree", "prune"]);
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
 * branch from `from` (origin's default branch when not given). With
 * `mustExist`, a branch origin does not have is an error, explained by it.
 */
export async function addWorktree(
  main: string,
  path: string,
  branch: string,
  opts: { from?: string | undefined; mustExist?: string },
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
  if (opts.mustExist && !onOrigin) {
    throw new Error(`${branch} is not on origin; ${opts.mustExist}`);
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
 * `cupola worktree <work>`: creates or finds the worktree of a work item, on
 * its branch, next to the repository (`<repo>.worktrees/<work>`), and prints
 * its path. A new branch starts from `--from`, or origin's default branch.
 */
export async function worktree(
  io: Io,
  id: string,
  opts: {
    json: boolean;
    from?: string | undefined;
    epicBranch?: boolean;
    component?: string | undefined;
    /** The main checkout to make it in, chosen by the caller (an epic branch of another repository). */
    inRepo?: string;
  },
): Promise<number> {
  assertWorkId(id);
  // An epic's own record runs on its epic branch, which exists already (`cupola epic branch`).
  const branch = opts.epicBranch ? `epic/${id}` : workBranchName(id);
  const located = opts.inRepo
    ? undefined
    : await workCheckout(io, id, branch, opts.epicBranch ? undefined : opts.component);
  const main = opts.inRepo ?? (located as { main: string }).main;
  let path = await existingWorktree(main, branch);
  let created = false;

  if (!path) {
    path = join(dirname(main), `${basename(main)}.worktrees`, opts.epicBranch ? `epic-${id}` : id);
    await addWorktree(main, path, branch, {
      from: opts.from,
      ...(opts.epicBranch
        ? { mustExist: `an epic branch is made by \`cupola epic branch ${id}\`` }
        : {}),
    });
    created = true;
  }
  // The epic branch moves on without this worktree: every spec merged into it, every sync.
  if (opts.epicBranch) await catchUp(path, branch);
  // With every document in the hub, the code the work changes is mounted in it.
  const mounts = located ? await mountWork(located.ws, path, id, branch, opts.component) : [];
  if (opts.epicBranch) for (const m of mounts) await catchUp(m.path, branch);

  io.out(
    opts.json
      ? JSON.stringify({
          path,
          branch,
          created,
          ...(mounts.length > 0
            ? { code: mounts.map((m) => ({ repo: m.slug, path: m.path })) }
            : {}),
        })
      : path,
  );
  return 0;
}

/** Fast-forwards a clean worktree to origin's copy of its branch; refuses anything else. */
export async function catchUp(path: string, branch: string): Promise<void> {
  await git(path, [
    "fetch",
    "--quiet",
    "origin",
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ]);
  if ((await git(path, ["status", "--porcelain"])) !== "") {
    throw new Error(`${path} has uncommitted changes; commit or discard them before going on`);
  }
  try {
    await git(path, ["merge", "--ff-only", "--quiet", `origin/${branch}`]);
  } catch {
    throw new Error(
      `${path} and origin's ${branch} have both moved on; merge origin/${branch} into it (or rebase), push, and run this again`,
    );
  }
}

/**
 * `cupola worktree <work> --remove`: removes the work's worktree and its local
 * branch after its change is merged (cupola-complete). A worktree
 * with uncommitted changes is kept.
 */
export async function worktreeRemove(
  io: Io,
  id: string,
  opts: { json: boolean; epicBranch?: boolean; component?: string | undefined },
): Promise<number> {
  assertWorkId(id);
  // An epic branch is removed once its release change is merged.
  const branch = opts.epicBranch ? `epic/${id}` : workBranchName(id);
  const { main, ws } = await workCheckout(
    io,
    id,
    branch,
    opts.epicBranch ? undefined : opts.component,
  );
  const change = await (io.host ?? codeHost)(main).findChange(branch);
  if (change?.state !== "merged" && change?.state !== "closed") {
    throw new Error(
      `${id}'s change is ${change ? change.state : "not opened"}; worktrees are removed after the merge`,
    );
  }
  const path = await existingWorktree(main, branch);
  if (path) {
    const rel = relative(path, resolve(io.cwd));
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      throw new Error(`this command runs inside ${path}; run it from ${main}`);
    }
    const dirty = await git(path, ["status", "--porcelain"]);
    if (dirty !== "")
      throw new Error(`${path} has uncommitted changes; commit or discard them first`);
  }
  // Code mounted in the worktree is checked first: removing the worktree would delete it unseen.
  const code = await codeToRemove(io, ws, branch, {
    epicBranch: opts.epicBranch === true,
    hub: change.state,
  });
  const local = (await hasRef(main, `refs/heads/${branch}`))
    ? await git(main, ["rev-parse", `refs/heads/${branch}`])
    : undefined;
  if (local && !(await holds(main, change, local))) {
    throw new Error(
      `${branch} has commits that are not in its change; push them to a new change or drop them first`,
    );
  }
  const codeDeleted = await removeCode(code, branch, path, {
    epicBranch: opts.epicBranch === true,
  });
  if (path) await git(main, ["worktree", "remove", path]);
  if (local) await git(main, ["branch", "-D", branch]);
  // An epic branch has worktrees in the other repositories too (the epic's acceptance check).
  const kept: string[] = [];
  if (opts.epicBranch) {
    for (const other of await epicBranchRepos(io, ws, id)) {
      if (other.main === main) continue;
      const there = await existingWorktree(other.main, branch);
      if (there) {
        if ((await git(there, ["status", "--porcelain"])) !== "") {
          kept.push(there);
          continue;
        }
        await git(other.main, ["worktree", "remove", there]);
      }
      if (await hasRef(other.main, `refs/heads/${branch}`)) {
        const sha = await git(other.main, ["rev-parse", `refs/heads/${branch}`]);
        if (other.change && (await holds(other.main, other.change, sha))) {
          await git(other.main, ["branch", "-D", branch]);
        }
      }
    }
  }
  // A merged change holds the branch: origin's copy goes too, in every repository it is in
  // (an epic branch is in each repository the epic touches). A closed one keeps it for reference.
  const remoteDeleted: string[] = [];
  remoteDeleted.push(...codeDeleted);
  if (change.state === "merged") {
    const where = opts.epicBranch
      ? await epicBranchRepos(io, ws, id)
      : [{ slug: "", main, change }];
    for (const w of where) {
      if (w.change?.state !== "merged") continue;
      if (await deleteRemote(w.main, branch, w.change)) remoteDeleted.push(w.slug || branch);
    }
  }
  io.out(
    opts.json
      ? JSON.stringify({
          removed: path ?? null,
          branchDeleted: local !== undefined,
          remoteDeleted: remoteDeleted.length > 0,
          ...(kept.length > 0 ? { kept } : {}),
        })
      : path
        ? `removed ${path}`
        : `nothing to remove: ${id} has no worktree here (already removed)`,
  );
  return 0;
}

interface CodeWorktree {
  slug: string;
  main: string;
  path: string | undefined;
  change: Change | undefined;
}

/**
 * With every document in the hub: the code repositories' worktrees
 * of a branch, checked before anything is removed. Each must be clean, and a
 * work's code change merged or closed (or never opened).
 */
async function codeToRemove(
  io: Io,
  ws: Workspace,
  branch: string,
  opts: { epicBranch: boolean; hub: Change["state"] },
): Promise<CodeWorktree[]> {
  if (ws.config.documents !== "hub") return [];
  const found: CodeWorktree[] = [];
  for (const slug of ws.repos.filter((r) => !ws.slugs.includes(r))) {
    let main: string;
    try {
      main = ws.checkout(slug).main;
    } catch {
      continue; // not cloned: nothing of it is here
    }
    const path = await existingWorktree(main, branch);
    const change = (await ws.host(io, slug).findChange(branch)) ?? undefined;
    if (!opts.epicBranch && change?.state === "open") {
      throw new Error(
        `the code change of ${slug} is open (${change.url}); worktrees are removed after the merge`,
      );
    }
    // The documents are merged but the code is not: the work is not done, and its code is kept.
    if (!opts.epicBranch && opts.hub === "merged" && change?.state === "closed") {
      throw new Error(
        `the code change of ${slug} was closed without merging (${change.url}); reopen and merge it first`,
      );
    }
    if (path && (await git(path, ["status", "--porcelain"])) !== "") {
      throw new Error(`${path} has uncommitted changes; commit or discard them first`);
    }
    // Checked before anything is removed, so that a refusal leaves every worktree in place.
    if (!opts.epicBranch && (await hasRef(main, `refs/heads/${branch}`))) {
      const sha = await git(main, ["rev-parse", `refs/heads/${branch}`]);
      const held = change ? await holds(main, change, sha) : await merged(main, sha);
      if (!held) {
        throw new Error(
          `${branch} of ${slug} has commits that are not in its change; push them to a new change or drop them first`,
        );
      }
    }
    found.push({ slug, main, path, change });
  }
  return found;
}

/**
 * Removes the code repositories' worktrees of a branch, before the hub's
 * worktree that mounts them. A work branch is deleted when its change holds
 * it, and origin's copy when the change was merged; returns the repositories
 * whose origin copy went. An epic branch's other worktrees and branches are
 * left to the epic's removal, which handles every repository.
 */
async function removeCode(
  found: CodeWorktree[],
  branch: string,
  inside: string | undefined,
  opts: { epicBranch: boolean },
): Promise<string[]> {
  const remoteDeleted: string[] = [];
  for (const f of found) {
    const mounted = f.path !== undefined && inside !== undefined && isInside(inside, f.path);
    if (opts.epicBranch) {
      if (mounted && f.path) await git(f.main, ["worktree", "remove", f.path]);
      continue;
    }
    if (f.path) await git(f.main, ["worktree", "remove", f.path]);
    // Every commit is in its change: checked by codeToRemove before anything was removed.
    if (await hasRef(f.main, `refs/heads/${branch}`)) await git(f.main, ["branch", "-D", branch]);
    if (f.change?.state === "merged" && (await deleteRemote(f.main, branch, f.change)))
      remoteDeleted.push(f.slug);
  }
  return remoteDeleted;
}

/** Whether `path` is `dir` or lies under it, by their real paths. */
function isInside(dir: string, path: string): boolean {
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : resolve(p));
  const rel = relative(real(dir), real(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Whether a commit is on origin's default branch already: a branch with nothing of its own. */
async function merged(main: string, sha: string): Promise<boolean> {
  const base = await originDefaultBranch(main);
  if (!base) return false;
  try {
    await git(main, ["fetch", "--quiet", "origin", base]);
    await git(main, ["merge-base", "--is-ancestor", sha, "FETCH_HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/** The repositories that have the epic branch, each with its release change. */
async function epicBranchRepos(
  io: Io,
  ws: Workspace,
  id: string,
): Promise<{ slug: string; main: string; change: Change | undefined }[]> {
  const out: { slug: string; main: string; change: Change | undefined }[] = [];
  for (const slug of ws.repos) {
    let main: string;
    try {
      main = ws.checkout(slug).main;
    } catch {
      continue;
    }
    out.push({
      slug,
      main,
      change: (await (io.host ?? codeHost)(main).findChange(`epic/${id}`)) ?? undefined,
    });
  }
  return out;
}

/** Deletes origin's branch when the merged change holds its head; whether it did. */
async function deleteRemote(main: string, branch: string, change: Change): Promise<boolean> {
  let sha: string;
  try {
    sha =
      (
        await git(main, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`])
      ).split(/\s/)[0] ?? "";
  } catch (error) {
    // Exit code 2: gone already (deleted on merge). Its tracking ref goes too, so that nothing
    // later takes it for a live branch; unreachable leaves everything as it is.
    if ((error as { code?: number }).code === 2)
      await git(main, ["update-ref", "-d", `refs/remotes/origin/${branch}`]).catch(() => {});
    return false;
  }
  if (sha === "") return false;
  await git(main, [
    "fetch",
    "--quiet",
    "origin",
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ]);
  if (!(await holds(main, change, sha))) return false;
  await git(main, ["push", "--quiet", "origin", "--delete", branch]);
  return true;
}

/**
 * Whether the merged or closed change holds every commit of the local branch.
 * The remote branch may be gone (deleted on merge), so the change's own head
 * is the measure; without it, the branch must be reachable from origin's
 * default branch. When neither can be checked, the answer is no.
 */
async function holds(
  main: string,
  change: { number: number; head?: string },
  local: string,
): Promise<boolean> {
  if (change.head === local) return true;
  const contains = async (ref: string) => {
    try {
      await git(main, ["merge-base", "--is-ancestor", local, ref]);
      return true;
    } catch {
      return false;
    }
  };
  try {
    await git(main, ["fetch", "--quiet", "origin", `refs/pull/${change.number}/head`]);
    if (await contains("FETCH_HEAD")) return true;
  } catch {
    // not a GitHub remote, or unreachable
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
