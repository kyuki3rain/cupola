import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import { appendEvent, type Ctx } from "./ctx.js";
import type { Derived, Request } from "./derive.js";
import { type About, aboutKey, type By, type LoggedEvent, STALE_OPTIONS } from "./events.js";

/**
 * Telling a holder that is gone from one that is only quiet (docs/model.md, "Waiting and
 * exclusive use"). A waiter that finds its holder provably dead frees it, with the reason
 * recorded; one that finds it only stale asks a person, and a person's choice of `release` is
 * the release. Neither is the AI's judgment: proof is a fact the CLI checks, and the rest is a
 * person's to decide.
 */

/** No event from a holder for this long makes it stale: a question to a person, never a release. */
export const STALE_AFTER_MS = 4 * 60 * 60 * 1000;

/** The machine and its processes, behind one small interface so that tests can fake them. */
export interface Processes {
  host(): string;
  /** The process of the CLI itself. */
  pid(): number;
  /** The parent of a process; undefined when it cannot be told. */
  parentOf(pid: number): number | undefined;
  /** Whether a process exists; undefined when it cannot be told. A process we may not signal exists. */
  alive(pid: number): boolean | undefined;
}

export const realProcesses: Processes = {
  host: () => hostname(),
  pid: () => process.pid,
  parentOf(pid) {
    try {
      const out = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
      }).trim();
      const n = Number(out);
      return Number.isInteger(n) && n >= 0 ? n : undefined;
    } catch {
      return undefined;
    }
  },
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      return code === "EPERM" ? true : undefined;
    }
  },
};

let realSession: { pid: number | undefined } | undefined;
const processesOf = (ctx: Ctx): Processes => ctx.io.processes ?? realProcesses;

/**
 * The long-lived process that owns this session: the topmost ancestor of the CLI that is not
 * pid 1. If it is dead, everything under it is. Undefined when the chain cannot be followed to
 * its top, or when the CLI has no owner above it (a lower process would die early and prove
 * nothing).
 */
export function sessionProcess(p: Processes): number | undefined {
  let current = p.pid();
  let climbed = false;
  for (let i = 0; i < 64; i++) {
    const parent = p.parentOf(current);
    if (parent === undefined) return undefined;
    if (parent <= 1) return climbed ? current : undefined;
    current = parent;
    climbed = true;
  }
  return undefined;
}

/** What a `lock.requested` records of where it was made: nothing when that cannot be told. */
export function whereIAm(ctx: Ctx): { host?: string; process?: { pid: number } } {
  const p = processesOf(ctx);
  try {
    // The real chain does not change within a CLI process: ask `ps` once.
    if (p === realProcesses && realSession === undefined) realSession = { pid: sessionProcess(p) };
    const pid = p === realProcesses ? realSession?.pid : sessionProcess(p);
    return pid === undefined ? {} : { host: p.host(), process: { pid } };
  } catch {
    return {};
  }
}

/** True only when it is proven: the same machine, and the recorded process is gone. */
export function provablyGone(holder: Request, p: Processes): boolean {
  if (holder.host === undefined || holder.process === undefined) return false;
  try {
    return holder.host === p.host() && p.alive(holder.process.pid) === false;
  } catch {
    return false;
  }
}

const sameAuthor = (a: By, b: By) =>
  a.kind === "person"
    ? b.kind === "person" && a.id === b.id
    : b.kind === "ai" && a.session === b.session;

/** When the holder's author last wrote anything to the log. */
export function lastEventOf(holder: Request, events: LoggedEvent[]): string {
  let last = holder.at;
  for (const e of events)
    if (sameAuthor(e.event.by, holder.by) && e.event.at > last) last = e.event.at;
  return last;
}

const holderName = (r: Request) => (r.by.kind === "person" ? r.by.id : r.by.session);

/** The resources a holder can be judged gone for: held within a phase, not across a gate. */
export const judgeable = (resource: string) =>
  resource.startsWith("run:") || resource.startsWith("e2e:");

export interface Waiting {
  /** The request that waits. */
  request: string;
  about: About;
  resource: string;
}

/**
 * One look at the holder a waiter waits behind. Returns true when it wrote something (a release
 * or a question), so that the waiter reads the log again at once.
 */
export async function reconcileHolder(
  ctx: Ctx,
  waiting: Waiting,
  derived: Derived,
  events: LoggedEvent[],
): Promise<boolean> {
  if (!judgeable(waiting.resource)) return false;
  const own = derived.requests[waiting.request];
  const holder = derived.locks[waiting.resource]?.holder;
  if (!own || own.released || !holder || holder.id === own.id) return false;

  if (provablyGone(holder, processesOf(ctx))) {
    await appendEvent(ctx, "lock.released", holder.about, {
      request: holder.id,
      reason: `its process ${holder.process?.pid} on ${holder.host} is gone (found by ${ctx.session})`,
    });
    return true;
  }

  const now = (ctx.io.now?.() ?? new Date()).getTime();
  const last = lastEventOf(holder, events);
  if (now - new Date(last).getTime() < STALE_AFTER_MS) return false;
  // Asked once, and again only after another long interval: not on every poll.
  if (derived.open.some((m) => m.releases === holder.id)) return false;
  const asked = derived.staleAsks[holder.id];
  if (asked && now - new Date(asked.at).getTime() < STALE_AFTER_MS) return false;

  const id = `stale-${holder.id}-${(asked?.count ?? 0) + 1}`;
  await appendEvent(ctx, "message.opened", waiting.about, {
    id,
    messageKind: "question",
    text:
      `${waiting.resource} is held by ${holderName(holder)} (${aboutKey(holder.about)}) since ${holder.at}, ` +
      `and nothing from it has been logged since ${last}` +
      `${holder.host === undefined ? "" : `; it ran on ${holder.host}`}. ` +
      `Its session may be gone, but that is not proven, so ${ctx.session} waits behind it. Release it?`,
    blocking: true,
    options: [
      { key: STALE_OPTIONS.release, label: "Release it: its session is gone" },
      { key: STALE_OPTIONS.wait, label: "Keep waiting" },
    ],
    recommendation: STALE_OPTIONS.release,
    releases: holder.id,
  });
  return true;
}
