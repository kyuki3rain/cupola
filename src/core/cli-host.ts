import { adapterRun, warn } from "../adapters/wiring.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import type { Derived } from "./derive.js";
import { type About, aboutKey, type Gate } from "./events.js";
import { openLog } from "./log.js";
import { ingestAdaptersReport, reconcileAdaptersReport } from "./sync.js";

/**
 * What the host showed at the sync point, as a command prints it: a line for each thing the
 * adapters did (`did`, said by `sync`), and where each change is presented (`urls`, by change id;
 * only what the adapter could say).
 */
export interface HostReport {
  did: string[];
  urls: Record<string, string>;
}

/** The host as a command sees it: `reconcile` makes the host match the log now, once, and says what it showed. */
export interface Host {
  reconcile(): Promise<HostReport>;
}

/**
 * Like `withAdapters`, but a command can ask for the host's report before it prints (a gate it has
 * just opened has its pull request only after the reconcile). The adapters ingest first; the host
 * is made to match once, when the command asks or, if it never does, after it.
 */
export async function withHost<T>(
  io: Io,
  command: (host: Host) => Promise<T>,
  opts: {
    /**
     * The command only adds to the log and reads nothing the host says (`epic new`): the host is
     * read while the command works, and is waited for before the host is made to match.
     */
    ingestAlongside?: boolean;
  } = {},
): Promise<T> {
  const run = await adapterRun(io);
  if (!run) return command({ reconcile: async () => ({ did: [], urls: {} }) });
  const log = openLog(await repoRoot(io.cwd));
  const read: string[] = [];
  const ingest = (async () => {
    try {
      const got = await ingestAdaptersReport(log, run);
      for (const w of got.warnings) warn(io, w);
      read.push(...got.did);
    } catch (error) {
      warn(io, (error as Error).message);
    }
  })();
  if (!opts.ingestAlongside) await ingest;
  let reported: Promise<HostReport> | undefined;
  const reconcile = (): Promise<HostReport> => {
    reported ??= (async () => {
      await ingest;
      try {
        const got = await reconcileAdaptersReport(log, run);
        for (const w of got.warnings) warn(io, w);
        const urls: Record<string, string> = {};
        for (const c of got.changes) if (c.url) urls[c.change] = c.url;
        return { did: [...read, ...got.did], urls };
      } catch (error) {
        warn(io, (error as Error).message);
        return { did: read, urls: {} };
      }
    })();
    return reported;
  };
  const result = await command({ reconcile }).finally(() => ingest);
  await reconcile();
  return result;
}

/** The addresses of the open changes that present a gate, where the host gave them. */
export function gateUrls(
  derived: Derived,
  about: About,
  gate: Gate,
  urls: Record<string, string>,
): string[] {
  return Object.values(derived.changes)
    .filter((c) => c.status === "open" && c.gate === gate && aboutKey(c.about) === aboutKey(about))
    .flatMap((c) => (urls[c.change] ? [urls[c.change] as string] : []));
}

/**
 * A result that opened a gate (`change`, or `changes`), with where the host presents each change
 * (`url`) when the adapter said. A result that opened nothing, or a host that said nothing, is
 * returned as it is.
 */
export function withUrls<T extends object>(r: T, urls: Record<string, string>): T {
  const out = { ...r } as Record<string, unknown>;
  const one = (r as { change?: unknown }).change;
  if (typeof one === "string" && urls[one]) out.url = urls[one];
  const many = (r as { changes?: unknown }).changes;
  if (Array.isArray(many))
    out.changes = many.map((c: { change?: string }) =>
      c.change && urls[c.change] ? { ...c, url: urls[c.change] } : c,
    );
  return out as T;
}

/** The addresses a result carries (`withUrls`), for printing. */
export function urlsOf(r: object): string[] {
  const one = (r as { url?: unknown }).url;
  const many = (r as { changes?: { url?: string }[] }).changes;
  return [
    ...(typeof one === "string" ? [one] : []),
    ...(Array.isArray(many) ? many.flatMap((c) => (c.url ? [c.url] : [])) : []),
  ];
}

/** `  (<url>, <url>)` for the changes of a gate, or nothing when the host gave none. */
export function urlSuffix(urls: string[]): string {
  return urls.length === 0 ? "" : ` (${urls.join(", ")})`;
}
