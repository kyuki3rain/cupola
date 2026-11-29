import type { Change, CodeHost } from "./host/host.js";
import type { Io } from "./io.js";
import { epicBranchName } from "./spec.js";
import { epicRepos, type RepoCheckout, type Workspace } from "./workspace.js";

/**
 * The release of an epic with two or more specs across repositories: one `release` change per
 * repository the epic touches, from its epic
 * branch into its default branch, merged in dependency order.
 */

export interface Release {
  repo: RepoCheckout;
  /** 1-based position in the merge order. */
  order: number;
  of: number;
}

/**
 * The merge order: a repository whose specs others rely on (`after`) comes
 * first; otherwise the configuration's order. The hub, when it holds no spec
 * of the epic, comes last: it carries the epic's own files (system catalog,
 * acceptance-check scripts). With every document in the hub, it comes last
 * too, unless another repository relies on code in it. A cycle across
 * repositories falls back to the configuration's order.
 */
export function releaseOrder(
  ws: Workspace,
  specs: { component: string; after?: string[] | undefined }[],
): RepoCheckout[] {
  const repos = epicRepos(
    ws,
    specs.map((s) => s.component),
  );
  const own = new Set(specs.map((s) => ws.codeRepoOf(s.component)));
  const ordered = repos.filter((r) => own.has(r.slug));
  const before = new Map<string, Set<string>>(ordered.map((r) => [r.slug, new Set()]));
  for (const s of specs) {
    const to = ws.codeRepoOf(s.component);
    for (const a of s.after ?? []) {
      const from = ws.codeRepoOf(a);
      if (from !== to) before.get(to)?.add(from);
    }
  }
  const out: RepoCheckout[] = [];
  const placed = new Set<string>();
  while (out.length < ordered.length) {
    const next = ordered.find(
      (r) => !placed.has(r.slug) && [...(before.get(r.slug) ?? [])].every((b) => placed.has(b)),
    );
    if (!next) {
      // A cycle: the rest in the configuration's order.
      for (const r of ordered) if (!placed.has(r.slug)) out.push(r);
      break;
    }
    out.push(next);
    placed.add(next.slug);
  }
  const hub = repos.find((r) => r.isHub);
  if (hub && !own.has(hub.slug)) out.push(hub);
  // With every document in the hub, its release carries every spec's catalog: it goes after
  // the code, unless code elsewhere relies on the hub's own code, which must be deployed first.
  if (hub && own.has(hub.slug) && ws.config.documents === "hub") {
    const relied = [...before.values()].some((from) => from.has(hub.slug));
    if (!relied) return [...out.filter((r) => r.slug !== hub.slug), hub];
  }
  return out;
}

/** The releases of an epic, in merge order. */
export function releasesOf(
  ws: Workspace,
  specs: { component: string; after?: string[] | undefined }[],
): Release[] {
  const order = releaseOrder(ws, specs);
  return order.map((repo, i) => ({ repo, order: i + 1, of: order.length }));
}

/**
 * A release change's description for one repository: its marker names the
 * repository and its place in the order, and the "Merge order" line says so.
 */
export function releaseBody(body: string, release: Release, all: Release[]): string {
  const names = all.map((r) => r.repo.slug).join(" → ");
  const previous = all[release.order - 2]?.repo.slug;
  const line = `- Merge order: **${release.order} of ${release.of}** — ${names}. ${
    previous ? `Merge this after ${previous} is deployed.` : "Merge this first."
  }`;
  return body
    .replace(
      /(<!--\s*cupola:change\s+)(\{.*?\})(\s*-->)/,
      (_m, a: string, json: string, c: string) => {
        let marker: { [key: string]: unknown };
        try {
          marker = JSON.parse(json) as { [key: string]: unknown };
        } catch {
          return `${a}${json}${c}`;
        }
        return `${a}${JSON.stringify({ ...marker, repo: release.repo.slug, order: release.order, of: release.of })}${c}`;
      },
    )
    .replace(/^- Merge order:.*$/m, line);
}

/** Each release with its change, if opened. */
export async function releaseChanges(
  io: Io,
  ws: Workspace,
  epic: string,
  releases: Release[],
): Promise<(Release & { change: Change | null; host: CodeHost })[]> {
  const out: (Release & { change: Change | null; host: CodeHost })[] = [];
  for (const r of releases) {
    const host = ws.host(io, r.repo.slug);
    out.push({ ...r, host, change: (await host.findChange(epicBranchName(epic))) ?? null });
  }
  return out;
}
