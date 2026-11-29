import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { epicPath, loadConfig, pathsAt } from "./config.js";
import { git } from "./git.js";
import type { Change, CodeHost } from "./host/host.js";
import type { Io } from "./io.js";
import { epicBranchName, epicFront, readBlock, specNamesOf } from "./spec.js";
import { fsTree } from "./tree.js";
import { findSpecDocument, workBranchName } from "./work.js";
import type { Workspace } from "./workspace.js";

/**
 * Code mounted in the hub's tree (`documents: "hub"`): a component
 * in another repository is kept by the hub, and its code is that repository,
 * checked out at `<clone>` inside the hub's checkout. The main checkout holds
 * the clones themselves; a work item's worktree in the hub holds a worktree of
 * each repository its work changes, on the same branch, at the same place.
 */

export interface CodeMount {
  /** The repository, `owner/name`. */
  slug: string;
  /** Where it is mounted, relative to the hub's root: its clone's name. */
  dir: string;
  /** Its main checkout (the clone under the hub's main checkout). */
  main: string;
  /** The checkout at `dir` in the root it was mounted in. */
  path: string;
}

/** The code repositories of these components, each once, in the configuration's order. */
export function codeRepos(
  ws: Workspace,
  components: string[],
): { slug: string; dir: string; main: string }[] {
  const wanted = new Set(components);
  const out: { slug: string; dir: string; main: string }[] = [];
  for (const c of ws.config.components) {
    if (!wanted.has(c.name)) continue;
    const code = ws.codeOf(c.name);
    if (!code) continue;
    const slug = ws.codeRepoOf(c.name);
    if (out.some((o) => o.slug === slug)) continue;
    out.push({ slug, dir: code.dir, main: ws.checkout(slug).main });
  }
  return out;
}

function same(a: string, b: string): boolean {
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
  return real(a) === real(b);
}

async function worktreeOf(main: string, branch: string): Promise<string | undefined> {
  await git(main, ["worktree", "prune"]);
  const list = await git(main, ["worktree", "list", "--porcelain"]);
  let path: string | undefined;
  for (const line of list.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    if (line === `branch refs/heads/${branch}`) return path;
  }
  return undefined;
}

/**
 * Mounts the code of these components in `root`, a worktree of the hub on
 * `branch`: a worktree of each code repository on the same branch, at its
 * clone's name. A new branch starts from `base` on that repository's origin
 * (an epic branch), or its default branch. An epic's own branch must exist
 * there already (`cupola epic branch`). In the hub's main checkout, the clones
 * themselves are the mounts.
 */
export async function mountCode(
  ws: Workspace,
  root: string,
  branch: string,
  components: string[],
  opts: { base?: string | undefined } = {},
): Promise<CodeMount[]> {
  const { addWorktree } = await import("./commands/worktree.js");
  const out: CodeMount[] = [];
  for (const repo of codeRepos(ws, components)) {
    const path = join(root, repo.dir);
    if (same(root, ws.hub.main)) {
      out.push({ ...repo, path });
      continue;
    }
    const existing = await worktreeOf(repo.main, branch);
    if (existing) {
      if (!same(existing, path)) {
        throw new Error(
          `${branch} of ${repo.slug} is checked out at ${existing}, not in this worktree at ${path}: remove that worktree first`,
        );
      }
    } else if (branch.startsWith("epic/")) {
      await addWorktree(repo.main, path, branch, {
        mustExist: `the epic branches are made by \`cupola epic branch ${branch.slice(5)}\``,
      });
    } else {
      let from: string | undefined;
      if (opts.base) {
        try {
          await git(repo.main, [
            "ls-remote",
            "--exit-code",
            "--heads",
            "origin",
            `refs/heads/${opts.base}`,
          ]);
        } catch (error) {
          // Exit 2: origin answered without the branch. Anything else: origin was not reached.
          throw new Error(
            (error as { code?: number }).code === 2
              ? `${repo.slug} has no ${opts.base} on origin: make it with \`cupola epic branch\``
              : `cannot reach the origin of ${repo.slug} to look for ${opts.base}; try again when it is reachable`,
          );
        }
        await git(repo.main, [
          "fetch",
          "--quiet",
          "origin",
          `+refs/heads/${opts.base}:refs/remotes/origin/${opts.base}`,
        ]);
        from = `origin/${opts.base}`;
      }
      await addWorktree(repo.main, path, branch, { from });
    }
    out.push({ ...repo, path });
  }
  return out;
}

/** The code mounts this worktree has: each code repository checked out at its clone's name. */
export function mountsIn(ws: Workspace, root: string, components: string[]): CodeMount[] {
  return codeRepos(ws, components)
    .map((r) => ({ ...r, path: join(root, r.dir) }))
    .filter((m) => existsSync(join(m.path, ".git")));
}

/**
 * The components whose code a work item's worktree changes: a spec's, fix's,
 * or catalog spec's component, an e2e setup's (`e2e-<component>`), or every
 * component of an epic on its own branch. With the base the branches start
 * from: a spec of an epic with two or more specs starts from its epic branch.
 */
export async function workComponents(
  ws: Workspace,
  root: string,
  id: string,
  branch: string,
): Promise<{ components: string[]; base?: string | undefined }> {
  if (branch === epicBranchName(id)) {
    const path = epicPath(ws.config.paths, id);
    const raw = await fsTree(root).read(path);
    if (raw === undefined) return { components: [] };
    return { components: [...new Set(epicFront(path, raw).front.specs.map((s) => s.component))] };
  }
  if (branch !== workBranchName(id)) return { components: [] };
  try {
    const doc = await findSpecDocument(fsTree(root), ws.config, id);
    if (doc.component === "system") return { components: [] };
    return { components: [doc.component], base: await epicBaseOf(root, id) };
  } catch {
    const e2e = /^e2e-(.+)$/.exec(id)?.[1];
    if (e2e && ws.config.components.some((c) => c.name === e2e)) return { components: [e2e] };
    return (await epicSpecOf(ws, root, id)) ?? { components: [] };
  }
}

/**
 * A spec not started yet (`cupola spec init` has not run): its component from
 * its name, `<epic>-<component>` (or `-2`, …), when it is one of the names of
 * that epic's specs; its base is the epic branch when the epic has two or more.
 */
async function epicSpecOf(
  ws: Workspace,
  root: string,
  id: string,
): Promise<{ components: string[]; base?: string | undefined } | undefined> {
  for (const c of ws.config.components) {
    const m = new RegExp(`^(.+)-${c.name}(?:-[0-9]+)?$`).exec(id);
    const epic = m?.[1];
    if (!epic) continue;
    const path = epicPath(ws.config.paths, epic);
    const raw = await fsTree(root).read(path);
    if (raw === undefined) continue;
    let specs: { component: string }[];
    try {
      specs = epicFront(path, raw).front.specs;
    } catch {
      continue;
    }
    const named = specNamesOf(epic, specs).find((s) => s.name === id);
    if (!named) continue;
    return {
      components: [named.component],
      base: specs.length > 1 ? epicBranchName(epic) : undefined,
    };
  }
  return undefined;
}

/** Mounts the code a work item's worktree changes, when the hub keeps every document. */
export async function mountWork(
  ws: Workspace,
  root: string,
  id: string,
  branch: string,
  component?: string,
): Promise<CodeMount[]> {
  if (ws.config.documents !== "hub") return [];
  const found = await workComponents(ws, root, id, branch);
  const components = found.components.length > 0 ? found.components : component ? [component] : [];
  if (components.length === 0) return [];
  return mountCode(ws, root, branch, components, { base: found.base });
}

/**
 * The base of a spec of an epic with two or more specs: its epic branch.
 * Undefined for anything else, which targets the default branch.
 */
export async function epicBaseOf(root: string, id: string): Promise<string | undefined> {
  const tree = fsTree(root);
  // A fix spec belongs to an epic with two or more specs: it targets the epic branch.
  try {
    const doc = await findSpecDocument(tree, await loadConfig(root), id);
    if (doc.kind === "fix-spec" && doc.epic) return epicBranchName(doc.epic);
  } catch {
    // not a fix spec's document
  }
  const raw = await tree.read(`.kiro/specs/${id}/spec.json`);
  if (raw === undefined) return undefined;
  const block = readBlock(`.kiro/specs/${id}/spec.json`, raw);
  if (!block) return undefined;
  const path = epicPath(await pathsAt(root), block.epic);
  const epic = await tree.read(path);
  if (epic === undefined) return undefined;
  const { front } = epicFront(path, epic);
  return front.specs.length >= 2 ? epicBranchName(block.epic) : undefined;
}

/** A work item's code change in one repository, with its host. */
export interface CodeChange {
  slug: string;
  host: CodeHost;
  change: Change | undefined;
}

/** The code changes of a work item's branch, one per code repository of these components. */
export async function codeChanges(
  io: Io,
  ws: Workspace,
  branch: string,
  components: string[],
): Promise<CodeChange[]> {
  if (ws.config.documents !== "hub") return [];
  const out: CodeChange[] = [];
  for (const r of codeRepos(ws, components)) {
    const host = ws.host(io, r.slug);
    out.push({ slug: r.slug, host, change: await host.findChange(branch) });
  }
  return out;
}
