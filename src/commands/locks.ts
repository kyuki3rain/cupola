import {
  candidatesOf,
  type HeldLock,
  type Lock,
  type Profile,
  pushLock,
  readLocks,
  removeLock,
} from "../e2e.js";
import type { Io } from "../io.js";
import { type Runner, takeOverNames } from "../record.js";
import { ago } from "../status.js";
import { workspace } from "../workspace.js";

/**
 * Taking and releasing the locks of shared e2e environments for a phase.
 * A need names an environment or a pool (`pool:<name>`); each
 * takes one shared environment, all or none.
 */

export interface Claim {
  needs: string[];
  work: string;
  phase: string;
  runner: Runner;
  /** The run's active marker id: the lock's id, so that one take-over names both. */
  marker: string;
}

function inUse(env: string, held: HeldLock): string {
  const l = held.lock;
  return (
    `the shared e2e environment ${env} is in use by ${l.work} (${l.who}, session ${l.session}, since ${l.since}); ` +
    `if that session has ended, run again with --take-over ${l.id}`
  );
}

/** The needs the profile does not know: neither an environment nor a pool of shared ones. */
export function unknownNeeds(profile: Profile, needs: string[]): string[] {
  return needs.filter((n) => candidatesOf(profile, n) === undefined);
}

function needed(profile: Profile, need: string) {
  const candidates = candidatesOf(profile, need);
  if (!candidates) {
    throw new Error(
      `${need} is neither an environment nor a pool of shared environments in the e2e profile`,
    );
  }
  return candidates;
}

/**
 * Where an environment's lock lives: the repository of its component, so that every repository's
 * runs contend for one lock. A root alone,
 * with one repository.
 */
export type LockPlace = string | ((environment: string) => string);

function placeOf(where: LockPlace): (environment: string) => string {
  return typeof where === "string" ? () => where : where;
}

/** The locks of the environments, read from each root they live in. */
async function readAll(
  rootOf: (environment: string) => string,
  environments: string[],
): Promise<Map<string, HeldLock>> {
  const roots = [...new Set(environments.map(rootOf))];
  const out = new Map<string, HeldLock>();
  for (const root of roots) {
    for (const [env, held] of await readLocks(root)) if (rootOf(env) === root) out.set(env, held);
  }
  return out;
}

/** Every environment a set of needs may take. */
function envsOf(profile: Profile, needs: string[]): string[] {
  return needs.flatMap((n) => (candidatesOf(profile, n) ?? []).map((c) => c.id));
}

export type ClaimResult = { taken: string[]; tookOver: string[] } | { waiting: string };

/**
 * Takes a shared environment for each need; when one is in use, takes none —
 * giving back what it took, and what this work held already — and says why.
 */
export async function claimEnvironments(
  where: LockPlace,
  profile: Profile,
  claim: Claim,
): Promise<ClaimResult> {
  const rootOf = placeOf(where);
  const locks = await readAll(rootOf, envsOf(profile, claim.needs));
  const taken: string[] = [];
  const tookOver: string[] = [];
  // Every lock this call counts as this work's, with its commit: given back unless all are taken.
  const pushed: { env: string; sha: string }[] = [];
  const lockFor = (environment: string): Lock => ({
    kind: "lock",
    method: 1,
    id: claim.marker,
    environment,
    work: claim.work,
    phase: claim.phase,
    who: claim.runner.who,
    session: claim.runner.session,
    since: claim.runner.now,
    cli: claim.runner.cli,
  });
  const take = async (env: string, replacing?: HeldLock): Promise<boolean> => {
    if (replacing) await removeLock(rootOf(env), env, replacing.sha);
    const sha = await pushLock(rootOf(env), lockFor(env));
    if (!sha) return false;
    pushed.push({ env, sha });
    taken.push(env);
    return true;
  };
  const giveBack = async () => {
    for (const p of pushed) await removeLock(rootOf(p.env), p.env, p.sha);
  };

  // First choose an environment for every need, touching nothing: nobody's lock is taken
  // over by a run that would then wait anyway.
  type Choice = { env: string; held?: HeldLock; how: "keep" | "retake" | "free" | "over" };
  const choices: Choice[] = [];
  const chosen = (id: string) => choices.some((c) => c.env === id);
  for (const need of claim.needs) {
    const all = needed(profile, need);
    if (all.length === 0) continue; // no lock needed
    const candidates = all.filter((c) => !chosen(c.id));
    // Already this work's (a run resumed, perhaps in another session), then a free one, then a
    // take-over.
    const mine = candidates.find((c) => locks.get(c.id)?.lock.work === claim.work);
    const free = candidates.find((c) => !locks.has(c.id));
    const over = candidates.find((c) => {
      const held = locks.get(c.id);
      return held !== undefined && takeOverNames(claim.runner.takeOver, held.lock);
    });
    if (mine) {
      const held = locks.get(mine.id) as HeldLock;
      const same = held.lock.session === claim.runner.session && held.lock.id === claim.marker;
      choices.push({ env: mine.id, held, how: same ? "keep" : "retake" });
    } else if (free) choices.push({ env: free.id, how: "free" });
    else if (over)
      choices.push({ env: over.id, held: locks.get(over.id) as HeldLock, how: "over" });
    else {
      // It waits holding nothing: what this work held already is given back (all or none).
      for (const [env, held] of locks) {
        if (held.lock.work === claim.work) await removeLock(rootOf(env), env, held.sha);
      }
      const busy = candidates.map((c) => [c.id, locks.get(c.id)] as const).find(([, h]) => h);
      return {
        waiting: busy
          ? inUse(busy[0], busy[1] as HeldLock)
          : `every shared e2e environment for ${need} is taken by this run's other needs`,
      };
    }
  }
  try {
    for (const c of choices) {
      if (c.how === "keep" && c.held) {
        pushed.push({ env: c.env, sha: c.held.sha });
        taken.push(c.env);
        continue;
      }
      if (await take(c.env, c.how === "free" ? undefined : c.held)) {
        if (c.how === "over" && c.held) {
          const l = c.held.lock;
          tookOver.push(`${c.env} from ${l.work} (${l.who}, session ${l.session})`);
        }
        continue;
      }
      // Someone pushed first, just now.
      await giveBack();
      const now = await readAll(rootOf, [c.env]);
      const held = now.get(c.env);
      return {
        waiting: held
          ? inUse(c.env, held)
          : `the shared e2e environment ${c.env} was taken just now; run again`,
      };
    }
  } catch (error) {
    // All or none: a failure halfway gives back what this call took.
    await giveBack().catch(() => {});
    throw error;
  }
  return { taken, tookOver };
}

/** Releases this work's locks on the environments. */
export async function releaseEnvironments(
  where: LockPlace,
  environments: string[],
  work: string,
): Promise<void> {
  if (environments.length === 0) return;
  const rootOf = placeOf(where);
  const locks = await readAll(rootOf, environments);
  for (const env of environments) {
    const held = locks.get(env);
    if (held && held.lock.work === work) await removeLock(rootOf(env), env, held.sha);
  }
}

/** Why the needs cannot be met now, without taking anything; undefined when they can. */
export async function environmentsInUse(
  where: LockPlace,
  profile: Profile,
  needs: string[],
  work: string,
): Promise<string | undefined> {
  let locks: Map<string, HeldLock>;
  try {
    locks = await readAll(placeOf(where), envsOf(profile, needs));
  } catch {
    return undefined; // origin unreachable: the run itself will find out
  }
  for (const need of needs) {
    const candidates = candidatesOf(profile, need) ?? [];
    if (candidates.length === 0) continue;
    const open = candidates.some((c) => {
      const held = locks.get(c.id);
      return !held || held.lock.work === work;
    });
    if (!open) {
      const [env, held] = candidates.map((c) => [c.id, locks.get(c.id)] as const)[0] as [
        string,
        HeldLock,
      ];
      return inUse(env, held);
    }
  }
  return undefined;
}

/** A shared environment's lock, as `cupola locks` lists it. */
export interface ListedLock {
  environment: string;
  component: string;
  repo: string;
  work: string;
  phase: string;
  who: string;
  session: string;
  since: string;
  /** How long ago it was taken, in words. */
  ago: string | null;
  /** The id `--take-over` names, once a human judges that the session has ended. */
  id: string;
}

/**
 * `cupola locks [<component>]`: the locks on shared e2e environments, read from origin of each
 * repository that keeps a component's work. Read only: nothing is taken or released.
 */
export async function listLocks(
  io: Io,
  component: string | undefined,
  opts: { json: boolean },
): Promise<number> {
  const ws = await workspace(io);
  if (component !== undefined && !ws.config.components.some((c) => c.name === component))
    throw new Error(`${component} is not a component of the configuration`);
  const now = io.now?.() ?? new Date();
  const locks: ListedLock[] = [];
  const unreachable: string[] = [];
  for (const slug of ws.slugs) {
    let root: string;
    try {
      root = slug === ws.here.slug ? ws.root : ws.checkout(slug).main;
    } catch {
      unreachable.push(`${slug}: not cloned (\`cupola workspace setup\`)`);
      continue;
    }
    let held: Map<string, HeldLock>;
    try {
      held = await readLocks(root);
    } catch {
      unreachable.push(`${slug}: its origin could not be read`);
      continue;
    }
    for (const [environment, { lock }] of held) {
      // An environment is named `<component>.<name>`.
      const of = environment.split(".")[0] ?? "";
      if (component !== undefined && of !== component) continue;
      locks.push({
        environment,
        component: of,
        repo: slug,
        work: lock.work,
        phase: lock.phase,
        who: lock.who,
        session: lock.session,
        since: lock.since,
        ago: ago(lock.since, now) ?? null,
        id: lock.id,
      });
    }
  }
  locks.sort((a, b) => a.environment.localeCompare(b.environment));
  if (opts.json) {
    io.out(JSON.stringify({ locks, ...(unreachable.length > 0 ? { unreachable } : {}) }));
    return 0;
  }
  if (locks.length === 0) io.out("No shared e2e environment is locked.");
  for (const l of locks) {
    io.out(
      `${l.environment}: ${l.work} (${l.phase}), ${l.who}, session ${l.session}, since ${l.since}` +
        `${l.ago ? ` (${l.ago})` : ""}; if that session has ended, its run takes it over with --take-over ${l.id}`,
    );
  }
  for (const u of unreachable) io.out(`not read: ${u}`);
  return 0;
}
