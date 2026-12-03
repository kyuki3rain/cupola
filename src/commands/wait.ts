import { forgetRemotes } from "../git.js";
import type { Io } from "../io.js";
import type { StatusResult } from "../status.js";
import { MissingWorkError } from "../work.js";
import { workspace } from "../workspace.js";
import { caseStatus, describe, workStatus } from "./status.js";

export interface WaitOptions {
  json: boolean;
  /** Seconds before giving up; none waits until the status changes. */
  timeout?: string | undefined;
  /** Seconds between two readings of the status. */
  interval?: string | undefined;
}

/** The gates of an epic's lifecycle a session waits on: the human merges, then the work goes on. */
const WAITED: StatusResult["gate"][] = ["start", "acceptance", "release"];
const INTERVAL_S = 60;
/** Readings that fail in a row before the wait gives up: the code host is gone, not slow. */
const FAILURES = 10;

function seconds(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} takes seconds, not ${value}`);
  return n;
}

/** What a change of status is: where it stands and what comes next. */
function key(r: StatusResult): string {
  return JSON.stringify([r.status, r.gate, r.next.kind, r.next.command ?? null]);
}

/**
 * `cupola wait <work> [--timeout <s>] [--interval <s>]`: waits, without a
 * model running, until a work item at a gate of its epic's lifecycle (start,
 * acceptance, release) moves on — the human merged, reacted (a comment, a try, a No-Go: its
 * next is then `cupola-respond`, which the waiting session runs), or closed
 * it — and prints its new status. A work at a gate with reactions not
 * processed yet is not waited on: they are processed first. Nor is a work at
 * no such gate: running,
 * done, awaiting a decision (answered in the session), blocked (the human fixes it, then
 * resumes the run), or a case (resolution is the case's own, judged later).
 */
export async function wait(io: Io, id: string, opts: WaitOptions): Promise<number> {
  const timeout = seconds(opts.timeout, "--timeout");
  const interval = seconds(opts.interval, "--interval") ?? INTERVAL_S;
  const ws = await workspace(io);
  const root = ws.here.isHub ? ws.root : ws.hub.main;
  const read = () => {
    // Each reading asks origin again: what one command learned is not kept across readings.
    forgetRemotes();
    return workStatus(io, root, ws.config, id);
  };
  let first: StatusResult;
  try {
    first = await read();
  } catch (error) {
    if (!(error instanceof MissingWorkError)) throw error;
    // A case, not a work item: its resolution is the case's own gate, judged later.
    const found = await caseStatus(io, root, ws.config, id);
    if (!found) throw error;
    io.out(
      opts.json
        ? JSON.stringify({ waited: false, changed: false, next: found.next, status: found })
        : `nothing to wait for; a case's resolution is judged later. ${describe(found)}`,
    );
    return 0;
  }
  const out = (
    result: { waited: boolean; changed: boolean; timedOut?: boolean },
    s: StatusResult,
    next: StatusResult["next"] = s.next,
  ) =>
    io.out(
      opts.json
        ? JSON.stringify({ ...result, next, status: s })
        : `${result.changed ? "moved on" : result.timedOut ? "timed out; still" : "nothing to wait for;"} ${describe(s)}${next !== s.next ? `\nnext: ${next.command}` : ""}`,
    );
  if (first.turn !== "human" || !(first.gate && WAITED.includes(first.gate))) {
    out({ waited: false, changed: false }, first);
    return 0;
  }
  const now = () => (io.now?.() ?? new Date()).getTime();
  const sleep = io.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = timeout === undefined ? Number.POSITIVE_INFINITY : now() + timeout * 1000;
  let failures = 0;
  for (;;) {
    if (now() >= deadline) {
      out({ waited: true, changed: false, timedOut: true }, first);
      return 0;
    }
    await sleep(Math.min(interval * 1000, Math.max(0, deadline - now())));
    let current: StatusResult;
    try {
      current = await read();
      failures = 0;
    } catch (error) {
      // A work that is gone is not coming back: only a reading that could not be made is retried.
      if (error instanceof MissingWorkError) throw error;
      failures += 1;
      if (failures >= FAILURES) throw error;
      io.err(`warning: could not read the status (${(error as Error).message}); trying again`);
      continue;
    }
    if (key(current) !== key(first)) {
      // Merged at acceptance or release: what follows is the gate's own command (merge it, then run it),
      // though the status, derived from the merge alone, says there is nothing left.
      const merged =
        first.gate !== "start" && current.change?.state === "merged" && first.next.command
          ? {
              kind: "run" as const,
              text: `Merged: ${first.next.command}.`,
              command: first.next.command,
            }
          : current.next;
      out({ waited: true, changed: true }, current, merged);
      return 0;
    }
  }
}
