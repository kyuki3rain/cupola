import { randomBytes } from "node:crypto";
import { appendEvent, type Ctx } from "./ctx.js";
import type { Derived, Request } from "./derive.js";
import { type About, aboutKey } from "./events.js";
import { whereIAm } from "./holders.js";
import { catalogResource, isCatalogResource } from "./names.js";
import type { State } from "./state.js";
import { waitUntil } from "./wait.js";

/**
 * Exclusive use of a component's catalog, in the log (docs/model.md, "Waiting and exclusive use"):
 * a catalog run, and a spec that changes the same component's catalog, request
 * `catalog:<component>` and wait until their request is the earliest unreleased. Unlike a shared
 * environment, which a phase holds for a moment, the catalog is held until its work ends: a
 * catalog merged while another change to the same entries is still going would record stale
 * behavior over it, so the request stays through the gate and goes when the work is done or
 * stopped (`run finish`), or when a person frees it.
 */

export interface WaitBudget {
  timeoutSeconds: number;
  intervalSeconds: number;
}

export type Acquired = { held: true } | { held: false; resource: string; holder?: Request };

/** The unreleased requests for catalogs that were made for `about`. */
export function catalogRequestsOf(derived: Derived, about: About): Request[] {
  return Object.values(derived.requests).filter(
    (r) => !r.released && isCatalogResource(r.resource) && aboutKey(r.about) === aboutKey(about),
  );
}

/** The work an about belongs to, when it is a work or one of its specs. */
const workOf = (about: About): string | undefined =>
  about.kind === "work" ? about.id : about.kind === "spec" ? about.work : undefined;

/**
 * Requests the catalog of `component` for `about` and waits for it. A request made before (by
 * another session resuming the work) is used again. When the budget runs out the request is
 * withdrawn, so that a runner that went away holds nobody up.
 */
export async function acquireCatalog(
  ctx: Ctx,
  st: State,
  about: About,
  component: string,
  budget: WaitBudget,
): Promise<Acquired> {
  const resource = catalogResource(component);
  let id = catalogRequestsOf(st.derived, about).find((r) => r.resource === resource)?.id;
  if (!id) {
    id = `catalog-${ctx.session}-${randomBytes(3).toString("hex")}`;
    await appendEvent(ctx, "lock.requested", about, { id, resource, ...whereIAm(ctx) });
  }
  const result = await waitUntil(
    ctx.log,
    { kind: "holds", request: id },
    {
      trusted: ctx.trusted,
      timeoutMs: budget.timeoutSeconds * 1000,
      intervalMs: budget.intervalSeconds * 1000,
      ...(ctx.io.sleep ? { sleep: ctx.io.sleep } : {}),
      ...(ctx.io.now ? { now: () => (ctx.io.now as () => Date)().getTime() } : {}),
    },
  );
  if (result.held) return { held: true };
  await appendEvent(ctx, "lock.released", about, { request: id, reason: "gave up waiting" });
  const holder = result.derived.locks[resource]?.holder;
  return { held: false, resource, ...(holder ? { holder } : {}) };
}

/** Releases every catalog the work (and its specs) requested: it ended, or a person says so. */
export async function releaseCatalogs(
  ctx: Ctx,
  derived: Derived,
  work: string,
  reason: string,
): Promise<string[]> {
  const out: string[] = [];
  for (const r of Object.values(derived.requests)) {
    if (r.released || !isCatalogResource(r.resource) || workOf(r.about) !== work) continue;
    await appendEvent(ctx, "lock.released", r.about, { request: r.id, reason });
    out.push(r.id);
  }
  return out;
}

/** Whether the work still has a catalog requested (held or waiting): something to tidy up. */
export function catalogsLeft(derived: Derived, work: string): boolean {
  return Object.values(derived.requests).some(
    (r) => !r.released && isCatalogResource(r.resource) && workOf(r.about) === work,
  );
}

/**
 * What a phase that waits for a catalog says: who holds it and since when, when it is someone
 * else's. Only the one next step is the AI's (the run waits).
 */
export function waitingForCatalog(st: State, about: About, component: string): string {
  const l = st.derived.locks[catalogResource(component)];
  if (!l || aboutKey(l.holder.about) === aboutKey(about)) return "";
  const holder = l.holder.by.kind === "person" ? l.holder.by.id : l.holder.by.session;
  return `; it waits for the catalog of ${component}: held by ${holder} (${aboutKey(l.holder.about)}) since ${l.holder.at} (a person frees a holder whose session is gone: cupola run release <work> --resource ${catalogResource(component)} --reason <why>)`;
}
