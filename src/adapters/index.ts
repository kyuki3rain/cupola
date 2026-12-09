import { ConfigError, hostKindOf, loadConfig, pathsAt } from "../config.js";
import { liveSpecs } from "../core/derive.js";
import { parseEpicDoc } from "../core/epic-doc.js";
import { fetchDefaultBranch } from "../core/merges.js";
import { epicBranch, epicDocPath } from "../core/names.js";
import type { Adapter } from "../core/sync.js";
import { git } from "../git.js";
import { github } from "../host/github.js";
import { identifyRepo } from "../workspace.js";
import { githubAdapter } from "./github.js";
import { ghForum } from "./github-forum.js";

/**
 * The adapters of a project, by its configuration: one per kind of host in use. A `git` host has
 * none (plain git: `cupola status` is its only window), and without a configuration there is
 * no host to know. This is the one place the core's seam meets the adapters.
 *
 * A change names its repository as `origin` while one repository is all there is (the hub's own
 * checkout); that is the hub's slug here.
 */
export async function adaptersFor(root: string): Promise<Adapter[]> {
  let config: Awaited<ReturnType<typeof loadConfig>>;
  try {
    config = await loadConfig(root);
  } catch (error) {
    if (error instanceof ConfigError) return [];
    throw error;
  }
  const hubSlug = (await identifyRepo(root, config)) ?? config.hub;
  const onGithub = (slug: string) => hostKindOf(config, slug) === "github";
  if (!onGithub(hubSlug)) return [];
  let defaultBranch: Promise<string> | undefined;
  return [
    githubAdapter({
      language: config.language,
      // The epic's document as the default branch has it once released; no title is no error.
      epicTitle: async (work) => {
        const ref = (await fetchDefaultBranch(root).catch(() => undefined))?.ref;
        if (!ref) return undefined;
        const path = epicDocPath(await pathsAt(root), work);
        return parseEpicDoc(await git(root, ["show", `${ref}:${path}`]), path).title;
      },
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
        // Repositories other than the hub's are reached through their own checkouts, which the
        // multi-repository workspace code owns; until it is wired here only the hub is shown.
        if (slug !== hubSlug) return undefined;
        return {
          host: github(root),
          forum: ghForum(root),
          // A spec of an epic with several specs integrates on the epic's branch (the release gate
          // merges that into the default branch); anything else goes to the default branch.
          base: async (c, view) => {
            if (c.about.kind === "spec") {
              const w = view.derived.works[c.about.work];
              if (w && liveSpecs(w).length > 1) return epicBranch(c.about.work);
            }
            defaultBranch ??= fetchDefaultBranch(root).then((b) => b.name);
            return defaultBranch;
          },
        };
      },
    }),
  ];
}
