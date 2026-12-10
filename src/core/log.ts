import { randomBytes } from "node:crypto";
import { type BranchStore, branchStore, type RetryPolicy } from "../branch-store.js";
import { git } from "../git.js";
import { type Event, EventSchema, type LoggedEvent, parseEvent } from "./events.js";

/** The hub branch that holds the event log, and the local ref its tip is fetched to. */
export const LOG_BRANCH = "cupola/log";
const TIP = "refs/cupola/log-tip";
const EVENTS_DIR = "events";

/**
 * Losing a race to another writer is normal here (many sessions append at
 * once), so an append is retried until it is pushed: with a growing, jittered
 * wait that is capped, and a generous number of tries after which it reports.
 */
export const APPEND_RETRY: RetryPolicy = {
  attempts: 200,
  delayMs: (attempt) => Math.min(20 * 2 ** Math.min(attempt, 6), 1000) * (0.5 + Math.random()),
};

/** A file that no other writer can have chosen, with no coordination: the time, then random bytes. */
export function eventPath(at: Date = new Date()): string {
  const stamp = at.toISOString().replace(/[-:.]/g, "");
  // One directory per day keeps each commit's tree small as the log grows.
  return `${EVENTS_DIR}/${stamp.slice(0, 8)}/${stamp}-${randomBytes(6).toString("hex")}.json`;
}

/**
 * What a file held at a commit never changes (commits are content-addressed,
 * whichever repository they are read in), so each event file is read from git
 * once per process, not once per read of the log.
 */
const fileCache = new Map<string, string>();

async function readFile(
  store: BranchStore,
  commit: string,
  path: string,
): Promise<string | undefined> {
  const key = `${commit}\0${path}`;
  const cached = fileCache.get(key);
  if (cached !== undefined) return cached;
  const text = await store.read(commit, path);
  if (text !== undefined) fileCache.set(key, text);
  return text;
}

export interface Log {
  /**
   * Commits the event as a new file and pushes it, retried on top of whatever
   * was pushed first until it is. Returns the commit that carries it.
   */
  append(event: Event, retry?: RetryPolicy): Promise<{ commit: string }>;
  /**
   * The events in commit order (the log's one total order, not file names and
   * not `at`), each with its commit; with `since`, only those after that
   * commit. `tip` is the commit to pass as `since` next time. Files that are
   * not valid events are reported in `skipped` and otherwise ignored, so one
   * bad file does not stop everyone.
   */
  read(since?: string): Promise<{
    events: LoggedEvent[];
    tip: string | undefined;
    skipped: { commit: string; path: string; reason: string }[];
  }>;
}

/** The log kept on `LOG_BRANCH` of the origin of the repository at `root`. */
export function openLog(
  root: string,
  store: BranchStore = branchStore(root, LOG_BRANCH, TIP),
): Log {
  return {
    async append(event, retry = APPEND_RETRY) {
      // Validated here as well as by callers: nothing unparseable is ever pushed.
      const valid = parseEvent(event);
      const path = eventPath(new Date(valid.at));
      const text = `${JSON.stringify(valid)}\n`;
      const commit = await store.write(
        async (parent, retried) => {
          // A push that failed to report may have landed: then there is nothing to write.
          if (retried && parent && (await store.read(parent, path)) !== undefined) return undefined;
          return { path, text };
        },
        `${valid.kind}: ${valid.about.kind}`,
        retry,
      );
      if (commit !== undefined) return { commit };
      // Landed by an earlier try of ours, whose report was lost.
      return {
        commit: await git(root, ["log", "--first-parent", "-1", "--format=%H", TIP, "--", path]),
      };
    },

    async read(since) {
      const tip = await store.tip();
      const skipped: { commit: string; path: string; reason: string }[] = [];
      if (tip === undefined) return { events: [], tip, skipped };
      if (since === tip) return { events: [], tip, skipped };
      const commits = await store.history(since);
      const events: LoggedEvent[] = [];
      // The files not yet read in this process come in one call, when the store can.
      if (store.readMany) {
        const missing = commits.flatMap(({ commit, files }) =>
          files
            .filter((f) => f.startsWith(`${EVENTS_DIR}/`) && !fileCache.has(`${commit}\0${f}`))
            .map((path) => ({ commit, path })),
        );
        const texts = await store.readMany(missing).catch(() => undefined);
        missing.forEach((m, i) => {
          const text = texts?.[i];
          if (text !== undefined) fileCache.set(`${m.commit}\0${m.path}`, text);
        });
      }
      // Files are read a few at a time; the order is the commits', whatever finishes first.
      const BATCH = 16;
      for (let i = 0; i < commits.length; i += BATCH) {
        const chunk = commits.slice(i, i + BATCH);
        const read = await Promise.all(
          chunk.map(async ({ commit, files }) =>
            Promise.all(
              files
                .filter((f) => f.startsWith(`${EVENTS_DIR}/`))
                .map(async (path) => ({ commit, path, text: await readFile(store, commit, path) })),
            ),
          ),
        );
        for (const file of read.flat()) {
          if (file.text === undefined) {
            skipped.push({ commit: file.commit, path: file.path, reason: "file is missing" });
            continue;
          }
          try {
            events.push({ commit: file.commit, event: EventSchema.parse(JSON.parse(file.text)) });
          } catch (error) {
            skipped.push({
              commit: file.commit,
              path: file.path,
              reason: (error as Error).message,
            });
          }
        }
      }
      return { events, tip, skipped };
    },
  };
}
