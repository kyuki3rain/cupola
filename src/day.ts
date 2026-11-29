import { ConfigError, loadConfig } from "./config.js";
import type { Io } from "./io.js";
import { repoRoot } from "./repo.js";

/** The day of `date` as `YYYY-MM-DD` in `timeZone`, or in this machine's zone without one. */
export function dayIn(date: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/**
 * Today, in the configured `timezone` so that every machine dates a record the
 * same; in this machine's zone when none is configured or no configuration is found.
 */
export async function today(io: Io): Promise<string> {
  let zone: string | undefined;
  const root = await repoRoot(io.cwd).catch(() => undefined);
  try {
    if (root) zone = (await loadConfig(root)).timezone;
  } catch (error) {
    // Only a missing configuration falls back; an invalid one is not read past.
    if (!(error instanceof ConfigError && /not found/.test(error.message))) throw error;
  }
  return dayIn(io.now?.() ?? new Date(), zone);
}
