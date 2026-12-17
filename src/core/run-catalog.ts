import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArea } from "../catalog.js";
import { pathsAt } from "../config.js";
import { fetchBranches } from "../git.js";
import { takeIn } from "./branches.js";
import { candidatesOf, catalogSummary } from "./catalog.js";
import { candidateCaseId, fileCandidates } from "./cli-case.js";
import { appendEvent, type Ctx } from "./ctx.js";
import { type About, aboutKey } from "./events.js";
import { changedSince, openGate } from "./gates.js";
import { fetchDefaultBranch } from "./merges.js";
import { catalogBranch, catalogWorktreeName, epicRunResource } from "./names.js";
import { BASE_MOVED_RESTART, CATALOG_PHASES, REVIEW_ROUNDS } from "./phases.js";
import { placeOf, rootOfPlace } from "./places.js";
import { planCatalog } from "./plan.js";
import {
  acquire,
  conflictResult,
  describePlan,
  type LockOptions,
  openBlocked,
  outcomePath,
  overlapWith,
  parseOutcome,
  pastTests,
  type Right,
  release,
  sendBackBaseMoved,
  unanswered,
  who,
} from "./run.js";
import { loadState, type State } from "./state.js";
import { assertPushed, ensureWorktree } from "./trees.js";

/**
 * The run of a catalog (docs/model.md, "catalog"): one runner, no spec, one gate (G2). It takes the
 * right to run the work, then gives the next phase to a fresh agent, or opens G2. The catalog is not
 * locked: when the default branch moved and either side changed entries, it is taken in and the
 * entries are checked again before the merge. Like a spec's, it keeps no state: the log has it all.
 */

const right = (work: string): Right => ({
  about: { kind: "work", id: work },
  resource: epicRunResource(work),
});

function catalogOf(st: State, work: string) {
  const w = st.derived.works[work];
  if (w?.kind !== "catalog") throw new Error(`there is no catalog ${work}`);
  return w;
}

/** What the phase agent is given: the catalog, where it works, and what was decided beforehand. */
export interface CatalogGiven {
  catalog: { id: string; component: string; folder: string };
  /** The repository the catalog is recorded in, the branch it is made against, and its own. */
  repo: string;
  base: string;
  branch: string;
  worktree: string;
  /** Where a phase leaves notes for the next (relative to the worktree). */
  notes: string;
  /** What was decided beforehand: the decisions file as written, or none. The run never asks. */
  decisions?: string;
  outcome: string;
  redoReason?: string;
  /** Set when the default branch was taken in and the catalog sent back to verify again. */
  baseMoved?: string;
  review?: { round: number; maxRounds: number; of: number };
}

/** Whether a catalog waiting at G2 has a default branch to take in: one that touches the catalog. */
async function gateBaseMoved(ctx: Ctx, component: string, work: string): Promise<boolean> {
  const root = rootOfPlace(ctx, await placeOf(ctx, component));
  const base = await fetchDefaultBranch(root);
  const branch = catalogBranch(work);
  await fetchBranches(root, [branch]);
  return (await overlapWith(ctx, root, `refs/remotes/origin/${branch}`, base.ref)) !== undefined;
}

/** The decisions text the catalog was created with. */
function decisionsOf(st: State, work: string): string | undefined {
  for (const e of st.plain) if (e.kind === "work.created" && e.work === work) return e.decisions;
  return undefined;
}

export async function runNextCatalog(ctx: Ctx, work: string, lock: LockOptions) {
  let st = await loadState(ctx);
  let w = catalogOf(st, work);
  const mine = right(work);
  let plan = planCatalog(st, work);
  // At G2 the default branch is looked at again: one that moved in a way that touches the catalog is
  // taken in, and the catalog verifies again, instead of waiting for a person.
  const moved = plan.kind === "gate" && (await gateBaseMoved(ctx, w.component, work));
  const runs = (p: typeof plan) =>
    p.kind === "phase" || p.kind === "open-gate" || (moved && p.kind === "gate");
  if (!runs(plan)) {
    await release(ctx, st, mine);
    return {
      work,
      ...describePlan(plan),
      ...(plan.kind === "gate" ? { unanswered: unanswered(st, work) } : {}),
    };
  }
  const taken = await acquire(ctx, st, mine, lock);
  if (!taken.held)
    return {
      work,
      kind: "waiting",
      reason: "lock",
      ...(taken.holder ? { holder: who(taken.holder), since: taken.holder.at } : {}),
    };
  // What was waited for may have moved the work (a hold, a No-Go): decide again, holding the right.
  st = await loadState(ctx);
  w = catalogOf(st, work);
  plan = planCatalog(st, work);
  if (!runs(plan)) {
    await release(ctx, st, mine);
    return {
      work,
      ...describePlan(plan),
      ...(plan.kind === "gate" ? { unanswered: unanswered(st, work) } : {}),
    };
  }

  const place = await placeOf(ctx, w.component);
  const root = rootOfPlace(ctx, place);
  const base = await fetchDefaultBranch(root);
  const branch = catalogBranch(work);
  const worktree = await ensureWorktree(place.main, branch, catalogWorktreeName(work), {
    from: base.ref,
  });
  // Another work may have changed the component (its code or its entries) since this catalog began:
  // when either side changed an entry, the default branch is taken in and the entries checked again.
  const overlap = await overlapWith(ctx, worktree, "HEAD", base.ref);
  if (overlap) {
    const merged = await takeIn(worktree, branch, base);
    if (merged.kind === "conflict")
      return conflictResult(
        work,
        undefined,
        { repo: place.repo, branch, worktree, from: base.name },
        merged.files,
      );
    const to = BASE_MOVED_RESTART.catalog;
    if (merged.kind === "merged" && (plan.kind === "gate" || pastTests(plan, to)))
      await sendBackBaseMoved(ctx, mine.about, to, worktree, base.name, {
        overlap,
        ...(plan.kind === "gate" ? {} : { where: "before a phase" }),
      });
    st = await loadState(ctx);
    plan = planCatalog(st, work);
  }
  if (plan.kind !== "phase" && plan.kind !== "open-gate") {
    await release(ctx, st, mine);
    return {
      work,
      ...describePlan(plan),
      ...(plan.kind === "gate" ? { unanswered: unanswered(st, work) } : {}),
    };
  }

  if (plan.kind === "open-gate") {
    const folder = `${(await pathsAt(ctx.root)).behavior}/${w.component}`;
    const areas = [];
    for (const file of (await readdir(join(worktree, folder)).catch(() => [])).sort()) {
      if (!file.endsWith(".md") || file === "README.md") continue;
      const raw = await readFile(join(worktree, folder, file), "utf8");
      areas.push({ file, entries: parseArea(join(folder, file), folder, raw).entries.length });
    }
    const opened = await openGate(ctx, st.derived, {
      about: mine.about,
      gate: "G2",
      targets: [{ repo: place.repo, root, branch }],
      what: `accept catalog ${work}: how ${w.component} behaves today, with its tests (merging it records it)`,
      changed: changedSince(st.plain, mine.about, "G2"),
      details: catalogSummary(
        folder,
        areas,
        candidatesOf(st.plain, work).map((c) => ({
          case: candidateCaseId(work, c.id),
          candidate: c,
        })),
      ),
    });
    await release(ctx, await loadState(ctx, { ingest: false }), mine);
    return {
      work,
      kind: "waiting",
      reason: "gate",
      gate: "G2",
      opened: true,
      message: opened.message,
      change: opened.change,
      branch: opened.branch,
      unanswered: unanswered(st, work),
    };
  }

  await appendEvent(ctx, "phase.started", mine.about, { phase: plan.phase, session: ctx.session });
  const paths = await pathsAt(ctx.root);
  const decisions = decisionsOf(st, work);
  const given: CatalogGiven = {
    catalog: { id: work, component: w.component, folder: `${paths.behavior}/${w.component}` },
    repo: place.repo,
    base: base.name,
    branch,
    worktree,
    notes: `${paths.epics}/${work}/notes`,
    ...(decisions === undefined ? {} : { decisions }),
    outcome: outcomePath(work, "catalog", plan.phase),
    ...(plan.redoReason === undefined ? {} : { redoReason: plan.redoReason }),
    ...(plan.baseMoved === undefined ? {} : { baseMoved: plan.baseMoved }),
    ...(plan.reviewRound === undefined
      ? {}
      : { review: { round: plan.reviewRound, maxRounds: REVIEW_ROUNDS, of: REVIEW_ROUNDS } }),
  };
  return {
    work,
    kind: "phase",
    phase: plan.phase,
    skill: plan.skill,
    worker: plan.worker,
    phases: plan.phases,
    given,
  };
}

/**
 * `run record <catalog>`: the outcome of a phase. Behavior the phase recorded that may not be what
 * was meant (`candidates`) is kept in the log, and the gate lists it for a person; nothing is filed.
 */
export async function runRecordCatalog(ctx: Ctx, work: string, raw: unknown) {
  const o = parseOutcome(raw);
  const st = await loadState(ctx, { ingest: false });
  const w = catalogOf(st, work);
  const about: About = { kind: "work", id: work };
  const running = st.derived.running[aboutKey(about)];
  if (!running) throw new Error(`no phase of ${work} is running: ask \`run next\` first`);
  if (running.session !== ctx.session)
    throw new Error(`the running phase belongs to session ${running.session}, not ${ctx.session}`);
  const phase = running.phase;
  const at = CATALOG_PHASES.indexOf(phase as (typeof CATALOG_PHASES)[number]);
  if (o.outcome === "redo") {
    const from = o.from === undefined ? -1 : CATALOG_PHASES.indexOf(o.from as never);
    if (from < 0 || from > at)
      throw new Error(
        `a redo goes back to ${CATALOG_PHASES.slice(0, at + 1).join(", ")}, not ${o.from ?? "nothing"}`,
      );
  }
  if (o.outcome === "blocked" && !o.note?.trim())
    throw new Error("a blocked phase says what blocks it (note)");
  if (o.outcome === "needs-resource")
    throw new Error("a catalog phase takes no shared environment");
  if (o.skip) throw new Error("a catalog skips no phase");
  if (o.candidates && o.outcome !== "done" && o.outcome !== "redo")
    throw new Error("case candidates come with a finished phase (done or redo)");
  if (o.outcome === "done" || o.outcome === "redo")
    await assertPushed((await placeOf(ctx, w.component)).main, catalogBranch(work));
  const outcome = o.outcome === "redo" ? { kind: "redo", from: o.from } : { kind: o.outcome };
  await appendEvent(ctx, "phase.finished", about, {
    phase,
    outcome,
    ...(o.note ? { note: o.note } : {}),
    ...(o.candidates?.length ? { candidates: o.candidates } : {}),
  });
  // Every candidate so far (the decisions' and the phases') is a case in the backlog.
  const filed = await fileCandidates(
    ctx,
    work,
    w.component,
    candidatesOf((await loadState(ctx, { ingest: false })).plain, work),
  );
  let message: string | undefined;
  if (o.outcome === "blocked")
    message = await openBlocked(
      ctx,
      about,
      `${work}-${phase}`,
      `Phase ${phase} of catalog ${work} is blocked: ${o.note}`,
    );
  const after = await loadState(ctx, { ingest: false });
  if (o.outcome === "blocked") await release(ctx, after, right(work), "blocked");
  const next = planCatalog(after, work);
  return {
    work,
    phase,
    outcome: outcome.kind,
    ...(filed.length > 0 ? { cases: filed } : {}),
    ...(message ? { message } : {}),
    next: next.kind === "phase" ? { kind: "phase", phase: next.phase } : describePlan(next),
  };
}
