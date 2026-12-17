import { pathsAt } from "../config.js";
import { fetchBranches, git, originDefaultBranch } from "../git.js";
import { appendEvent, type Ctx } from "./ctx.js";
import { type Derived, derive } from "./derive.js";
import { type EpicDoc, parseEpicDoc, releaseOperations } from "./epic-doc.js";
import type { Event, LoggedEvent } from "./events.js";
import { fetchDefaultBranch, findMerged } from "./merges.js";
import { epicDocPath } from "./names.js";
import { placeOfRepo } from "./places.js";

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
  fetch = true,
): Promise<EpicDoc | undefined> {
  const branch = `refs/remotes/origin/epic/${id}`;
  if (fetch) await fetchBranches(ctx.root, [`epic/${id}`]).catch(() => undefined);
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

/**
 * The specs of each epic in `events`, read from its document as `loadState` reads it: what an adapter
 * run needs to tell an epic's last spec from its first. Each epic's branch is fetched once per process.
 */
export function specsReader(
  root: string,
): (events: Event[]) => Promise<(work: string) => string[] | undefined> {
  const fetched = new Set<string>();
  let defaultRef: string | undefined;
  return async (events) => {
    const epics = new Map<string, boolean>();
    for (const e of events) {
      if (e.kind === "work.created" && e.workKind === "epic") epics.set(e.work, true);
      if (e.kind === "change.merged" && e.about.kind === "work") epics.set(e.about.id, false);
    }
    const ctx = { root } as Ctx;
    const fresh = [...epics.keys()].filter((id) => !fetched.has(id));
    if (fresh.length > 0) {
      await fetchBranches(
        root,
        fresh.map((id) => `epic/${id}`),
      ).catch(() => undefined);
      defaultRef = (await fetchDefaultBranch(root).catch(() => undefined))?.ref;
      for (const id of fresh) fetched.add(id);
    }
    const paths = await pathsAt(root);
    const docs = new Map<string, string[]>();
    for (const [id, draft] of epics) {
      const doc = await readEpicDoc(ctx, defaultRef, id, epicDocPath(paths, id), draft, false);
      if (doc)
        docs.set(
          id,
          doc.specs.map((s) => s.id),
        );
    }
    return (work) => docs.get(work);
  };
}

export async function loadState(ctx: Ctx, opts: { ingest?: boolean } = {}): Promise<State> {
  const trusted = ctx.trusted;
  // The branches origin has are asked for while the log is fetched: both are one round trip each,
  // and the second would otherwise wait for the first. The answer is kept for the later questions.
  git(ctx.root, ["ls-remote", "--heads", "origin", "refs/heads/cupola/log"]).catch(() => undefined);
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
  // The default branch and every epic's branch come in one fetch, not one each.
  const epics = Object.values(first.works).filter((w) => w.kind === "epic");
  const mainName = await originDefaultBranch(ctx.root);
  await fetchBranches(ctx.root, [
    ...(mainName ? [mainName] : []),
    ...epics.map((w) => `epic/${w.id}`),
  ]).catch(() => undefined);
  const defaultRef = (await fetchDefaultBranch(ctx.root).catch(() => undefined))?.ref;
  for (const w of epics) {
    const doc = await readEpicDoc(
      ctx,
      defaultRef,
      w.id,
      epicDocPath(paths, w.id),
      w.state === "before-g1",
    );
    if (doc) docs.set(w.id, doc);
  }
  const specs = (work: string) => docs.get(work)?.specs.map((s) => s.id);
  let derived = derive(plain, { trusted, specs });
  if (opts.ingest !== false) {
    // The release creates the operations its epic declares, once: they wait for a person to start them.
    const created = await createOperations(ctx, derived, docs);
    if (created.length > 0) {
      events = (await ctx.log.read()).events;
      const again = events.map((e) => e.event);
      derived = derive(again, { trusted, specs });
      return { events, plain: again, derived, docs, ingested: [...ingested, ...created] };
    }
  }
  return { events, plain, derived, docs, ingested };
}

/**
 * `work.created` for the operations a released epic declares: kind operation, ready for a person
 * to start (docs/model.md, "operation"). In the order the runbooks depend on, once per epic: what
 * exists is not created again, so a second session reading the same release adds nothing.
 */
async function createOperations(
  ctx: Ctx,
  derived: Derived,
  docs: Map<string, EpicDoc>,
): Promise<Event[]> {
  const out: Event[] = [];
  for (const w of Object.values(derived.works)) {
    const doc = docs.get(w.id);
    if (w.kind !== "epic" || w.state !== "done" || !doc) continue;
    for (const { work, spec, operation } of releaseOperations(doc)) {
      if (derived.works[work]) continue;
      out.push(
        await appendEvent(
          ctx,
          "work.created",
          { kind: "work", id: work },
          {
            work,
            workKind: "operation",
            component: spec.component,
            from: `the release of epic ${w.id} (spec ${spec.id})`,
            cases: [...w.cases],
            runbook: operation.runbook,
            params: operation.params,
          },
        ),
      );
    }
  }
  return out;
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
  // Each change is asked about in the repository it is in.
  const byRepo = new Map<string, typeof open>();
  for (const c of open) byRepo.set(c.repo, [...(byRepo.get(c.repo) ?? []), c]);
  const out: Event[] = [];
  for (const [repo, changes] of byRepo) {
    let root: string;
    try {
      const place = repo === "origin" ? undefined : await placeOfRepo(ctx, repo);
      // The hub is asked from the checkout the command runs in (possibly a worktree of it).
      root = !place || place.main === ctx.main ? ctx.root : place.main;
    } catch {
      // A repository that is not cloned here cannot be asked: its changes read as not merged.
      continue;
    }
    const merged = await findMerged(
      root,
      changes.map((c) => ({ change: c.change, ref: c.ref, head: c.head, base: c.base })),
    );
    for (const m of merged) {
      const change = changes.find((c) => c.change === m.change);
      if (change)
        out.push(await appendEvent(ctx, "change.merged", change.about, { change: m.change }));
    }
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

/**
 * The state after events this process has just appended, derived without reading anything again
 * (no fetch, no log read): what a command that goes on to act on its own appends needs, and what
 * a second `loadState` would only repeat over the network. `docs` are epic documents this
 * process has just written, which replace what was read.
 */
export function deriveAfter(
  ctx: Ctx,
  st: State,
  appended: Event[],
  docs: [string, EpicDoc][] = [],
): Derived {
  const all = new Map(st.docs);
  for (const [id, doc] of docs) all.set(id, doc);
  return derive([...st.plain, ...appended], {
    trusted: ctx.trusted,
    specs: (work) => all.get(work)?.specs.map((s) => s.id),
  });
}
