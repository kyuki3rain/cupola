import type { LoggedEvent } from "./events.js";
import type { Log } from "./log.js";

/**
 * The sync point: what runs before a status, a wait, and each phase (docs/
 * model.md, "Adapters"). Today it only reads what is newer than the last
 * event seen. The seams for what comes later are here, in this order:
 *
 *   1. ingest   adapters append the host's words, choices and closed changes
 *               (deduplicated by host ID)
 *   2. read     what is newer than `since` (this stage)
 *   3. derive   the caller derives from the events
 *   4. reconcile adapters make the host match the derived state
 *
 * Steps 1 and 4 belong to adapters and are not written yet.
 */
export interface Synced {
  /** Events newer than `since`, in commit order. */
  events: LoggedEvent[];
  /** Pass as `since` to the next sync. */
  cursor: string | undefined;
}

export async function sync(log: Log, since?: string): Promise<Synced> {
  // 1. ingest: no adapters yet.
  const { events, tip } = await log.read(since);
  // 4. reconcile: no adapters yet.
  return { events, cursor: tip ?? since };
}
