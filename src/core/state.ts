import { pathsAt } from "../config.js";
import { git } from "../git.js";
import { appendEvent, type Ctx } from "./ctx.js";
import { type Derived, derive } from "./derive.js";
import { type EpicDoc, parseEpicDoc } from "./epic-doc.js";
import type { Event, LoggedEvent } from "./events.js";
import { fetchDefaultBranch, findMerged } from "./merges.js";
import { epicDocPath } from "./names.js";

/**
 * The sync point of this stage (docs/model.md, "Adapters"), and the one way
 * every command reads the state: read the log, ingest the merges git shows,
 * read the epics' documents, derive. No adapter exists, so nothing is
 * reconciled to a host.
 */
export interface State {
  events: LoggedEvent[];
  /** The same events without their commits, as `derive` takes them. */
  plain: Event[];
  derived: Derived;
  /** Each epic's document: as merged at G1, or before that as it is on its branch. */
  docs: Map<string, EpicDoc>;
  /** The merges this read appended to the log. */
  ingested: Event[];
}

/**
 * An epic's document as origin has it: the default branch's (G1 merged), else the epic's
 * branch. While the epic is before G1 the branch comes first: that is the draft, and after a
 * rethink it is the revision, which the default branch (with the document G1 accepted before)
 * does not have yet.
 */
async function readEpicDoc(
  ctx: Ctx,
  defaultRef: string | undefined,
  id: string,
  path: string,
  draft: boolean,
): Promise<EpicDoc | undefined> {
  const branch = `refs/remotes/origin/epic/${id}`;
  await git(ctx.root, ["fetch", "--quiet", "origin", `+refs/heads/epic/${id}:${branch}`]).catch(
    () => undefined,
  );
  for (const ref of draft ? [branch, defaultRef] : [defaultRef, branch]) {
    if (!ref) continue;
    try {
      return parseEpicDoc(await git(ctx.root, ["show", `${ref}:${path}`]), path);
    } catch {
      // Not there (yet), or not a valid document: the next place, then nothing.
    }
  }
  return undefined;
}

export async function loadState(ctx: Ctx, opts: { ingest?: boolean } = {}): Promise<State> {
  const trusted = ctx.trusted;
  let { events } = await ctx.log.read();
  let ingested: Event[] = [];
  if (opts.ingest !== false) {
    ingested = await ingestMerges(
      ctx,
      events.map((e) => e.event),
    );
    if (ingested.length > 0) events = (await ctx.log.read()).events;
  }
  const plain = events.map((e) => e.event);
  const first = derive(plain, { trusted });
  const paths = await pathsAt(ctx.root);
  const docs = new Map<string, EpicDoc>();
  const defaultRef = (await fetchDefaultBranch(ctx.root).catch(() => undefined))?.ref;
  for (const w of Object.values(first.works).filter((w) => w.kind === "epic")) {
    const doc = await readEpicDoc(
      ctx,
      defaultRef,
      w.id,
      epicDocPath(paths, w.id),
      w.state === "before-g1",
    );
    if (doc) docs.set(w.id, doc);
  }
  const derived = derive(plain, {
    trusted,
    specs: (work) => docs.get(work)?.specs.map((s) => s.id),
  });
  return { events, plain, derived, docs, ingested };
}

/**
 * Appends `change.merged` for every open change git shows merged. Two
 * sessions may both do it: a second `change.merged` for a merged change
 * changes nothing in what is derived.
 */
export async function ingestMerges(ctx: Ctx, events: Event[]): Promise<Event[]> {
  const open = Object.values(derive(events, { trusted: () => true }).changes).filter(
    (c) => c.status === "open",
  );
  const merged = await findMerged(
    ctx.root,
    open.map((c) => ({ change: c.change, ref: c.ref, head: c.head })),
  );
  const out: Event[] = [];
  for (const m of merged) {
    const change = open.find((c) => c.change === m.change);
    if (change)
      out.push(await appendEvent(ctx, "change.merged", change.about, { change: m.change }));
  }
  return out;
}

/**
 * Why `event` would not count if it were appended now, or undefined when it would. The log keeps
 * what does not count, but nobody should write it by mistake: commands ask before they append,
 * and get the answer from the same derivation that will judge it.
 */
export function refusal(st: State, ctx: Ctx, event: Event): string | undefined {
  const d = derive([...st.plain, event], {
    trusted: ctx.trusted,
    specs: (work) => st.docs.get(work)?.specs.map((s) => s.id),
  });
  return d.rejected.find((r) => r.seq === st.plain.length)?.reason;
}
