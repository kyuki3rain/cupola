import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  CONFIG_PATH,
  type CodePlace,
  type Config,
  cloneName,
  cloneUrlOf,
  loadConfig,
  resolveComponents,
} from "./config.js";
import { git, originDefaultBranch } from "./git.js";
import { repoOf } from "./host/github.js";
import type { CodeHost } from "./host/host.js";
import { hostFor } from "./host/index.js";
import type { Io } from "./io.js";
import { repoRoot } from "./repo.js";
import { specDocPath } from "./work.js";

/**
 * Where a project's repositories are checked out. The hub's main
 * checkout holds the other repositories as plain clones, each in a directory
 * named after its last path segment (`cupola workspace setup`). Every
 * checkout records which repository it is, and a clone where its hub is, in
 * git config (`cupola.repo`, `cupola.hub`), so a command run in any worktree
 * of any of them finds the rest. With one repository, nothing is set up: the
 * repository is the hub.
 */

export interface RepoCheckout {
  /** `owner/name`, as the configuration writes it. */
  slug: string;
  /** The main checkout (never a worktree). */
  main: string;
  isHub: boolean;
}

export interface Workspace {
  config: Config;
  /** The root of the checkout the command runs in (possibly a worktree). */
  root: string;
  here: RepoCheckout;
  hub: RepoCheckout;
  /**
   * The repositories that keep documents: the hub first, then in the components' order.
   * With `documents: "hub"`, the hub alone.
   */
  slugs: string[];
  /**
   * Every repository of the configuration, code included: the hub first, then in the
   * components' order. The same as `slugs` unless the hub keeps every document.
   */
  repos: string[];
  /** The main checkout of a repository; throws when it is not cloned. */
  checkout(slug: string): RepoCheckout;
  /** The repository that keeps a component's documents and runs its work. */
  repoOf(component: string): string;
  /** The repository a component's code lives in: `repoOf`, or the repository mounted in the hub's tree. */
  codeRepoOf(component: string): string;
  /** Where the code of a component kept by the hub is mounted; undefined when it is in the repository that keeps it. */
  codeOf(component: string): CodePlace | undefined;
  /** The code host of a repository, through its main checkout. */
  host(io: Io, slug: string): CodeHost;
}

/** The main checkout of the repository containing `cwd`, whichever worktree it is in. */
export async function mainCheckout(cwd: string): Promise<string> {
  const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return basename(common) === ".git" ? dirname(common) : repoRoot(cwd);
}

async function gitConfig(cwd: string, key: string): Promise<string | undefined> {
  try {
    const value = await git(cwd, ["config", "--get", key]);
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

async function originSlug(cwd: string): Promise<string | undefined> {
  try {
    return repoOf(await git(cwd, ["remote", "get-url", "origin"]));
  } catch {
    return undefined;
  }
}

/** The repositories that keep documents: the hub first, then in the components' order. */
export function slugsOf(config: Config): string[] {
  const out = [config.hub];
  for (const c of resolveComponents(config)) if (!same(out, c.repo)) out.push(c.repo);
  return out;
}

/** Every repository of a configuration, code included: the hub first, then in the components' order. */
export function reposOf(config: Config): string[] {
  const out = [config.hub];
  for (const c of resolveComponents(config)) {
    const repo = c.code?.repo ?? c.repo;
    if (!same(out, repo)) out.push(repo);
  }
  return out;
}

/** Whether two clone URLs name the same repository, a trailing `.git` or slash aside. */
export function sameUrl(a: string | undefined, b: string | undefined): boolean {
  const norm = (u: string) =>
    u
      .trim()
      .replace(/\/+$/, "")
      .replace(/\.git$/, "");
  return a !== undefined && b !== undefined && a !== "" && b !== "" && norm(a) === norm(b);
}

function same(slugs: string[], slug: string): boolean {
  return slugs.some((s) => s.toLowerCase() === slug.toLowerCase());
}

function canonical(slugs: string[], slug: string): string | undefined {
  return slugs.find((s) => s.toLowerCase() === slug.toLowerCase());
}

/** The directory a repository is cloned into under the hub: its last path segment. */
export function cloneDir(hubMain: string, slug: string): string {
  return join(hubMain, cloneName(slug));
}

/**
 * Clones `cupola workspace setup` found under another name than their last
 * path segment (an existing workspace), from the hub's git config
 * `cupola.<owner/name>.checkout`: lowercased slug → directory under the hub.
 */
export async function checkoutDirs(hubMain: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let list = "";
  try {
    list = await git(hubMain, ["config", "--get-regexp", "^cupola\\..*\\.checkout$"]);
  } catch {
    return out; // none recorded
  }
  for (const line of list.split("\n")) {
    const m = /^cupola\.(.+)\.checkout\s+(.+)$/.exec(line.trim());
    if (m?.[1] && m[2]) out.set(m[1].toLowerCase(), m[2]);
  }
  return out;
}

/** Which configured repository a checkout is: git config first, then origin. */
async function identify(
  main: string,
  slugs: string[],
  config: Config,
): Promise<string | undefined> {
  const named = await gitConfig(main, "cupola.repo");
  if (named) return canonical(slugs, named);
  const url = await git(main, ["remote", "get-url", "origin"]).catch(() => "");
  // A repository on another host names its clone URL: origin is that URL, not `owner/name`.
  const byUrl = slugs.find((s) => sameUrl(cloneUrlOf(config, s), url));
  if (byUrl) return byUrl;
  const origin = await originSlug(main);
  if (origin) {
    const found = canonical(slugs, origin);
    if (found) return found;
  }
  // One repository: whatever origin says (a local path in tests), it is the hub.
  return slugs.length === 1 ? slugs[0] : undefined;
}

/** A configured repository with no clone under the hub yet: set up, not broken. */
export class NotClonedError extends Error {
  constructor(
    readonly repo: string,
    dir: string,
  ) {
    super(`${repo} is not cloned at ${dir}: run \`cupola workspace setup\` in the hub`);
  }
}

/** The workspace of the hub, for `cupola workspace setup`: the checkout it runs in is taken as the hub. */
export async function workspaceOfHub(io: Io): Promise<Workspace> {
  const ws = await workspace(io, true);
  if (!ws.here.isHub) {
    throw new Error(
      `${ws.here.main} is ${ws.here.slug}, not the hub ${ws.hub.slug}: run this in the hub`,
    );
  }
  return ws;
}

export async function workspace(io: Io, assumeHub = false): Promise<Workspace> {
  const root = await repoRoot(io.cwd);
  const config = await loadConfig(root);
  const slugs = slugsOf(config);
  const repos = reposOf(config);
  const main = await mainCheckout(root);
  const slug = (await identify(main, slugs, config)) ?? (assumeHub ? config.hub : undefined);
  if (!slug) {
    throw new Error(
      `${main} is none of the configured repositories (${slugs.join(", ")}): run \`cupola workspace setup\` in the hub`,
    );
  }
  const here: RepoCheckout = { slug, main, isHub: slug === config.hub };
  let hubMain = here.isHub ? main : await gitConfig(main, "cupola.hub");
  if (!hubMain) {
    const parent = dirname(main);
    if (existsSync(join(parent, CONFIG_PATH)) && cloneDir(parent, slug) === main) hubMain = parent;
  }
  if (!hubMain) {
    throw new Error(
      `cannot find the hub ${config.hub} from ${main}: clone the repositories with \`cupola workspace setup\` in the hub`,
    );
  }
  const hub: RepoCheckout = { slug: config.hub, main: hubMain, isHub: true };
  const dirs = await checkoutDirs(hub.main);
  const codeOnly = new Set(repos.filter((r) => !same(slugs, r)).map((r) => r.toLowerCase()));
  const checkout = (s: string): RepoCheckout => {
    const known = canonical(repos, s);
    if (!known) throw new Error(`${s} is not a configured repository`);
    if (known === hub.slug) return hub;
    if (known === here.slug) return here;
    // Code mounted in the hub's tree is found where every worktree mounts it: its clone's name.
    const named = codeOnly.has(known.toLowerCase()) ? undefined : dirs.get(known.toLowerCase());
    const dir = named ? join(hub.main, named) : cloneDir(hub.main, known);
    if (!existsSync(join(dir, ".git"))) throw new NotClonedError(known, dir);
    return { slug: known, main: dir, isHub: false };
  };
  const components = resolveComponents(config);
  const component = (name: string) => {
    const c = components.find((x) => x.name === name);
    if (!c) throw new Error(`no component ${name} in the configuration`);
    return c;
  };
  return {
    config,
    root,
    here,
    hub,
    slugs,
    repos,
    checkout,
    repoOf: (name) => {
      const c = component(name);
      return canonical(slugs, c.repo) ?? c.repo;
    },
    codeRepoOf: (name) => {
      const c = component(name);
      const repo = c.code?.repo ?? c.repo;
      return canonical(repos, repo) ?? repo;
    },
    codeOf: (name) => component(name).code,
    host: (io2, s) => {
      const main = checkout(s).main;
      return io2.host ? io2.host(main) : hostFor(config, main, canonical(repos, s) ?? s);
    },
  };
}

async function hasBranch(main: string, branch: string): Promise<boolean> {
  try {
    await git(main, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

async function onOrigin(main: string, branch: string): Promise<boolean> {
  try {
    await git(main, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/** The epics of the hub, by the folders of its epics directory on origin's default branch (or here). */
async function hubEpicIds(ws: Workspace): Promise<string[]> {
  const base = await originDefaultBranch(ws.hub.main);
  const list = await git(ws.hub.main, [
    "ls-tree",
    "-d",
    "--name-only",
    base ? `refs/remotes/origin/${base}` : "HEAD",
    `${ws.config.paths.epics}/`,
  ]).catch(() => "");
  return list
    .split("\n")
    .filter((f) => f !== "")
    .map((f) => f.slice(ws.config.paths.epics.length + 1));
}

/**
 * The component a work id names by the method's naming: a spec
 * of an epic `<epic>-<component>`, a follow-up `-<n>`, a fix spec `-fix-<n>`,
 * and the e2e setup `e2e-<component>`.
 */
async function componentByName(ws: Workspace, id: string): Promise<string | undefined> {
  const names = resolveComponents(ws.config).map((c) => c.name);
  const e2e = /^e2e-(.+)$/.exec(id)?.[1];
  if (e2e && names.includes(e2e)) return e2e;
  for (const epic of await hubEpicIds(ws)) {
    if (!id.startsWith(`${epic}-`)) continue;
    const rest = id.slice(epic.length + 1);
    const c = names.find((n) => rest === n || new RegExp(`^${n}-(\\d+|fix-\\d+)$`).test(rest));
    if (c) return c;
  }
  return undefined;
}

/**
 * The repository a work item lives in: a component it is given; the
 * repository where its branch already is, locally or on origin; the component
 * its id names; otherwise the hub (cases' epics, ADRs, steering).
 */
export async function locateWork(
  ws: Workspace,
  id: string,
  opts: { component?: string | undefined; branch: string },
): Promise<RepoCheckout> {
  if (ws.slugs.length === 1) return ws.hub;
  if (opts.component) return ws.checkout(ws.repoOf(opts.component));
  const cloned = ws.slugs.flatMap((s) => {
    try {
      return [ws.checkout(s)];
    } catch {
      return [];
    }
  });
  for (const c of cloned) if (await hasBranch(c.main, opts.branch)) return c;
  const named = await componentByName(ws, id);
  if (named) return ws.checkout(ws.repoOf(named));
  for (const c of cloned) if (await onOrigin(c.main, opts.branch)) return c;
  // Merged and its branch gone: its document is on the default branch of its repository.
  for (const c of cloned) if (await hasDocument(c, id)) return c;
  return ws.hub;
}

/** Whether a repository's default branch (or its checkout) has the work's document. */
async function hasDocument(repo: RepoCheckout, id: string): Promise<boolean> {
  const base = await originDefaultBranch(repo.main);
  if (base) {
    // Clones are never pulled: what was merged since is on origin, not in the tracking ref.
    await git(repo.main, [
      "fetch",
      "--quiet",
      "origin",
      `+refs/heads/${base}:refs/remotes/origin/${base}`,
    ]).catch(() => "");
  }
  const refs = [...(base ? [`refs/remotes/origin/${base}`] : []), "HEAD"];
  const paths = [`.kiro/specs/${id}/spec.json`, specDocPath(id)];
  for (const ref of refs) {
    for (const path of paths) {
      try {
        await git(repo.main, ["cat-file", "-e", `${ref}:${path}`]);
        return true;
      } catch {
        // not there
      }
    }
  }
  return false;
}

/**
 * The repositories an epic touches: the hub, which holds the
 * epic's own record and acceptance-check scripts, then each repository of its
 * specs' components' code, in the configuration's order. Each is checked out:
 * its main checkout, or the checkout the command runs in when it is that one.
 */
export function epicRepos(ws: Workspace, components: string[]): RepoCheckout[] {
  const wanted = new Set(components.map((c) => ws.codeRepoOf(c)));
  return ws.repos
    .filter((s) => s === ws.hub.slug || wanted.has(s))
    .map((s) => (s === ws.here.slug ? { ...ws.here, main: ws.root } : ws.checkout(s)));
}

/**
 * Which configured repository a checkout is, without needing the hub: for a
 * checkout outside any workspace (a temporary clone, CI). Undefined when it
 * cannot tell.
 */
export async function identifyRepo(root: string, config: Config): Promise<string | undefined> {
  return identify(await mainCheckout(root), slugsOf(config), config);
}
