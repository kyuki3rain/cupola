import {
  type Derived,
  type DeriveInput,
  derive,
  type OpenMessage,
  type State,
  whoseTurn,
} from "./derive.js";
import { type About, type Event, type LoggedEvent, METHOD, parseEvent } from "./events.js";
import type { Log } from "./log.js";

/**
 * The sync point: what runs before a status, a wait, and each phase (docs/
 * model.md, "Adapters"), in this order:
 *
 *   1. ingest     adapters append the host's words, choices and closed changes
 *                 (deduplicated by host ID, and checked like any other input)
 *   2. read       what is newer than `since`
 *   3. derive     the caller derives from the events
 *   4. reconcile  adapters make the host match the derived state
 *
 * This file is the seam: the abstract language Cupola speaks to an adapter, and the
 * two steps that call it. Nothing here knows any host; adapters live in
 * src/adapters and are given from outside (the wiring in cli.ts). A failing
 * adapter costs a warning, never the sync: git alone still works (merges are
 * read from git by the CLI, not by adapters).
 */

// --- what Cupola gives an adapter (out) ---------------------------------------------

/** A work as an adapter sees it: its derived state and everything open about it. */
export interface WorkView {
  work: string;
  state: State;
  /** Whether a blocking message is open about the work (or one of its specs). */
  blocking: boolean;
  /** Whose turn it is, from what is derived: a person's, the AI's, or nobody's. */
  turn: "person" | "ai" | "none";
  /** The open messages about the work or its specs, oldest first. */
  open: OpenMessage[];
  /** The changes of the work (any status), in the order they were opened. */
  changes: Derived["changes"][string][];
}

/** The derived state as an adapter reads it. A presentation is an `OpenMessage`: text, options as abstract keys. */
export interface View {
  works: WorkView[];
  /** Open messages that belong to no work (the project, a case): they have no change to show on. */
  elsewhere: OpenMessage[];
  derived: Derived;
}

/** What an adapter can do, so that Cupola knows where else to ask. */
export interface Declares {
  /** It can capture a person's choice on a message (else the skills ask in the session). */
  choices: boolean;
  /** It can tell that a person closed a change. */
  closes: boolean;
}

// --- what an adapter gives Cupola (in) ------------------------------------------------

/**
 * A host's input in the abstract: only fixed acts, never words (docs/model.md, "How people talk").
 * `association` is what the host says the person is to the repository (see `trust.associations`).
 */
export type Inbound =
  | {
      kind: "choice";
      message: string;
      option: string;
      author: string;
      association?: string;
      hostId: string;
      why?: string;
    }
  /** A person held a work (on GitHub, the `hold` label on one of its pull requests). */
  | { kind: "held"; work: string; by: string; association?: string; hostId: string }
  | { kind: "closed"; change: string; by: string; association?: string; hostId: string }
  /** A person marked a case ready (on GitHub, the `ready` label), or took that back. */
  | {
      kind: "ready";
      case: string;
      ready: boolean;
      by: string;
      association?: string;
      hostId: string;
    };

/** A change as the host presents it: Cupola's id for it, and where a person finds it. */
export interface HostChange {
  /** The change's id in the log (`change-...`). */
  change: string;
  /** Where a person opens it on the host (a pull request's address). Printed only when present. */
  url?: string;
}

export interface Report {
  /** What did not go as it should, for people: the host was unreachable, one change failed. */
  warnings: string[];
  /**
   * What the adapter did this time, one short line each ("posted gate message on <place>"): shown
   * by `sync` so that it does not say "nothing new" when the host was acted on. Nothing to say: absent.
   */
  did?: string[];
  /** The changes the adapter presents on the host now, with their addresses where it has them. */
  changes?: HostChange[];
}

/**
 * An adapter connects Cupola to a host. It has no state of its own: it reads the host and the
 * derived state each time, finds its objects on the host by looking, and makes the host match
 * (idempotently), never reacting to single events.
 */
export interface Adapter {
  /** Its name in a source (`<name>:<host id>`). */
  name: string;
  declares(): Declares;
  /** What is new on the host. Given again what it gave before, Cupola ignores it by host ID. */
  ingest(view: View): Promise<Report & { inbound: Inbound[] }>;
  /** Makes the host show the derived state. */
  reconcile(view: View): Promise<Report>;
}

/** What `sync` needs to run adapters. */
export interface AdapterRun {
  adapters: Adapter[];
  /** Whose choices count: the same judgment the derivation makes. */
  trusted: (person: string) => boolean;
  now?: () => Date;
  /**
   * The specs each epic's document lists, for these events: without them an epic whose other
   * specs have not run yet looks like it has one, and its first G2 would read as the release.
   */
  specs?: (events: Event[]) => Promise<(work: string) => string[] | undefined>;
}

export interface Synced {
  /** Events newer than `since`, in commit order. */
  events: LoggedEvent[];
  /** Pass as `since` to the next sync. */
  cursor: string | undefined;
  /** What adapters reported that did not go well; the sync went on without them. */
  warnings: string[];
}

// --- the view ---------------------------------------------------------------------------

const workOf = (about: About): string | undefined =>
  about.kind === "work" ? about.id : about.kind === "spec" ? about.work : undefined;

export function viewOf(derived: Derived): View {
  const works = Object.values(derived.works).map((w): WorkView => {
    const open = derived.open.filter((m) => workOf(m.about) === w.id);
    const turn = whoseTurn(derived, { kind: "work", id: w.id });
    return {
      work: w.id,
      state: w.state,
      blocking: open.some((m) => m.blocking),
      turn: turn.persons.length > 0 ? "person" : turn.ai ? "ai" : "none",
      open,
      changes: Object.values(derived.changes).filter((c) => workOf(c.about) === w.id),
    };
  });
  return {
    works,
    elsewhere: derived.open.filter((m) => workOf(m.about) === undefined),
    derived,
  };
}

// --- ingest -----------------------------------------------------------------------------

/** The host IDs already in the log, by `<adapter>:<host id>`. */
function seenOf(events: Event[]): Set<string> {
  const seen = new Set<string>();
  for (const e of events)
    if (e.via.kind === "adapter") seen.add(`${e.via.adapter}:${e.via.hostId}`);
  return seen;
}

/** Why `event` would not count if it were appended now, or undefined when it would. */
function refused(
  events: Event[],
  event: Event,
  trusted: (p: string) => boolean,
): string | undefined {
  const d = derive([...events, event], { trusted });
  return d.rejected.find((r) => r.seq === events.length)?.reason;
}

/**
 * Appends what the adapters saw, once each. A choice goes through the same check as
 * `cupola choose` (the message is open, the key is one of its options, its author may
 * answer) before it is written: what would not count is not written.
 */
async function inputOf(run: AdapterRun, events: Event[]): Promise<DeriveInput> {
  const specs = run.specs ? await run.specs(events).catch(() => undefined) : undefined;
  return { trusted: run.trusted, ...(specs ? { specs } : {}) };
}

export async function ingestAdapters(log: Log, run: AdapterRun): Promise<string[]> {
  return (await ingestAdaptersReport(log, run)).warnings;
}

/** `ingestAdapters`, and a line for each thing it read from a host and wrote to the log. */
export async function ingestAdaptersReport(
  log: Log,
  run: AdapterRun,
): Promise<{ warnings: string[]; did: string[] }> {
  const warnings: string[] = [];
  const did: string[] = [];
  const now = run.now ?? (() => new Date());
  for (const adapter of run.adapters) {
    let events: Event[];
    let report: Report & { inbound: Inbound[] };
    try {
      events = (await log.read()).events.map((e) => e.event);
      report = await adapter.ingest(viewOf(derive(events, await inputOf(run, events))));
    } catch (error) {
      warnings.push(`${adapter.name}: ${(error as Error).message}`);
      continue;
    }
    warnings.push(...report.warnings.map((w) => `${adapter.name}: ${w}`));
    const seen = seenOf(events);
    for (const item of report.inbound) {
      const key = `${adapter.name}:${item.hostId}`;
      if (seen.has(key)) continue;
      const envelope = (about: About, by: string, association?: string) => ({
        at: now().toISOString(),
        by: {
          kind: "person" as const,
          id: by,
          ...(association === undefined ? {} : { association }),
        },
        via: { kind: "adapter" as const, adapter: adapter.name, hostId: item.hostId },
        about,
        method: METHOD,
      });
      let event: Event | undefined;
      const current = derive(events, await inputOf(run, events));
      if (item.kind === "choice") {
        const open = current.open.find((m) => m.id === item.message);
        if (open) {
          const choice = parseEvent({
            ...envelope(open.about, item.author, item.association),
            kind: "choice.made",
            message: item.message,
            option: item.option,
            ...(item.why ? { why: item.why } : {}),
          });
          if (!refused(events, choice, run.trusted)) event = choice;
        }
      } else if (item.kind === "held") {
        const w = current.works[item.work];
        // Held already, it is recorded all the same: the act is read once, and never holds again.
        if (w && w.state !== "stopped" && w.state !== "done") {
          const held = parseEvent({
            ...envelope({ kind: "work", id: item.work }, item.by, item.association),
            kind: "work.held",
          });
          if (!refused(events, held, run.trusted)) event = held;
        }
      } else if (item.kind === "ready") {
        const c = current.cases[item.case];
        if (c && c.state === "open" && c.ready !== item.ready) {
          const marked = parseEvent({
            ...envelope({ kind: "case", id: item.case }, item.by, item.association),
            kind: item.ready ? "case.readied" : "case.unreadied",
          });
          if (!refused(events, marked, run.trusted)) event = marked;
        }
      } else {
        const change = current.changes[item.change];
        if (change?.status === "open") {
          const closed = parseEvent({
            ...envelope(change.about, item.by, item.association),
            kind: "change.closed",
            change: item.change,
          });
          if (!refused(events, closed, run.trusted)) event = closed;
        }
      }
      if (!event) continue;
      try {
        await log.append(event);
      } catch (error) {
        warnings.push(
          `${adapter.name}: could not record ${item.hostId}: ${(error as Error).message}`,
        );
        continue;
      }
      events.push(event);
      seen.add(key);
      did.push(
        event.kind === "choice.made"
          ? `read ${event.option} on ${event.message} (${adapter.name})`
          : event.kind === "change.closed"
            ? `read that ${event.change} was closed (${adapter.name})`
            : event.kind === "case.readied" || event.kind === "case.unreadied"
              ? `read that case ${event.about.kind === "case" ? event.about.id : ""} was ${event.kind === "case.readied" ? "made ready" : "put back in the backlog"} (${adapter.name})`
              : `read that ${item.kind === "held" ? item.work : "a work"} was held by ${item.kind === "held" ? item.by : "a person"} (${adapter.name})`,
      );
    }
  }
  return { warnings, did };
}

// --- reconcile --------------------------------------------------------------------------

/** Makes each host show what the log derives to. A failure of one adapter does not stop the others. */
export async function reconcileAdapters(log: Log, run: AdapterRun): Promise<string[]> {
  return (await reconcileAdaptersReport(log, run)).warnings;
}

/** `reconcileAdapters`, and what the adapters did and the changes they present. */
export async function reconcileAdaptersReport(
  log: Log,
  run: AdapterRun,
): Promise<{ warnings: string[]; did: string[]; changes: HostChange[] }> {
  const warnings: string[] = [];
  const did: string[] = [];
  const changes: HostChange[] = [];
  if (run.adapters.length === 0) return { warnings, did, changes };
  const events = (await log.read()).events.map((e) => e.event);
  const view = viewOf(derive(events, await inputOf(run, events)));
  for (const adapter of run.adapters) {
    try {
      const report = await adapter.reconcile(view);
      warnings.push(...report.warnings.map((w) => `${adapter.name}: ${w}`));
      did.push(...(report.did ?? []));
      changes.push(...(report.changes ?? []));
    } catch (error) {
      warnings.push(`${adapter.name}: ${(error as Error).message}`);
    }
  }
  return { warnings, did, changes };
}

export async function sync(log: Log, since?: string, run?: AdapterRun): Promise<Synced> {
  const warnings: string[] = [];
  const active = run !== undefined && run.adapters.length > 0;
  if (active) warnings.push(...(await ingestAdapters(log, run)));
  const { events, tip } = await log.read(since);
  if (active) warnings.push(...(await reconcileAdapters(log, run)));
  return { events, cursor: tip ?? since, warnings };
}
