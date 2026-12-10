import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { candidatesOf, E2E_PROFILE, type Profile, parseProfile } from "../e2e.js";
import { projectProfile } from "../e2e-project.js";
import { git } from "../git.js";
import { appendEvent, type Ctx } from "./ctx.js";
import type { Derived, Request } from "./derive.js";
import { type About, aboutKey } from "./events.js";
import { reconcileHolder, whereIAm } from "./holders.js";
import { fetchDefaultBranch } from "./merges.js";
import { workspaceOf } from "./places.js";
import type { State } from "./state.js";
import { waitUntil } from "./wait.js";

/**
 * Exclusive use of the shared e2e environments, in the log (docs/model.md, "Waiting and
 * exclusive use"): a phase that needs environments requests each as the resource
 * `e2e:<environment>` and waits until its requests are the earliest unreleased; the requests
 * are released when the phase is recorded. The profile (`.kiro/steering/e2e.md`) is read, never
 * written, and only to know which needs are real and which environments a pool has.
 */

export const envResource = (environment: string) => `e2e:${environment}`;
export const isEnvResource = (resource: string) => resource.startsWith("e2e:");

export interface EnvironmentProfile {
  profile: Profile | undefined;
  /** Copies of the other repositories' profiles, for the phase to read. */
  others: string[];
}

/**
 * The project's e2e profile as a phase in `root` sees it: this branch's own, else the default
 * branch's (an environment set up after the branch started), and with several repositories each
 * other repository's.
 */
export async function profileOf(ctx: Ctx, root: string): Promise<EnvironmentProfile> {
  let own: string | undefined;
  try {
    own = await readFile(join(root, E2E_PROFILE), "utf8");
  } catch {
    try {
      const base = await fetchDefaultBranch(root);
      own = await git(root, ["show", `${base.ref}:${E2E_PROFILE}`]);
    } catch {
      own = undefined;
    }
  }
  const ws = await workspaceOf(ctx);
  if (ws) {
    const project = await projectProfile(ws, root, own);
    return { profile: project.profile, others: project.others };
  }
  return { profile: own === undefined ? undefined : parseProfile(own), others: [] };
}

/** The needs the profile does not know: neither an environment nor a pool of shared ones. */
export function unknownNeeds(profile: Profile | undefined, needs: string[]): string[] {
  return needs.filter((n) => !profile || candidatesOf(profile, n) === undefined);
}

const queue = (derived: Derived, resource: string) => {
  const l = derived.locks[resource];
  return l ? 1 + l.waiting.length : 0;
};

/**
 * The environment each need takes, all or none: an environment by its id, a pool's free member
 * (else the one with the shortest queue). An emulator or an isolated environment needs no lock
 * and takes nothing. Two needs never take the same one.
 */
export function chooseEnvironments(profile: Profile, derived: Derived, needs: string[]): string[] {
  const chosen: string[] = [];
  for (const need of [...needs].sort()) {
    const candidates = candidatesOf(profile, need);
    if (candidates === undefined) throw new Error(`${need} is not an environment or a pool`);
    const open = candidates.filter((c) => !chosen.includes(c.id));
    if (candidates.length > 0 && open.length === 0)
      throw new Error(`${need} is needed more than it has shared environments`);
    const best = [...open].sort(
      (a, b) =>
        queue(derived, envResource(a.id)) - queue(derived, envResource(b.id)) ||
        a.id.localeCompare(b.id),
    )[0];
    if (best) chosen.push(best.id);
  }
  return chosen.sort();
}

/** The unreleased requests of a phase's environments. */
export function requestsOf(derived: Derived, about: About): Request[] {
  return Object.values(derived.requests).filter(
    (r) => !r.released && isEnvResource(r.resource) && aboutKey(r.about) === aboutKey(about),
  );
}

export interface WaitBudget {
  timeoutSeconds: number;
  intervalSeconds: number;
}

export type Acquired = { held: true } | { held: false; resource: string; holder?: Request };

/**
 * Requests every environment and waits for each in turn, in the order of their names, so that
 * two phases that need the same several never wait on each other. A request this phase made
 * before (another session resuming it) is used again. When the budget runs out nothing stays
 * requested: a waiter whose runner went away would hold the others up.
 */
export async function acquireEnvironments(
  ctx: Ctx,
  st: State,
  about: About,
  environments: string[],
  budget: WaitBudget,
): Promise<Acquired> {
  const now = () => (ctx.io.now?.() ?? new Date()).getTime();
  const deadline = now() + budget.timeoutSeconds * 1000;
  for (const environment of [...environments].sort()) {
    const resource = envResource(environment);
    let id = requestsOf(st.derived, about).find((r) => r.resource === resource)?.id;
    if (!id) {
      id = `e2e-${ctx.session}-${randomBytes(3).toString("hex")}`;
      await appendEvent(ctx, "lock.requested", about, { id, resource, ...whereIAm(ctx) });
    }
    const waiter = id;
    const result = await waitUntil(
      ctx.log,
      { kind: "holds", request: id },
      {
        trusted: ctx.trusted,
        whileWaiting: (d, e) => reconcileHolder(ctx, { request: waiter, about, resource }, d, e),
        timeoutMs: Math.max(0, deadline - now()),
        intervalMs: budget.intervalSeconds * 1000,
        ...(ctx.io.sleep ? { sleep: ctx.io.sleep } : {}),
        ...(ctx.io.now ? { now } : {}),
      },
    );
    if (!result.held) {
      const holder = result.derived.locks[resource]?.holder;
      for (const r of requestsOf(result.derived, about))
        await appendEvent(ctx, "lock.released", about, {
          request: r.id,
          reason: "gave up waiting",
        });
      return { held: false, resource, ...(holder ? { holder } : {}) };
    }
  }
  return { held: true };
}

/** Releases the phase's environments: it was recorded (whatever its outcome), or its work stopped. */
export async function releaseEnvironments(
  ctx: Ctx,
  derived: Derived,
  about: About,
  reason?: string,
): Promise<void> {
  for (const r of requestsOf(derived, about))
    await appendEvent(ctx, "lock.released", about, {
      request: r.id,
      ...(reason ? { reason } : {}),
    });
}
