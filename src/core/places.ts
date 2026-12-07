import { type Workspace, workspace } from "../workspace.js";
import type { Ctx } from "./ctx.js";

/**
 * Where a component's work happens (docs/model.md, "Spec": skills see components, the CLI maps
 * them to repositories). A place is a repository and its main checkout. Epics, the log and the
 * locks stay in the hub; a spec's branch and worktree are in its component's repository. A
 * project with no configuration, or with one repository, is all hub.
 */
export interface Place {
  /** `owner/name`, or "origin" for a project whose configuration names no repository. */
  repo: string;
  /** The main checkout of the repository: worktrees are made next to it. */
  main: string;
}

const cached = new WeakMap<Ctx, Promise<Workspace | undefined>>();

export async function workspaceOf(ctx: Ctx): Promise<Workspace | undefined> {
  let w = cached.get(ctx);
  if (!w) {
    w = workspace(ctx.io).catch(() => undefined);
    cached.set(ctx, w);
  }
  return w;
}

/** The hub: where the log, the epics' documents and their G1 are. */
export async function hubPlace(ctx: Ctx): Promise<Place> {
  const ws = await workspaceOf(ctx);
  return { repo: ws?.hub.slug ?? "origin", main: ctx.main };
}

/** The place of a repository, by the slug a change records; the hub for "origin". */
export async function placeOfRepo(ctx: Ctx, repo: string): Promise<Place> {
  const hub = await hubPlace(ctx);
  if (repo === "origin" || repo.toLowerCase() === hub.repo.toLowerCase()) return hub;
  const ws = await workspaceOf(ctx);
  if (!ws) throw new Error(`${repo} is not a configured repository`);
  const found = ws.checkout(repo);
  return { repo: found.slug, main: found.main };
}

/** The place a component's specs work in: the repository that keeps the component. */
export async function placeOf(ctx: Ctx, component: string): Promise<Place> {
  const ws = await workspaceOf(ctx);
  if (!ws || ws.slugs.length === 1) return hubPlace(ctx);
  return placeOfRepo(ctx, ws.repoOf(component));
}

/** The checkout to ask git in: the one the command runs in for the hub (possibly a worktree), else the main one. */
export function rootOfPlace(ctx: Ctx, place: Place): string {
  return place.main === ctx.main ? ctx.root : place.main;
}

/** The places an epic works in: the hub (its document), then each spec's repository. */
export async function placesOfEpic(ctx: Ctx, specs: { component: string }[]): Promise<Place[]> {
  const out = [await hubPlace(ctx)];
  for (const s of specs) {
    const place = await placeOf(ctx, s.component);
    if (!out.some((p) => p.main === place.main)) out.push(place);
  }
  return out;
}
