import { ConfigError, hostKindOf, loadConfig } from "../config.js";
import { repoRoot } from "../repo.js";
import { identifyRepo } from "../workspace.js";
import { github } from "./github.js";
import type { CodeHost } from "./host.js";

/**
 * The code host of the repository checked out at `dir`, by its configuration: which repository
 * it is, and that repository's host. A plain git host has no change to open: undefined. Without
 * a configuration, GitHub.
 */
export async function codeHostAt(dir: string): Promise<CodeHost | undefined> {
  const root = await repoRoot(dir);
  let config: Awaited<ReturnType<typeof loadConfig>>;
  try {
    config = await loadConfig(root);
  } catch (error) {
    if (error instanceof ConfigError && error.problems.length === 0) return github(dir);
    throw error;
  }
  const slug = (await identifyRepo(root, config)) ?? config.hub;
  return hostKindOf(config, slug) === "git" ? undefined : github(dir);
}
