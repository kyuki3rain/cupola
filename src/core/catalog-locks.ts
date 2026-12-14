import { appendEvent, type Ctx } from "./ctx.js";
import type { Derived, Request } from "./derive.js";
import { type About, aboutKey } from "./events.js";
import { isCatalogResource } from "./names.js";

/**
 * Requests for a component's catalog (`catalog:<component>`) left in the log by an earlier version,
 * which locked the catalog for as long as a work ran. Nothing requests one now (docs/model.md: the
 * catalog is not locked; its entries are checked again before a merge), but a request already in a
 * log is still freed when its work ends (`run finish`) or by a person, and shown until then.
 */

/** The unreleased requests for catalogs that were made for `about`. */
export function catalogRequestsOf(derived: Derived, about: About): Request[] {
  return Object.values(derived.requests).filter(
    (r) => !r.released && isCatalogResource(r.resource) && aboutKey(r.about) === aboutKey(about),
  );
}

/** The work an about belongs to, when it is a work or one of its specs. */
const workOf = (about: About): string | undefined =>
  about.kind === "work" ? about.id : about.kind === "spec" ? about.work : undefined;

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
