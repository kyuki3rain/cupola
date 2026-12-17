import { ConfigError, hostKindOf, loadConfig, pathsAt } from "../config.js";
import { liveSpecs } from "../core/derive.js";
import { parseEpicDoc } from "../core/epic-doc.js";
import { fetchDefaultBranch } from "../core/merges.js";
import { epicBranch, epicDocPath } from "../core/names.js";
import type { Adapter } from "../core/sync.js";
import { git } from "../git.js";
import { github } from "../host/github.js";
import { githubIssues } from "../tracker/github-issues.js";
import { identifyRepo, workspaceAt } from "../workspace.js";
import { githubAdapter } from "./github.js";
import { ghForum } from "./github-forum.js";
import { trackerAdapter } from "./tracker.js";

/**
 * The adapters of a project, by its configuration: one per kind of host in use. A `git` host has
 * none (plain git: `cupola status` is its only window), and without a configuration there is
 * no host to know. This is the one place the core's seam meets the adapters.
 *
 * A change names its repository as `origin` while one repository is all there is (the hub's own
 * checkout); that is the hub's slug here.
 */
export async function adaptersFor(root: string, say?: (line: string) => void): Promise<Adapter[]> {
  let config: Awaited<ReturnType<typeof loadConfig>>;
  try {
    config = await loadConfig(root);
  } catch (error) {
    if (error instanceof ConfigError) return [];
    throw error;
  }
  // Cases on GitHub issues: what a person marks there (the ready label) is read at every sync.
  const tracker =
    config.tracker.kind === "github-issues"
      ? [trackerAdapter("github-issues", githubIssues(root, config.hub, config.trust))]
      : [];
  const hubSlug = (await identifyRepo(root, config)) ?? config.hub;
  const onGithub = (slug: string) => hostKindOf(config, slug) === "github";
  if (!onGithub(hubSlug)) return tracker;
  const defaultBranch = new Map<string, Promise<string>>();
  // The other repositories of the project that are on GitHub, found where the workspace has cloned
  // them; one that is not cloned here shows nothing (its changes read as not merged, too).
  const others = new Map<string, string>();
  try {
    const ws = await workspaceAt(root);
    for (const repo of ws.repos)
      if (repo.toLowerCase() !== hubSlug.toLowerCase() && onGithub(repo))
        try {
          others.set(repo.toLowerCase(), ws.checkout(repo).main);
        } catch {
          // not cloned
        }
  } catch {
    // not a workspace of several repositories: the hub is all there is
  }
  return [
    ...tracker,
    githubAdapter({
      language: config.language,
      ...(say ? { say } : {}),
      // The epic's document as the default branch has it once released; no title is no error.
      epicTitle: async (work) => {
        const ref = (await fetchDefaultBranch(root).catch(() => undefined))?.ref;
        if (!ref) return undefined;
        const path = epicDocPath(await pathsAt(root), work);
        return parseEpicDoc(await git(root, ["show", `${ref}:${path}`]), path).title;
      },
      epicGoals: async (work) => {
        const ref = (await fetchDefaultBranch(root).catch(() => undefined))?.ref;
        if (!ref) return undefined;
        const path = epicDocPath(await pathsAt(root), work);
        return parseEpicDoc(await git(root, ["show", `${ref}:${path}`]), path).specs.map((x) => ({
          id: x.id,
          ...(x.goal ? { goal: x.goal } : {}),
        }));
      },
      epicPath: async (work) => epicDocPath(await pathsAt(root), work),
      epicSpecs: async (work) => {
        const ref = (await fetchDefaultBranch(root).catch(() => undefined))?.ref;
        if (!ref) return undefined;
        const path = epicDocPath(await pathsAt(root), work);
        return parseEpicDoc(await git(root, ["show", `${ref}:${path}`]), path).specs.map(
          (x) => x.id,
        );
      },
      repo: (name) => {
        const slug = name === "origin" ? hubSlug : name;
        const dir = slug === hubSlug ? root : others.get(slug.toLowerCase());
        if (!dir) return undefined;
        return {
          host: github(dir),
          forum: ghForum(dir),
          // A spec of an epic with several specs integrates on the epic's branch (the release gate
          // merges that into the default branch); anything else goes to the default branch.
          base: async (c, view) => {
            // What the change was opened against is what the gate's text says too (one source).
            if (c.base) return c.base;
            if (c.about.kind === "spec") {
              const w = view.derived.works[c.about.work];
              if (w && liveSpecs(w).length > 1) return epicBranch(c.about.work);
            }
            let name = defaultBranch.get(dir);
            if (!name) {
              name = fetchDefaultBranch(dir).then((b) => b.name);
              defaultBranch.set(dir, name);
            }
            return name;
          },
        };
      },
    }),
  ];
}
