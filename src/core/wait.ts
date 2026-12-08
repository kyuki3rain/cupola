import { forgetRemotes } from "../git.js";
import { type Condition, holds } from "./conditions.js";
import { type Derived, type DeriveInput, derive } from "./derive.js";
import type { LoggedEvent } from "./events.js";
import type { Log } from "./log.js";
import { type AdapterRun, sync } from "./sync.js";

export interface WaitOptions extends DeriveInput {
  /** Milliseconds before giving up; none waits for ever. */
  timeoutMs?: number;
  /** Milliseconds between two readings. */
  intervalMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Adapters to ingest from and reconcile at each reading, so that a wait sees the host too. */
  adapters?: AdapterRun;
  /** What an adapter reported that did not go well; the wait goes on without it. */
  onWarning?: (warning: string) => void;
  /**
   * Looked at each reading in which the condition does not hold. It returns true when it wrote
   * to the log (a holder released, a question asked), and the wait then reads again at once.
   */
  whileWaiting?: (derived: Derived, events: LoggedEvent[]) => Promise<boolean>;
}

/** Readings that fail in a row before the wait gives up: the origin is gone, not slow. */
const FAILURES = 10;

/**
 * Waits, with no model running, until the condition holds of what the log
 * derives to. Each reading asks origin again and takes only what is new.
 */
export async function waitUntil(
  log: Log,
  condition: Condition,
  opts: WaitOptions,
): Promise<{ held: boolean; derived: Derived; events: LoggedEvent[] }> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = opts.timeoutMs === undefined ? Number.POSITIVE_INFINITY : now() + opts.timeoutMs;
  const events: LoggedEvent[] = [];
  let cursor: string | undefined;
  let failures = 0;
  for (;;) {
    try {
      forgetRemotes();
      const synced = await sync(log, cursor, opts.adapters);
      for (const w of synced.warnings) opts.onWarning?.(w);
      events.push(...synced.events);
      cursor = synced.cursor;
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures >= FAILURES) throw error;
    }
    const derived = derive(
      events.map((e) => e.event),
      opts,
    );
    if (holds(condition, derived)) return { held: true, derived, events };
    if (now() >= deadline) return { held: false, derived, events };
    if (opts.whileWaiting && (await opts.whileWaiting(derived, events))) continue;
    await sleep(Math.min(opts.intervalMs, Math.max(0, deadline - now())));
  }
}
