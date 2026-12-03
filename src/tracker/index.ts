import { type Config, cloneUrlOf } from "../config.js";
import { git } from "../git.js";
import { repoOf } from "../host/github.js";
import { sameUrl } from "../workspace.js";
import { filesTracker } from "./files.js";
import { githubIssues } from "./github-issues.js";
import type { Tracker } from "./tracker.js";

/**
 * The tracker the configuration names. Cases live in the hub: the
 * github-issues tracker names it on every call; the files tracker writes to
 * origin's `cupola/work`, so it runs only in the hub's own checkout.
 */
export async function trackerFor(root: string, config: Config): Promise<Tracker> {
  if (config.tracker.kind === "github-issues") return githubIssues(root, config.hub, config.trust);
  let url = "";
  try {
    url = await git(root, ["remote", "get-url", "origin"]);
  } catch {
    url = "";
  }
  // A local path names no hosted repository to compare with the hub: taken as the hub.
  const local = /^(\/|file:|[A-Za-z]:[\\/]|\.)/.test(url);
  const origin = repoOf(url);
  // A hub on another host names its clone URL, or was recorded as the hub by `workspace setup`.
  const named = await git(root, ["config", "--get", "cupola.repo"]).catch(() => "");
  const isHub =
    origin === config.hub.toLowerCase() ||
    sameUrl(cloneUrlOf(config, config.hub), url) ||
    named.toLowerCase() === config.hub.toLowerCase();
  if (!local && !isHub) {
    throw new Error(
      `the files tracker keeps cases in the hub ${config.hub}, but origin here is ${origin ?? "missing"}; run from the hub's checkout`,
    );
  }
  return filesTracker(root);
}
