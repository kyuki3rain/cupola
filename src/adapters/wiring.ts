import { openLog } from "../core/log.js";
import { type AdapterRun, ingestAdapters, reconcileAdapters } from "../core/sync.js";
import { trustAt } from "../core/trust.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { adaptersFor } from "./index.js";

/**
 * The adapters to run at a sync point, or none: no configuration, a `git` host, or an adapter
 * that cannot even be made is plain git, which always works. What goes wrong is a warning.
 */
export async function adapterRun(io: Io): Promise<AdapterRun | undefined> {
  try {
    const root = await repoRoot(io.cwd);
    const adapters = await (io.adapters ?? adaptersFor)(root);
    if (adapters.length === 0) return undefined;
    return {
      adapters,
      trusted: await trustAt(root, io.env),
      ...(io.now ? { now: io.now } : {}),
    };
  } catch (error) {
    warn(io, (error as Error).message);
    return undefined;
  }
}

/** Warnings go to the error stream, so that machine output stays what it was. */
export const warn = (io: Io, warning: string): void => io.err(`warning: ${warning}`);

/**
 * Runs a command that reads the state between the two ends of the sync point: what the adapters
 * ingest is in the log before the command reads it, and the host is made to match what the
 * command leaves derived. (`wait` runs both at every reading instead.)
 */
export async function withAdapters<T>(io: Io, command: () => Promise<T>): Promise<T> {
  const run = await adapterRun(io);
  if (!run) return command();
  const log = openLog(await repoRoot(io.cwd));
  const report = (warnings: string[]) => {
    for (const w of warnings) warn(io, w);
  };
  report(await ingestAdapters(log, run).catch((e: Error) => [e.message]));
  const result = await command();
  report(await reconcileAdapters(log, run).catch((e: Error) => [e.message]));
  return result;
}
