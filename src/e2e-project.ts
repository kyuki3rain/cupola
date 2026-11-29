import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { E2E_PROFILE, type Profile, parseProfile } from "./e2e.js";
import { git, originDefaultBranch } from "./git.js";
import type { Workspace } from "./workspace.js";

/**
 * The e2e profile of a whole project: this branch's own, and with
 * several repositories every other repository's from its origin's default
 * branch — an environment may cover components of other repositories. Each
 * environment's lock lives in the repository of its component.
 */
export interface ProjectProfile {
  profile: Profile | undefined;
  /** The root an environment's lock is pushed to. */
  rootOf: (environment: string) => string;
  /** The other repositories' profiles, copied for the phase to read (absolute paths). */
  others: string[];
}

export async function projectProfile(
  ws: Workspace,
  root: string,
  own: string | undefined,
): Promise<ProjectProfile> {
  const mine = own === undefined ? undefined : parseProfile(own);
  const environments = [...(mine?.environments ?? [])];
  const others: string[] = [];
  for (const slug of ws.slugs) {
    if (slug === ws.here.slug) continue;
    let main: string;
    try {
      main = ws.checkout(slug).main;
    } catch {
      continue;
    }
    const base = await originDefaultBranch(main);
    let raw: string;
    try {
      raw = await git(main, ["show", `refs/remotes/origin/${base ?? "main"}:${E2E_PROFILE}`]);
    } catch {
      continue;
    }
    const theirs = parseProfile(raw);
    // Only the environments of components that live there: each repository speaks for its own.
    const added = theirs.environments.filter(
      (e) => !environments.some((x) => x.id === e.id) && safeRepo(ws, e.component) === slug,
    );
    if (added.length === 0) continue;
    environments.push(...added);
    const copy = await git(root, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      `cupola/e2e/${slug.replace("/", "--")}.md`,
    ]);
    await mkdir(dirname(copy), { recursive: true });
    await writeFile(copy, raw);
    others.push(copy);
  }
  const profile =
    mine || environments.length > 0
      ? { front: mine?.front, environments, strays: mine?.strays ?? [] }
      : undefined;
  const component = (env: string) =>
    environments.find((e) => e.id === env)?.component ?? env.split(".")[0] ?? "";
  const rootOf = (env: string) => {
    const slug = safeRepo(ws, component(env));
    if (!slug || slug === ws.here.slug) return root;
    return ws.checkout(slug).main;
  };
  return { profile, rootOf, others };
}

function safeRepo(ws: Workspace, component: string): string | undefined {
  try {
    return ws.repoOf(component);
  } catch {
    return undefined;
  }
}
