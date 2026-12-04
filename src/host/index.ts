import { type Config, ConfigError, type HostKind, hostKindOf, loadConfig } from "../config.js";
import { repoRoot } from "../repo.js";
import { identifyRepo } from "../workspace.js";
import { gitHost } from "./git.js";
import { github } from "./github.js";
import { type CodeHost, MergedOnHost } from "./host.js";

/** The adapter of a host kind for a repository's checkout. */
export function hostOf(kind: HostKind, dir: string, slug: string): CodeHost {
  return kind === "git" ? gitHost(dir, slug) : github(dir);
}

/** The host of a configured repository, through its checkout. */
export function hostFor(config: Config, dir: string, slug: string): CodeHost {
  return hostOf(hostKindOf(config, slug), dir, slug);
}

/**
 * The code host of the repository checked out at `dir`, by its
 * configuration: which repository it is, and that repository's host. Resolved
 * on the first call, so that making it costs nothing. Without a configuration,
 * GitHub.
 */
export function codeHost(dir: string): CodeHost {
  let resolved: Promise<CodeHost> | undefined;
  const host = () => {
    resolved ??= (async () => {
      const root = await repoRoot(dir);
      let config: Config;
      try {
        config = await loadConfig(root);
      } catch (error) {
        if (error instanceof ConfigError && error.problems.length === 0) return github(dir);
        throw error;
      }
      const slug = (await identifyRepo(root, config)) ?? config.hub;
      return hostFor(config, dir, slug);
    })();
    return resolved;
  };
  return {
    findChange: async (...a) => (await host()).findChange(...a),
    openChange: async (...a) => (await host()).openChange(...a),
    body: async (...a) => (await host()).body(...a),
    reach: async (...a) => (await host()).reach(...a),
    setBody: async (...a) => (await host()).setBody(...a),
    markReady: async (...a) => (await host()).markReady(...a),
    closeChange: async (...a) => (await host()).closeChange(...a),
    markDraft: async (...a) => (await host()).markDraft(...a),
    requestReview: async (...a) => (await host()).requestReview(...a),
    feedback: async (...a) => (await host()).feedback(...a),
    answer: async (...a) => (await host()).answer(...a),
    reactions: async (...a) => (await host()).reactions(...a),
    reply: async (...a) => (await host()).reply(...a),
    hasCi: async () => (await host()).hasCi(),
    checks: async (...a) => (await host()).checks(...a),
    merge: async (number) => {
      const h = await host();
      if (!h.merge) throw new MergedOnHost("changes on this host are merged on the host itself");
      return h.merge(number);
    },
  };
}
