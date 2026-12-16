import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { existingWorktree } from "../commands/worktree.js";
import { type Paths, pathsAt } from "../config.js";
import { E2E_PROFILE } from "../e2e.js";
import { fetchBranches, git } from "../git.js";
import { abortTakeIn, baseAhead, ensureEpicBranch, type TakeIn, takeIn } from "./branches.js";
import { catalogsLeft, releaseCatalogs } from "./catalog-locks.js";
import { type CatalogOverlap, catalogOverlap, overlapNote } from "./catalog-overlap.js";
import {
  ACCEPTANCE_CHANGED,
  acceptanceChanges,
  howToTryProblems,
  unlistedChanges,
} from "./checks.js";
import { appendEvent, type Ctx } from "./ctx.js";
import type { OpenMessage, Request } from "./derive.js";
import {
  acquireEnvironments,
  chooseEnvironments,
  type EnvironmentProfile,
  isEnvResource,
  profileOf,
  releaseEnvironments,
  requestsOf,
  unknownNeeds,
} from "./e2e-locks.js";
import { type EpicDoc, type EpicSpec, goalOf, hasEpicBranch } from "./epic-doc.js";
import { type About, aboutKey, type Event } from "./events.js";
import { CAME_IN, CAME_IN_END, changedSince, openGate } from "./gates.js";
import { reconcileHolder, whereIAm } from "./holders.js";
import { fetchDefaultBranch, pushedBranch } from "./merges.js";
import {
  catalogBranch,
  catalogWorktreeName,
  epicBranch,
  epicDocPath,
  epicRunResource,
  epicWorktreeName,
  isCatalogResource,
  runResource,
  specBranch,
  specDir,
  specWorktreeName,
} from "./names.js";
import {
  ACCEPT_PHASE,
  ACCEPT_SKILL,
  ACCEPT_WORKER,
  acceptProgress,
  BASE_MOVED_RESTART,
  LOCKING_PHASES,
  modeOf,
  PHASES,
  REJECT_RESTART,
  REVIEW_ROUNDS,
  SKIPPABLE,
} from "./phases.js";
import { type Place, placeOf, placesOfEpic, rootOfPlace } from "./places.js";
import { type EpicPlan, type Plan, planCatalog, planEpic, planSpec, specAbout } from "./plan.js";
import { loadState, type State } from "./state.js";
import { assertPushed, ensureWorktree, removeTree, treeLeft } from "./trees.js";
import { waitUntil } from "./wait.js";

/**
 * The two levels of a run (AGENTS.md). The session asks `run next <work>`
 * and sees only each spec's state; a spec runner asks `run next <work>/<spec>`
 * and gets the next phase, each phase run by a fresh agent, and records its
 * outcome with `run record`. Neither keeps state: it is all in the log.
 */

/** A spec as the commands address it: `<work>/<spec>`, or the work alone. */
export function parseTarget(target: string): { work: string; spec?: string } {
  const [work, spec, extra] = target.split("/");
  if (!work || extra !== undefined || spec === "")
    throw new Error(`${target} is <work> or <work>/<spec>`);
  return spec === undefined ? { work } : { work, spec };
}

function specOf(st: State, work: string, id: string): { doc: EpicDoc; spec: EpicSpec } {
  const doc = st.docs.get(work);
  if (!st.derived.works[work]) throw new Error(`there is no work ${work}`);
  if (!doc)
    throw new Error(
      `the document of epic ${work} is not on origin's default branch or the epic's branch`,
    );
  const spec = doc.specs.find((s) => s.id === id);
  if (!spec)
    throw new Error(`epic ${work} has no spec ${id} (${doc.specs.map((s) => s.id).join(", ")})`);
  return { doc, spec };
}

// --- the exclusive right to run a spec -----------------------------------

export const who = (r: Request) => (r.by.kind === "person" ? r.by.id : r.by.session);

function ownRequests(st: State, ctx: Ctx, resource: string): Request[] {
  return Object.values(st.derived.requests).filter(
    (r) =>
      r.resource === resource && !r.released && r.by.kind === "ai" && r.by.session === ctx.session,
  );
}

export interface LockOptions {
  timeoutSeconds: number;
  intervalSeconds: number;
}

/** The right to run a spec, or the epic's own steps: the resource it is, and what it is about. */
export interface Right {
  about: About;
  resource: string;
}

const specRight = (work: string, spec: string): Right => ({
  about: specAbout(work, spec),
  resource: runResource(work, spec),
});
const epicRight = (work: string): Right => ({
  about: { kind: "work", id: work },
  resource: epicRunResource(work),
});

/** Requests the right to run and waits for it; gives the request up when it did not come in time. */
export async function acquire(
  ctx: Ctx,
  st: State,
  right: Right,
  opts: LockOptions,
): Promise<{ held: true } | { held: false; holder?: Request }> {
  const { resource, about } = right;
  let id = ownRequests(st, ctx, resource)[0]?.id;
  if (!id) {
    id = `run-${ctx.session}-${randomBytes(3).toString("hex")}`;
    await appendEvent(ctx, "lock.requested", about, { id, resource, ...whereIAm(ctx) });
  }
  const waiter = id;
  const result = await waitUntil(
    ctx.log,
    { kind: "holds", request: id },
    {
      trusted: ctx.trusted,
      whileWaiting: (d, e) => reconcileHolder(ctx, { request: waiter, about, resource }, d, e),
      timeoutMs: opts.timeoutSeconds * 1000,
      intervalMs: opts.intervalSeconds * 1000,
      ...(ctx.io.sleep ? { sleep: ctx.io.sleep } : {}),
      ...(ctx.io.now ? { now: () => (ctx.io.now as () => Date)().getTime() } : {}),
    },
  );
  if (result.held) return { held: true };
  // Nobody is left waiting on a runner that went away.
  await appendEvent(ctx, "lock.released", about, { request: id, reason: "gave up waiting" });
  const holder = result.derived.locks[resource]?.holder;
  return holder ? { held: false, holder } : { held: false };
}

export async function release(ctx: Ctx, st: State, right: Right, reason?: string) {
  for (const r of ownRequests(st, ctx, right.resource))
    await appendEvent(ctx, "lock.released", right.about, {
      request: r.id,
      ...(reason ? { reason } : {}),
    });
}

/**
 * `run release`: the lock is released by whoever holds it, when the run ends
 * some way `run next` does not see. A person releasing someone else's gives a
 * reason, which is kept in the log. Without a spec it is the epic's own right.
 */
export async function runRelease(
  ctx: Ctx,
  work: string,
  specId: string | undefined,
  opts: {
    reason?: string | undefined;
    session?: string | undefined;
    resource?: string | undefined;
  },
): Promise<{ released: string[] }> {
  const st = await loadState(ctx, { ingest: false });
  if (specId) specOf(st, work, specId);
  else if (!st.derived.works[work]) throw new Error(`there is no work ${work}`);
  // A shared e2e environment (`--resource e2e:<environment>`) may be held by any work.
  const resource = opts.resource ?? (specId ? specRight(work, specId) : epicRight(work)).resource;
  if (
    opts.resource !== undefined &&
    !isEnvResource(resource) &&
    !isCatalogResource(resource) &&
    !resource.startsWith("run:")
  )
    throw new Error(
      `${resource} is not a resource (e2e:<environment>, catalog:<component>, run:<work>[/<spec>])`,
    );
  const requests = opts.session
    ? Object.values(st.derived.requests).filter(
        (r) =>
          r.resource === resource &&
          !r.released &&
          r.by.kind === "ai" &&
          r.by.session === opts.session,
      )
    : st.derived.locks[resource]
      ? [st.derived.locks[resource].holder]
      : [];
  if (!opts.session && requests.length > 0 && !opts.reason)
    throw new Error("releasing the holder takes a reason (--reason)");
  for (const r of requests)
    await appendEvent(ctx, "lock.released", r.about, {
      request: r.id,
      ...(opts.reason ? { reason: opts.reason } : {}),
    });
  return { released: requests.map((r) => r.id) };
}

// --- run next -------------------------------------------------------------

const message = (m: OpenMessage) => ({
  id: m.id,
  kind: m.messageKind,
  text: m.text,
  ...(m.addressee ? { to: m.addressee } : {}),
  options: m.options.map((o) => o.key),
  ...(m.recommendation ? { recommendation: m.recommendation } : {}),
});

/**
 * Questions the AI settled by its own recommendation and nobody answered: shown at the next gate
 * (docs/model.md, "How people talk"), so that a person can still depart from them.
 */
export function unanswered(st: State, work: string) {
  return st.derived.open
    .filter(
      (m) =>
        !m.blocking &&
        m.messageKind === "question" &&
        (m.about.kind === "work" ? m.about.id : m.about.kind === "spec" ? m.about.work : "") ===
          work,
    )
    .map(message);
}

/**
 * What people decided about a work, for the phases that build it: the answers to its questions, and
 * the reasons of the No-Gos it was sent back with. A person's decision overrides what the epic's text
 * says was adopted, and it stands for as long as the work does: a redo does not spend it.
 */
export function decidedOf(st: State, work: string) {
  const out: { question: string; chose: string; departed: boolean; why?: string }[] = [];
  const refused: { gate: string; why: string }[] = [];
  const workOf = (a: { kind: string; id?: string; work?: string }) =>
    a.kind === "work" ? a.id : a.kind === "spec" ? a.work : undefined;
  for (const a of Object.values(st.derived.answers)) {
    if (a.by.kind !== "person" || workOf(a.about as never) !== work) continue;
    if (a.messageKind === "question")
      out.push({
        question: a.text,
        chose: a.option,
        departed: a.recommendation !== undefined && a.option !== a.recommendation,
        ...(a.why ? { why: a.why } : {}),
      });
    else if (a.messageKind === "gate" && a.option === "reject" && a.why)
      refused.push({ gate: a.text, why: a.why });
  }
  return { decided: out, refused };
}

/** The decisions a phase is given: only the kinds that exist. */
function decidedGiven(st: State, work: string) {
  const { decided, refused } = decidedOf(st, work);
  return {
    ...(decided.length > 0 ? { decided } : {}),
    ...(refused.length > 0 ? { refused } : {}),
  };
}

/** A plan as a skill reads it. */
export function describePlan(plan: Plan): { kind: string } & Record<string, unknown> {
  switch (plan.kind) {
    case "g1":
      return {
        kind: "waiting",
        reason: "g1",
        ...(plan.gate ? { message: message(plan.gate) } : {}),
      };
    case "held":
    case "stopped":
      return { kind: "waiting", reason: plan.kind };
    case "no-go":
      return { kind: "waiting", reason: "no-go-follow-up", message: plan.message };
    case "done":
      return { kind: "done" };
    case "depends":
      return { kind: "waiting", reason: "depends", on: plan.on };
    case "blocked":
      return blockedResult(plan.messages);
    case "gate":
      return { kind: "waiting", reason: "gate", gate: plan.gate.gate, message: message(plan.gate) };
    case "open-gate":
    case "phase":
      return { kind: "run" };
  }
}

/** The epic's own plan as a skill reads it. */
function describeEpicPlan(plan: EpicPlan): { kind: string } & Record<string, unknown> {
  switch (plan.kind) {
    case "specs":
      return { kind: "specs" };
    case "accept":
      return {
        kind: "run",
        step: "accept",
        why: "every spec passed G2; the epic is checked as a whole (its goals, on the epic's branch) before G3 opens. Nothing for a person yet",
      };
    case "open-g3":
      return {
        kind: "run",
        step: "open-g3",
        why: "the epic as a whole checks out; G3, the release, opens next. Nothing for a person yet",
      };
    case "g3":
      return { kind: "waiting", reason: "gate", gate: "G3", message: message(plan.gate) };
    case "g3-refused":
      return { kind: "run", step: "redo", ...(plan.reason ? { reason: plan.reason } : {}) };
    case "no-go":
      return { kind: "waiting", reason: "no-go-follow-up", message: plan.message };
    case "blocked":
      return blockedResult(plan.messages);
  }
}

/**
 * What waiting on blocking messages says. While a pause (a hold) waits for its person to confirm,
 * the AI may carry on a phase that is already running (it finishes and is recorded) but starts no
 * next one: `run next` waits, and says so.
 */
function blockedResult(messages: OpenMessage[]): { kind: string } & Record<string, unknown> {
  const pause = messages.find(
    (m) => m.messageKind === "confirmation" && m.proposal?.kind === "hold",
  );
  return {
    kind: "waiting",
    reason: "blocked",
    messages: messages.map(message),
    ...(pause
      ? {
          why: `${pause.addressee ?? "A person"} was asked to confirm a pause (${pause.id}): a phase that is already running may finish and be recorded, but no next phase starts until the pause is confirmed (then the work is held) or cancelled (then it carries on)`,
        }
      : {}),
  };
}

/**
 * The session level: each spec of the epic and what it needs, nothing finer; every spec that can
 * run now is in `runnable` (the session starts a runner for each), and `epic` says what the epic
 * itself needs once its specs are through G2 (`run gate` opens G3).
 */
export async function runNextWork(ctx: Ctx, work: string) {
  const st = await loadState(ctx);
  const w = st.derived.works[work];
  if (!w) throw new Error(`there is no work ${work}`);
  const doc = st.docs.get(work);
  if (!doc) throw new Error(`the document of epic ${work} was not found`);
  const specs = doc.specs.map((s) => {
    const plan = planSpec(st, work, s);
    return { spec: s.id, state: w.specs[s.id]?.state ?? w.state, ...describePlan(plan) };
  });
  const open = unanswered(st, work);
  const runnable = specs.filter((s) => s.kind === "run").map((s) => s.spec);
  const epic = describeEpicPlan(planEpic(st, work, doc));
  const kind =
    w.state === "done"
      ? "done"
      : runnable.length > 0 || (epic.kind === "run" && epic.step !== "redo")
        ? "run"
        : "waiting";
  // A released epic may leave branches on origin: say which, so that a person can delete them on the host.
  const tidy = w.state === "done" ? await runFinish(ctx, work, { dryRun: true }) : undefined;
  const finish =
    tidy && (("left" in tidy && tidy.left.length > 0) || "hint" in tidy)
      ? {
          ...("left" in tidy && tidy.left.length > 0
            ? {
                left: tidy.left,
                todo: `not tidied yet: run \`cupola run finish ${work}\` to remove these worktrees and local branches`,
              }
            : {}),
          ...("hint" in tidy ? { hint: tidy.hint, remoteBranches: tidy.remoteBranches } : {}),
        }
      : undefined;
  return {
    work,
    state: w.state,
    kind,
    runnable,
    specs,
    epic,
    ...(finish ? { finish } : {}),
    ...(open.length > 0 ? { unanswered: open } : {}),
  };
}

export interface PhaseGiven {
  epic: { id: string; title: string; path: string };
  spec: EpicSpec;
  /** The repository the spec works in. */
  repo: string;
  /** The branch the spec's change is made against: the default branch, or the epic's with several specs. */
  base: string;
  branch: string;
  worktree: string;
  /** Where a light spec's design note (or a runbook spec's note) is, relative to the worktree. */
  note: string;
  /** Where a full spec's phases leave their notes for the next phase, relative to the worktree. */
  notes: string;
  /** The name of the spec in cc-sdd (`.kiro/specs/<feature>/`). */
  feature: string;
  /** Where the phase writes its outcome (JSON), for the runner to record. */
  outcome: string;
  /**
   * Why the phase runs again, whenever it does (a review's findings, a mutation or doc phase that sent
   * work back, a No-Go's reason, a base that moved). Absent on a first run.
   */
  redoReason?: string;
  /** Set when the base was taken in at the gate: refresh notes that cite test counts or other figures. */
  baseMoved?: string;
  /**
   * For a review: which round this is, and how many a work gets; the last round's findings are fixed
   * and the work goes on without another review (`of` is the same number as `maxRounds`).
   */
  review?: { round: number; maxRounds: number; of: number };
  /** The shared e2e environments the phase may use: it holds them until it is recorded. */
  locks?: string[];
  /** Where the e2e profile is, for a phase that may need environments. */
  e2e?: { profile: string; others: string[] };
}

/** What the phase needs to know of the e2e profile, and of the environments it was granted. */
function e2eGiven(profile: EnvironmentProfile, locks: string[] | undefined) {
  return {
    e2e: { profile: E2E_PROFILE, others: profile.others },
    ...(locks && locks.length > 0 ? { locks } : {}),
  };
}

/** What a waiting for environments says: which one, who has it, since when. */
function waitingForEnvironment(
  work: string,
  spec: string | undefined,
  got: { resource: string; holder?: Request },
) {
  return {
    work,
    ...(spec === undefined ? {} : { spec }),
    kind: "waiting",
    reason: "environment",
    resource: got.resource,
    ...(got.holder ? { holder: who(got.holder), since: got.holder.at } : {}),
  };
}

/**
 * Takes the environments a phase's plan named, waiting for them. The ones its earlier request
 * (another session resuming it) named are used again; otherwise each need chooses one (a pool's
 * free member). Nothing to take (an emulator, an isolated environment) is held at once.
 */
async function takeEnvironments(
  ctx: Ctx,
  st: State,
  about: About,
  needs: string[],
  root: string,
  lock: LockOptions,
): Promise<
  | { held: true; environments: string[]; profile: EnvironmentProfile }
  | { held: false; resource: string; holder?: Request }
> {
  const project = await profileOf(ctx, root);
  const unknown = unknownNeeds(project.profile, needs);
  if (!project.profile || unknown.length > 0)
    throw new Error(
      `${E2E_PROFILE} has no ${unknown.join(", ") || "profile"}: the phase's plan names environments the project does not have`,
    );
  const earlier = requestsOf(st.derived, about).map((r) => r.resource.slice("e2e:".length));
  const environments =
    earlier.length > 0 ? earlier : chooseEnvironments(project.profile, st.derived, needs);
  const got =
    environments.length === 0
      ? { held: true as const }
      : await acquireEnvironments(ctx, st, about, environments, lock);
  return got.held ? { held: true, environments, profile: project } : got;
}

/** Where a phase agent writes its outcome for the runner: outside the worktree, never committed. */
export function outcomePath(work: string, spec: string, phase: string): string {
  const dir = join(tmpdir(), "cupola-outcomes");
  mkdirSync(dir, { recursive: true });
  return join(dir, `${work}--${spec}--${phase}.json`);
}

/** What a branch that had to take in its base says when it could not: where, and what to do. */
export function conflictResult(
  work: string,
  spec: string | undefined,
  at: { repo: string; branch: string; worktree: string; from: string },
  files: string[],
) {
  return {
    work,
    ...(spec === undefined ? {} : { spec }),
    kind: "conflict",
    ...at,
    files,
    resolve: `resolve the files in the worktree (textual conflicts), stage them, then \`run sync ${work}${spec ? `/${spec}` : ""}\`; for a conflict that is about behavior, \`run sync ... --blocked "<note>"\``,
  };
}

/** Where a spec's branch is cut from and merged into: the default branch, or the epic's branch. */
async function baseOfSpec(
  ctx: Ctx,
  doc: EpicDoc,
  work: string,
  place: Place,
): Promise<{ name: string; ref: string }> {
  if (hasEpicBranch(doc)) {
    const branch = epicBranch(work);
    return { name: branch, ref: await ensureEpicBranch(rootOfPlace(ctx, place), work) };
  }
  const base = await fetchDefaultBranch(rootOfPlace(ctx, place));
  return { name: base.name, ref: `origin/${base.name}` };
}

/**
 * A spec (or a catalog, or an epic) whose base was taken in goes back to the phase that runs its
 * tests again, as a redo (the way a No-Go reopens a round): the gate's message, if one was open, is
 * closed with it, the fresh phases verify what will actually be merged, and `run next` opens the
 * gate again once they are done. With `overlap`, the redo also lists the catalog entries each side
 * changed, whose tests are run again (docs/model.md, "A catalog entry is checked again before it is
 * merged").
 */
export async function sendBackBaseMoved(
  ctx: Ctx,
  about: About,
  to: string,
  worktree: string,
  from: string,
  opts: { overlap?: CatalogOverlap | undefined; where?: string } = {},
): Promise<string> {
  const came = (await git(worktree, ["diff", "--name-only", "HEAD^1", "HEAD"]).catch(() => ""))
    .split("\n")
    .filter((f) => f !== "");
  const shown =
    came.slice(0, 10).join(", ") + (came.length > 10 ? `, and ${came.length - 10} more` : "");
  // The commits the merge took in, in a person's words: their subject lines (the gate says them).
  const subjects = (await git(worktree, ["log", "--format=%s", "HEAD^1..HEAD^2"]).catch(() => ""))
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const cameIn =
    subjects.length === 0
      ? "the base moved"
      : subjects.length > 5
        ? `the base moved: ${subjects.length} commits taken in, among them ${subjects.slice(0, 5).join("; ")}`
        : subjects.join("; ");
  const what = about.kind === "spec" ? "the spec" : about.kind === "work" ? "the work" : "it";
  await appendEvent(ctx, "phase.finished", about, {
    phase: "base",
    outcome: { kind: "redo", from: to },
    note: `The base ${from} moved and was taken in ${opts.where ?? "at G2"}${shown ? `; what came in changed: ${shown}` : ""}${CAME_IN}${cameIn}${CAME_IN_END}. Verify ${what} as it is now, and refresh every note that cites test counts or other figures from before the base moved.${opts.overlap ? ` ${overlapNote(opts.overlap)}` : ""}`,
  });
  return to;
}

/** Whether a phase comes after the one a base taken in sends back to: the tests already ran. */
export function pastTests(plan: Plan, to: string): boolean {
  return (
    plan.kind === "open-gate" ||
    (plan.kind === "phase" && plan.phases.indexOf(plan.phase) > plan.phases.indexOf(to))
  );
}

/**
 * The catalog entries a branch must check again before it takes in `base` (a ref of origin): when
 * `base` moved and either side changed an entry. Read in `cwd`, a worktree of the branch.
 */
export async function overlapWith(
  ctx: Ctx,
  cwd: string,
  head: string,
  base: string,
): Promise<CatalogOverlap | undefined> {
  return catalogOverlap(cwd, (await pathsAt(ctx.root)).behavior, head, base);
}

/**
 * Whether a spec waiting at its G2 has a base to take in: the epic's branch moved, or (one spec)
 * the default branch moved and either side changed catalog entries. Fetches both.
 */
async function gateBaseMoved(ctx: Ctx, doc: EpicDoc, work: string, spec: EpicSpec) {
  const root = rootOfPlace(ctx, await placeOf(ctx, spec.component));
  const branch = specBranch(work, spec.id);
  if (hasEpicBranch(doc)) return baseAhead(root, branch, epicBranch(work), { fetch: true });
  const base = await fetchDefaultBranch(root);
  await fetchBranches(root, [branch]);
  return (
    (await overlapWith(
      ctx,
      root,
      `refs/remotes/origin/${branch}`,
      `refs/remotes/origin/${base.name}`,
    )) !== undefined
  );
}

/** The spec level: takes the right to run, then starts the next phase or opens the gate. */
export async function runNextSpec(ctx: Ctx, work: string, specId: string, lock: LockOptions) {
  let st = await loadState(ctx);
  let { doc, spec } = specOf(st, work, specId);
  const right = specRight(work, specId);
  const about = right.about as ReturnType<typeof specAbout>;
  let plan = planSpec(st, work, spec);
  // A spec waiting at its G2 checks whether its base moved: the epic's branch, or the default
  // branch when that moved in a way that touches the catalog. When it did, the run takes it in (and
  // the spec verifies again) instead of waiting for a person.
  const moved = plan.kind === "gate" && (await gateBaseMoved(ctx, doc, work, spec));
  const runs = (p: Plan) =>
    p.kind === "phase" || p.kind === "open-gate" || (moved && p.kind === "gate");
  if (!runs(plan)) {
    await release(ctx, st, right);
    return {
      work,
      spec: specId,
      ...describePlan(plan),
      ...(plan.kind === "gate" ? { unanswered: unanswered(st, work) } : {}),
    };
  }
  const taken = await acquire(ctx, st, right, lock);
  if (!taken.held)
    return {
      work,
      spec: specId,
      kind: "waiting",
      reason: "lock",
      ...(taken.holder ? { holder: who(taken.holder), since: taken.holder.at } : {}),
    };
  // What was waited for may have moved the spec: decide again, holding the right.
  st = await loadState(ctx);
  ({ doc, spec } = specOf(st, work, specId));
  plan = planSpec(st, work, spec);
  if (!runs(plan)) {
    await release(ctx, st, right);
    return {
      work,
      spec: specId,
      ...describePlan(plan),
      ...(plan.kind === "gate" ? { unanswered: unanswered(st, work) } : {}),
    };
  }

  // The spec works in its component's repository, on a branch cut from its base; a base that moved
  // is taken in before the phase or the gate, so that what is reviewed is what will be merged.
  const place = await placeOf(ctx, spec.component);
  const root = rootOfPlace(ctx, place);
  const branch = specBranch(work, specId);
  const base = await baseOfSpec(ctx, doc, work, place);
  const worktree = await ensureWorktree(place.main, branch, specWorktreeName(work, specId), {
    from: base.ref,
  });
  // The epic's branch is always taken in; the default branch only when it moved in a way that
  // touches the catalog, whose entries are then checked again before the merge.
  const overlap = await overlapWith(ctx, worktree, "HEAD", base.ref);
  if (hasEpicBranch(doc) || overlap) {
    const merged = await takeIn(worktree, branch, base);
    if (merged.kind === "conflict")
      return conflictResult(
        work,
        specId,
        { repo: place.repo, branch, worktree, from: base.name },
        merged.files,
      );
    const to =
      BASE_MOVED_RESTART[modeOf(spec, st.derived.works[work]?.specs[specId]?.raisedToFull)];
    if (plan.kind === "gate") {
      // At the gate nothing was left to take in after all: it waits as it did.
      if (merged.kind === "current") {
        await release(ctx, st, right);
        return { work, spec: specId, ...describePlan(plan), unanswered: unanswered(st, work) };
      }
      await sendBackBaseMoved(ctx, about, to, worktree, base.name, { overlap });
    } else if (merged.kind === "merged" && overlap && pastTests(plan, to)) {
      // Its tests already ran on what it had: they run again on what will be merged.
      await sendBackBaseMoved(ctx, about, to, worktree, base.name, {
        overlap,
        where: "before a phase",
      });
    }
    st = await loadState(ctx);
    ({ doc, spec } = specOf(st, work, specId));
    plan = planSpec(st, work, spec);
  }
  if (plan.kind !== "phase" && plan.kind !== "open-gate") {
    await release(ctx, st, right);
    return { work, spec: specId, ...describePlan(plan) };
  }

  // A phase whose plan named shared environments takes them now, waiting for their turn in the
  // log; holding the right to run meanwhile, so that nobody else runs this spec.
  let granted: { environments: string[]; profile: EnvironmentProfile } | undefined;
  if (plan.kind === "phase" && plan.needs) {
    const phase = plan.phase;
    const got = await takeEnvironments(ctx, st, about, plan.needs, worktree, lock);
    if (!got.held) {
      await release(ctx, await loadState(ctx, { ingest: false }), right);
      return waitingForEnvironment(work, specId, got);
    }
    granted = got;
    // What was waited for may have moved the spec (a hold, a No-Go): decide again.
    st = await loadState(ctx);
    ({ doc, spec } = specOf(st, work, specId));
    plan = planSpec(st, work, spec);
    if (plan.kind !== "phase" || plan.phase !== phase) {
      await releaseEnvironments(ctx, st.derived, about, "the plan moved while it waited");
      await release(ctx, st, right);
      return { work, spec: specId, ...describePlan(plan) };
    }
  }

  if (plan.kind === "open-gate") {
    const multi = hasEpicBranch(doc);
    const opened = await openGate(ctx, st.derived, {
      about,
      gate: "G2",
      targets: [{ repo: place.repo, root, branch, ...(multi ? { base: base.name } : {}) }],
      what: g2What(await pathsAt(ctx.root), st, doc, work, spec, branch),
      changed: changedSince(st.plain, about, "G2"),
      details: [
        multi
          ? `After you merge: the spec is taken into ${base.name}; the epic is not released yet (G3 releases it once every spec has passed G2).`
          : "After you merge: the epic is released.",
      ],
    });
    await release(ctx, await loadState(ctx, { ingest: false }), right);
    return {
      work,
      spec: specId,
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

  const paths = await pathsAt(ctx.root);
  await appendEvent(ctx, "phase.started", about, {
    phase: plan.phase,
    session: ctx.session,
    head: await git(worktree, ["rev-parse", "HEAD"]),
  });
  // A phase that may need environments is told where the profile is, whether or not it needs one yet.
  const e2e =
    granted?.profile ??
    (LOCKING_PHASES.includes(plan.phase) ? await profileOf(ctx, worktree) : undefined);
  const given: PhaseGiven = {
    epic: { id: work, title: doc.title, path: epicDocPath(paths, work) },
    spec,
    repo: place.repo,
    base: base.name,
    branch,
    worktree,
    note: `${specDir(paths, work, specId)}/note.md`,
    notes: `${specDir(paths, work, specId)}/notes`,
    feature: `${work}-${specId}`,
    outcome: outcomePath(work, specId, plan.phase),
    ...(plan.redoReason === undefined ? {} : { redoReason: plan.redoReason }),
    ...(plan.baseMoved === undefined ? {} : { baseMoved: plan.baseMoved }),
    ...decidedGiven(st, work),
    ...(plan.reviewRound === undefined
      ? {}
      : { review: { round: plan.reviewRound, maxRounds: REVIEW_ROUNDS, of: REVIEW_ROUNDS } }),
    ...(e2e ? e2eGiven(e2e, granted?.environments) : {}),
  };
  return {
    work,
    spec: specId,
    kind: "phase",
    phase: plan.phase,
    skill: plan.skill,
    worker: plan.worker,
    phases: plan.phases,
    given,
  };
}

// --- the epic's own steps: G3, taking in the default branch, redoing a spec ----

const epicTrees = (ctx: Ctx, doc: EpicDoc) => placesOfEpic(ctx, doc.specs);

/**
 * The epic's branch in every repository it works in, with the default branch taken in so that
 * what is checked and released is what will be merged. A conflict stops it, with its files left
 * in the epic's worktree to resolve (`run sync`).
 */
async function epicTreesTakenIn(
  ctx: Ctx,
  doc: EpicDoc,
  work: string,
  opts: { onlyForCatalog?: boolean } = {},
) {
  const trees: {
    place: Place;
    root: string;
    branch: string;
    worktree: string;
    merged: boolean;
    overlap?: CatalogOverlap | undefined;
  }[] = [];
  const base = await fetchDefaultBranch(ctx.root);
  for (const place of await epicTrees(ctx, doc)) {
    const branch = epicBranch(work);
    const own = await ensureEpicBranch(place.main, work);
    const worktree = await ensureWorktree(place.main, branch, epicWorktreeName(work));
    const from = `refs/remotes/origin/${base.name}`;
    // What each side changed in the catalog since the epic's branch parted from the default branch.
    const overlap = await overlapWith(ctx, worktree, own, from);
    const root = rootOfPlace(ctx, place);
    if (opts.onlyForCatalog && !overlap) {
      trees.push({ place, root, branch, worktree, merged: false });
      continue;
    }
    const merged = await takeIn(worktree, branch, { ref: from });
    if (merged.kind === "conflict")
      return {
        conflict: conflictResult(
          work,
          undefined,
          { repo: place.repo, branch, worktree, from: base.name },
          merged.files,
        ),
      };
    trees.push({ place, root, branch, worktree, merged: merged.kind === "merged", overlap });
  }
  return { trees, base: base.name };
}

/** Where a spec's note for people is, relative to its worktree: where "How to try" is read. */
const noteFile = (paths: Paths, work: string, spec: EpicSpec): string =>
  `${specDir(paths, work, spec.id)}/${spec.mode === "light" ? "note.md" : "notes/impl.md"}`;

/**
 * What G2 says it asks, in a person's words: what the spec delivers, where to read how to try it
 * (and on which branch), and, when other specs of the epic are still to come, that a conflict is
 * the AI's to resolve. The mode and the delivery are not told here: a person judged them at G1.
 */
export function g2What(
  paths: Paths,
  st: State,
  doc: EpicDoc,
  work: string,
  spec: EpicSpec,
  branch: string,
) {
  const others =
    hasEpicBranch(doc) &&
    doc.specs.some(
      (s) => s.id !== spec.id && st.derived.works[work]?.specs[s.id]?.state !== "done",
    );
  return `accept spec ${spec.id} (${spec.component}) of epic "${doc.title}". This spec delivers: ${goalOf(doc, spec)}.${hasEpicBranch(doc) ? "" : " It is the whole epic, so merging it is the release."} To judge it, follow "How to try" in ${noteFile(paths, work, spec)} (on the branch ${branch}, which the pull request shows)${
    others
      ? ". Other specs of this epic are not accepted yet: if one of them is merged first, this one may show a conflict, which the AI resolves"
      : ""
  }`;
}

/**
 * What G3 releases, for the person who judges it: each spec of the epic in plain words (what it
 * delivers, and where to read how to try it, on which branch). Ends with what the merge does.
 */
function releaseDetails(paths: Paths, doc: EpicDoc, work: string): string[] {
  const out = [`This releases epic "${doc.title}", which holds ${doc.specs.length} specs:`];
  for (const s of doc.specs)
    out.push(
      `- ${s.id} (${s.component}): ${goalOf(doc, s)}. How to try it: ${noteFile(paths, work, s)} (on the branch ${epicBranch(work)})`,
    );
  out.push("After you merge: the epic is released.");
  return out;
}

/**
 * `run gate <work>`: once every spec is through G2, takes the default branch into the epic's
 * branch in each repository (so that the release can be merged) and opens G3: one change for
 * each repository whose epic branch has something the default branch lacks, all opened together.
 * A conflict is reported with its files and left in the epic's worktree to resolve.
 */
export async function runGate(ctx: Ctx, work: string, lock: LockOptions) {
  let st = await loadState(ctx);
  const doc = st.docs.get(work);
  if (!st.derived.works[work] || !doc) throw new Error(`there is no epic ${work}`);
  const right = epicRight(work);
  let plan = planEpic(st, work, doc);
  // G3 is opened here, and while it waits, the default branch is looked at again: one that brought
  // catalog changes is taken in and the epic is checked as a whole again before the release.
  const acts = (p: EpicPlan) => p.kind === "open-g3" || p.kind === "g3";
  if (!acts(plan)) return { work, ...describeEpicPlan(plan) };
  const taken = await acquire(ctx, st, right, lock);
  if (!taken.held)
    return {
      work,
      kind: "waiting",
      reason: "lock",
      ...(taken.holder ? { holder: who(taken.holder), since: taken.holder.at } : {}),
    };
  st = await loadState(ctx);
  plan = planEpic(st, work, doc);
  if (!acts(plan)) {
    await release(ctx, st, right);
    return { work, ...describeEpicPlan(plan) };
  }
  const taken_in = await epicTreesTakenIn(ctx, doc, work, { onlyForCatalog: plan.kind === "g3" });
  if ("conflict" in taken_in) return taken_in.conflict;
  const touched = taken_in.trees.find((t) => t.merged && t.overlap);
  if (touched) {
    await sendBackBaseMoved(ctx, right.about, ACCEPT_PHASE, touched.worktree, taken_in.base, {
      overlap: touched.overlap,
      where: "before G3",
    });
    const after = await loadState(ctx, { ingest: false });
    await release(ctx, after, right);
    return {
      work,
      ...describeEpicPlan(planEpic(after, work, doc)),
      why: "the default branch brought catalog changes: the epic is checked as a whole again before G3",
    };
  }
  if (plan.kind === "g3") {
    await release(ctx, st, right);
    return { work, ...describeEpicPlan(plan) };
  }
  const targets = [];
  // The hub's branch carries the document G1 merged: nothing to accept there once it is in.
  for (const t of taken_in.trees)
    if ((await pushedBranch(t.root, t.branch))?.ahead)
      targets.push({ repo: t.place.repo, root: t.root, branch: t.branch });
  const opened = await openGate(ctx, st.derived, {
    about: right.about,
    gate: "G3",
    targets,
    what: `release epic ${work}: ${doc.title}`,
    changed: changedSince(st.plain, right.about, "G3"),
    details: releaseDetails(await pathsAt(ctx.root), doc, work),
  });
  await release(ctx, await loadState(ctx, { ingest: false }), right);
  return {
    work,
    kind: "waiting",
    reason: "gate",
    gate: "G3",
    opened: true,
    message: opened.message,
    changes: opened.changes,
    unanswered: unanswered(st, work),
  };
}

/**
 * `run accept <work>`: the epic's own phase once every spec is through G2 (an epic with several
 * specs): its goals are checked on the epic's branch, every spec merged into it and the default
 * branch taken in. Like a spec's phase it is given to a fresh agent, takes shared environments
 * when its plan names them, and is recorded with `run record <work>`. G3 opens after it.
 */
export async function runAccept(ctx: Ctx, work: string, lock: LockOptions) {
  let st = await loadState(ctx);
  const doc = st.docs.get(work);
  if (!st.derived.works[work] || !doc) throw new Error(`there is no epic ${work}`);
  const right = epicRight(work);
  let plan = planEpic(st, work, doc);
  if (plan.kind !== "accept") return { work, ...describeEpicPlan(plan) };
  const taken = await acquire(ctx, st, right, lock);
  if (!taken.held)
    return {
      work,
      kind: "waiting",
      reason: "lock",
      ...(taken.holder ? { holder: who(taken.holder), since: taken.holder.at } : {}),
    };
  st = await loadState(ctx);
  plan = planEpic(st, work, doc);
  if (plan.kind !== "accept") {
    await release(ctx, st, right);
    return { work, ...describeEpicPlan(plan) };
  }
  const prepared = await epicTreesTakenIn(ctx, doc, work);
  if ("conflict" in prepared) return prepared.conflict;
  // Why it runs again, and the catalog entries each side changed when the default branch brought some.
  const again = acceptProgress(st.plain, work).redoReason;
  const reverify = prepared.trees
    .filter((t) => t.merged && t.overlap)
    .map((t) => `${t.place.repo}: ${overlapNote(t.overlap as CatalogOverlap)}`);
  const first = prepared.trees[0]?.worktree ?? ctx.root;
  let granted: { environments: string[]; profile: EnvironmentProfile } | undefined;
  if (plan.needs) {
    const got = await takeEnvironments(ctx, st, right.about, plan.needs, first, lock);
    if (!got.held) {
      await release(ctx, await loadState(ctx, { ingest: false }), right);
      return waitingForEnvironment(work, undefined, got);
    }
    granted = got;
  }
  const paths = await pathsAt(ctx.root);
  await appendEvent(ctx, "phase.started", right.about, {
    phase: ACCEPT_PHASE,
    session: ctx.session,
  });
  const profile = granted?.profile ?? (await profileOf(ctx, first));
  const given = {
    epic: { id: work, title: doc.title, path: epicDocPath(paths, work) },
    specs: doc.specs,
    branch: epicBranch(work),
    /** One worktree of the epic's branch per repository: the components are built and run from there. */
    trees: prepared.trees.map((t) => ({ repo: t.place.repo, worktree: t.worktree })),
    outcome: outcomePath(work, "epic", ACCEPT_PHASE),
    ...(again === undefined && reverify.length === 0
      ? {}
      : { redoReason: [again, ...reverify].filter((x) => x !== undefined).join(" ") }),
    ...e2eGiven(profile, granted?.environments),
  };
  return {
    work,
    kind: "phase",
    phase: ACCEPT_PHASE,
    skill: ACCEPT_SKILL,
    worker: ACCEPT_WORKER,
    phases: [ACCEPT_PHASE],
    given,
  };
}

/**
 * `run record <work>`: the outcome of the epic's accept phase. Done lets G3 open; a failing goal
 * sends the specs it names back to the phases it names (as a refused G3 does); anything else
 * waits for a person.
 */
export async function runRecordAccept(ctx: Ctx, work: string, raw: unknown) {
  const o = parseOutcome(raw);
  const st = await loadState(ctx, { ingest: false });
  const doc = st.docs.get(work);
  if (!st.derived.works[work] || !doc) throw new Error(`there is no epic ${work}`);
  const about: About = { kind: "work", id: work };
  const running = st.derived.running[aboutKey(about)];
  if (running?.phase !== ACCEPT_PHASE)
    throw new Error(`no accept phase of ${work} is running: ask \`run accept\` first`);
  if (running.session !== ctx.session)
    throw new Error(`the running phase belongs to session ${running.session}, not ${ctx.session}`);
  if (o.outcome === "blocked" && !o.note?.trim())
    throw new Error("a blocked phase says what blocks it (note)");
  if (o.skip) throw new Error("the accept phase skips nothing");
  if (o.findings) throw new Error("only a catalog's phase gives findings");
  const redone = (o.specs ?? []).map((r) => {
    const found = doc.specs.find((s) => s.id === r.spec);
    if (!found) throw new Error(`epic ${work} has no spec ${r.spec}`);
    return { spec: found, from: r.from, note: r.note };
  });
  if (o.outcome === "redo") {
    if (redone.length === 0) throw new Error("a redo of the epic names the specs to redo (specs)");
    for (const r of redone) {
      const phases = phasesOf(st, work, r.spec);
      const to =
        r.from ??
        REJECT_RESTART[modeOf(r.spec, st.derived.works[work]?.specs[r.spec.id]?.raisedToFull)];
      if (!phases.includes(to) || !r.note.trim())
        throw new Error(
          `spec ${r.spec.id}: a redo goes back to ${phases.join(", ")}, and says why`,
        );
    }
  }
  let resources: string[] = [];
  if (o.outcome === "needs-resource") {
    const place = await placeOf(ctx, doc.specs[0]?.component ?? "");
    const tree = await ensureWorktree(place.main, epicBranch(work), epicWorktreeName(work));
    resources = await checkNeeds(ctx, st, about, ACCEPT_PHASE, o, tree);
  }
  const outcome =
    o.outcome === "redo"
      ? { kind: "redo", from: ACCEPT_PHASE }
      : o.outcome === "needs-resource"
        ? { kind: "needs-resource", resources }
        : { kind: o.outcome };
  await appendEvent(ctx, "phase.finished", about, {
    phase: ACCEPT_PHASE,
    outcome,
    ...(o.note ? { note: o.note } : {}),
  });
  let message: string | undefined;
  if (o.outcome === "blocked")
    message = await openBlocked(
      ctx,
      about,
      `${work}-accept`,
      `The accept phase of ${work} is blocked: ${o.note}`,
    );
  for (const r of redone) {
    const now = await loadState(ctx, { ingest: false });
    await sendBack(ctx, now, work, r.spec, r.from, r.note, ACCEPT_PHASE);
  }
  const after = await loadState(ctx, { ingest: false });
  await releaseEnvironments(ctx, after.derived, about);
  // Done stays with this session: it opens G3 next. The others give the right up.
  if (o.outcome === "blocked" || o.outcome === "redo")
    await release(ctx, after, epicRight(work), o.outcome);
  return {
    work,
    phase: ACCEPT_PHASE,
    outcome: outcome.kind,
    ...(message ? { message } : {}),
    next: describeEpicPlan(planEpic(after, work, doc)),
  };
}

/**
 * `run sync <work>[/<spec>]`: finishes taking in a base that stopped on conflicts (the files
 * are resolved and staged: commits and pushes), or says which files still conflict. With
 * `blocked` the merge is given up instead and a blocking message says why: the conflict is
 * about behavior, which is a person's to settle.
 */
export async function runSync(
  ctx: Ctx,
  work: string,
  specId: string | undefined,
  opts: { blocked?: string | undefined },
) {
  const st = await loadState(ctx, { ingest: false });
  const doc = st.docs.get(work);
  const w = st.derived.works[work];
  const catalog = w?.kind === "catalog";
  if (!w || (!doc && !catalog)) throw new Error(`there is no epic or catalog ${work}`);
  if (catalog && specId) throw new Error(`a catalog has no spec: \`run sync ${work}\``);
  const about: About = specId ? specAbout(work, specId) : { kind: "work", id: work };
  const right = specId ? specRight(work, specId) : epicRight(work);
  const trees: {
    place: Place;
    branch: string;
    name: string;
    from: { name: string; ref: string };
  }[] = [];
  if (catalog || !doc) {
    const place = await placeOf(ctx, w.component);
    const base = await fetchDefaultBranch(rootOfPlace(ctx, place));
    trees.push({
      place,
      branch: catalogBranch(work),
      name: catalogWorktreeName(work),
      from: { name: base.name, ref: base.ref },
    });
  } else if (specId) {
    const { spec } = specOf(st, work, specId);
    const place = await placeOf(ctx, spec.component);
    trees.push({
      place,
      branch: specBranch(work, specId),
      name: specWorktreeName(work, specId),
      from: await baseOfSpec(ctx, doc, work, place),
    });
  } else {
    const base = await fetchDefaultBranch(ctx.root);
    for (const place of await epicTrees(ctx, doc))
      trees.push({
        place,
        branch: epicBranch(work),
        name: epicWorktreeName(work),
        from: { name: base.name, ref: `refs/remotes/origin/${base.name}` },
      });
  }
  const results: {
    repo: string;
    result: TakeIn;
    worktree: string;
    from: string;
    overlap?: CatalogOverlap | undefined;
  }[] = [];
  for (const t of trees) {
    const worktree = await ensureWorktree(t.place.main, t.branch, t.name);
    if (opts.blocked) {
      await abortTakeIn(worktree);
      continue;
    }
    // What each side changed in the catalog, read while the merge is still open (or before it).
    const theirs = (await git(worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).catch(
      () => "",
    ))
      ? "MERGE_HEAD"
      : t.from.ref;
    const overlap = await overlapWith(ctx, worktree, "HEAD", theirs);
    results.push({
      repo: t.place.repo,
      result: await takeIn(worktree, t.branch, t.from),
      worktree,
      from: t.from.name,
      overlap,
    });
  }
  if (opts.blocked !== undefined) {
    if (!opts.blocked.trim()) throw new Error("a blocked sync says what blocks it (--blocked)");
    const id = `blocked-${work}${specId ? `-${specId}` : ""}-sync-${randomBytes(3).toString("hex")}`;
    await appendEvent(ctx, "message.opened", about, {
      id,
      messageKind: "blocked",
      text: `Taking in the base of ${work}${specId ? `/${specId}` : ""} conflicts in behavior: ${opts.blocked}`,
      blocking: true,
      options: [{ key: "fixed", label: "It is fixed in the world; run again" }],
    });
    await release(ctx, await loadState(ctx, { ingest: false }), right, "blocked");
    return { work, ...(specId ? { spec: specId } : {}), kind: "blocked", message: id };
  }
  const conflict = results.find((r) => r.result.kind === "conflict");
  if (conflict && conflict.result.kind === "conflict")
    return conflictResult(
      work,
      specId,
      {
        repo: conflict.repo,
        branch: trees[0]?.branch ?? "",
        worktree: conflict.worktree,
        from: conflict.from,
      },
      conflict.result.files,
    );
  // A spec or a catalog at its gate whose base is now taken in goes back to verify, like a base
  // taken in by `run next`; so does one past its tests when the catalog is involved, and an epic
  // whose default branch brought catalog changes goes back to its accept phase.
  let redo: string | undefined;
  let why = "the base moved while it waited at G2";
  const first = results[0];
  const touched = results.find((r) => r.result.kind === "merged" && r.overlap);
  if (specId && first?.result.kind === "merged") {
    const { spec } = specOf(st, work, specId);
    const plan = planSpec(st, work, spec);
    const to = BASE_MOVED_RESTART[modeOf(spec, w.specs[specId]?.raisedToFull)];
    if (plan.kind === "gate")
      redo = await sendBackBaseMoved(ctx, about, to, first.worktree, first.from, {
        overlap: first.overlap,
      });
    else if (first.overlap && pastTests(plan, to)) {
      redo = await sendBackBaseMoved(ctx, about, to, first.worktree, first.from, {
        overlap: first.overlap,
        where: "before a phase",
      });
      why = "the base brought catalog changes after the spec's tests ran";
    }
  } else if (catalog && first?.result.kind === "merged") {
    const plan = planCatalog(st, work);
    const to = BASE_MOVED_RESTART.catalog;
    if (plan.kind === "gate" || (first.overlap && pastTests(plan, to)))
      redo = await sendBackBaseMoved(ctx, about, to, first.worktree, first.from, {
        overlap: first.overlap,
        ...(plan.kind === "gate" ? {} : { where: "before a phase" }),
      });
  } else if (!specId && doc && touched) {
    const plan = planEpic(st, work, doc);
    if (plan.kind === "g3" || plan.kind === "open-g3") {
      redo = await sendBackBaseMoved(ctx, about, ACCEPT_PHASE, touched.worktree, touched.from, {
        overlap: touched.overlap,
        where: "before G3",
      });
      why = "the default branch brought catalog changes before the release";
    }
  }
  return {
    work,
    ...(specId ? { spec: specId } : {}),
    kind: "synced",
    taken: results.filter((r) => r.result.kind === "merged").map((r) => r.repo),
    ...(redo === undefined ? {} : { redo, why }),
  };
}

/** The phases a spec runs: by its mode. */
function phasesOf(st: State, work: string, spec: EpicSpec): readonly string[] {
  return PHASES[modeOf(spec, st.derived.works[work]?.specs[spec.id]?.raisedToFull)];
}

/**
 * Sends a spec that passed G2 back to a phase: the open G3 changes are closed (their round is
 * over), and the spec's next G2 is a new round; G3 opens again once every spec is through.
 */
async function sendBack(
  ctx: Ctx,
  st: State,
  work: string,
  spec: EpicSpec,
  from: string | undefined,
  reason: string | undefined,
  by: string,
): Promise<string> {
  const phases = phasesOf(st, work, spec);
  const mode = modeOf(spec, st.derived.works[work]?.specs[spec.id]?.raisedToFull);
  const to = from ?? REJECT_RESTART[mode];
  if (!phases.includes(to)) throw new Error(`a redo goes back to ${phases.join(", ")}, not ${to}`);
  if (!reason?.trim()) throw new Error("a redo says why");
  if (st.derived.running[`spec:${work}/${spec.id}`])
    throw new Error(`a phase of spec ${spec.id} is running: record its outcome first`);
  const own: About = { kind: "work", id: work };
  for (const c of Object.values(st.derived.changes))
    if (aboutKey(c.about) === aboutKey(own) && c.gate === "G3" && c.status === "open")
      await appendEvent(ctx, "change.closed", own, { change: c.change });
  await appendEvent(ctx, "phase.finished", specAbout(work, spec.id), {
    phase: by,
    outcome: { kind: "redo", from: to },
    note: reason,
  });
  return to;
}

/**
 * `run redo <work>/<spec>`: sends a spec that passed G2 back to a phase, when the epic's G3 was
 * refused and its reason names the spec.
 */
export async function runRedo(
  ctx: Ctx,
  work: string,
  specId: string,
  opts: { from?: string | undefined; reason?: string | undefined },
) {
  const st = await loadState(ctx);
  const { doc, spec } = specOf(st, work, specId);
  const plan = planEpic(st, work, doc);
  if (plan.kind !== "g3-refused" && plan.kind !== "g3")
    throw new Error(`epic ${work} has no G3 to redo a spec for`);
  if (!opts.reason?.trim()) throw new Error("a redo says why (--reason)");
  const from = await sendBack(ctx, st, work, spec, opts.from, opts.reason, "release");
  return { work, spec: specId, from };
}

// --- run record -----------------------------------------------------------

export const PhaseOutcome = z.strictObject({
  outcome: z.enum(["done", "redo", "blocked", "needs-resource"]),
  /** For a redo: the phase to go back to. */
  from: z.string().optional(),
  /** What happened; for blocked, what a person has to fix. */
  note: z.string().optional(),
  /** For needs-resource: the environments (an id, or `pool:<name>`) the checks need. */
  resources: z.array(z.string().min(1)).optional(),
  /** For done: later phases that do not apply here, and are passed over. */
  skip: z.array(z.string().min(1)).optional(),
  /**
   * For a catalog's phase, done: behavior met that was not decided beforehand and looks wrong. It
   * is left out of the catalog, and an epic is opened to check it (it stops at G1).
   */
  findings: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "kebab-case"),
        title: z.string().min(1),
        observed: z.string().min(1),
        expected: z.string().min(1),
        verify: z.string().min(1),
      }),
    )
    .optional(),
  /** For the epic's accept phase, a redo: the specs to send back, and from where. */
  specs: z
    .array(
      z.strictObject({ spec: z.string().min(1), from: z.string().optional(), note: z.string() }),
    )
    .optional(),
});
export type PhaseOutcome = z.infer<typeof PhaseOutcome>;

export function parseOutcome(raw: unknown): PhaseOutcome {
  const parsed = PhaseOutcome.safeParse(raw);
  if (!parsed.success) throw new Error(`not a phase outcome:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** What a phase may say about the environments it needs: only a phase that can, and only real ones. */
async function checkNeeds(
  ctx: Ctx,
  st: State,
  about: About,
  phase: string,
  o: PhaseOutcome,
  root: string,
): Promise<string[]> {
  if (!LOCKING_PHASES.includes(phase) && phase !== ACCEPT_PHASE)
    throw new Error(`phase ${phase} takes no shared environment`);
  if (!o.resources || o.resources.length === 0)
    throw new Error("needs-resource names the environments (resources)");
  if (requestsOf(st.derived, about).length > 0)
    throw new Error("the environments are held already: run the checks and record the result");
  const unknown = unknownNeeds((await profileOf(ctx, root)).profile, o.resources);
  if (unknown.length > 0)
    throw new Error(
      `resources: ${unknown.join(", ")} is neither an environment nor a pool of shared environments in ${E2E_PROFILE}`,
    );
  return o.resources;
}

/** The blocking message a blocked phase leaves: its answer is a fix in the world. */
export async function openBlocked(
  ctx: Ctx,
  about: About,
  label: string,
  text: string,
): Promise<string> {
  const id = `blocked-${label}-${randomBytes(3).toString("hex")}`;
  await appendEvent(ctx, "message.opened", about, {
    id,
    messageKind: "blocked",
    text,
    blocking: true,
    options: [{ key: "fixed", label: "It is fixed in the world; run again" }],
  });
  return id;
}

export async function runRecord(ctx: Ctx, work: string, specId: string, raw: unknown) {
  const o = parseOutcome(raw);
  const st = await loadState(ctx, { ingest: false });
  const { spec } = specOf(st, work, specId);
  const about = specAbout(work, specId);
  const running = st.derived.running[`spec:${work}/${specId}`];
  if (!running) throw new Error(`no phase of ${work}/${specId} is running: ask \`run next\` first`);
  if (running.session !== ctx.session)
    throw new Error(`the running phase belongs to session ${running.session}, not ${ctx.session}`);
  const phase = running.phase;
  const phases = phasesOf(st, work, spec);
  const at = phases.indexOf(phase);
  if (o.outcome === "redo") {
    const from = o.from === undefined ? -1 : phases.indexOf(o.from);
    if (from < 0 || from > at)
      throw new Error(
        `a redo goes back to ${phases.slice(0, at + 1).join(", ")}, not ${o.from ?? "nothing"}`,
      );
  }
  if (o.outcome === "blocked" && !o.note?.trim())
    throw new Error("a blocked phase says what blocks it (note)");
  if (o.findings) throw new Error("only a catalog's phase gives findings");
  for (const s of o.skip ?? []) {
    if (o.outcome !== "done") throw new Error("only a finished phase says what does not apply");
    if (!SKIPPABLE.includes(s) || phases.indexOf(s) <= at)
      throw new Error(`${s} cannot be skipped from ${phase} (${SKIPPABLE.join(", ")}, after it)`);
  }
  let head: string | undefined;
  if (o.outcome === "done" || o.outcome === "redo") {
    const main = (await placeOf(ctx, spec.component)).main;
    await assertPushed(main, specBranch(work, specId));
    if (o.outcome === "done") head = await checkRecorded(ctx, st, work, spec, phase, phases, main);
  }
  let resources: string[] = [];
  if (o.outcome === "needs-resource") {
    const place = await placeOf(ctx, spec.component);
    const tree = await ensureWorktree(
      place.main,
      specBranch(work, specId),
      specWorktreeName(work, specId),
    );
    resources = await checkNeeds(ctx, st, about, phase, o, tree);
  }
  const outcome =
    o.outcome === "redo"
      ? { kind: "redo", from: o.from }
      : o.outcome === "needs-resource"
        ? { kind: "needs-resource", resources }
        : { kind: o.outcome };
  await appendEvent(ctx, "phase.finished", about, {
    phase,
    outcome,
    ...(o.note ? { note: o.note } : {}),
    ...(head ? { head } : {}),
  });
  if (o.skip && o.skip.length > 0)
    await appendEvent(ctx, "phase.finished", about, {
      phase,
      outcome: { kind: "skipped", phases: o.skip },
    });
  let blockedMessage: string | undefined;
  if (o.outcome === "blocked")
    blockedMessage = await openBlocked(
      ctx,
      about,
      `${work}-${specId}-${phase}`,
      `Phase ${phase} of ${work}/${specId} is blocked: ${o.note}`,
    );
  const after = await loadState(ctx, { ingest: false });
  // The phase is recorded, whatever it said: its environments are free for the next in line.
  await releaseEnvironments(ctx, after.derived, about);
  if (o.outcome === "blocked") await release(ctx, after, specRight(work, specId), "blocked");
  const next = planSpec(after, work, specOf(after, work, specId).spec);
  return {
    work,
    spec: specId,
    phase,
    outcome: outcome.kind,
    ...(blockedMessage ? { message: blockedMessage } : {}),
    next: next.kind === "phase" ? { kind: "phase", phase: next.phase } : describePlan(next),
  };
}

/**
 * The checks of a finished phase's work (docs/model.md, "Checks on recorded work"): from the phase
 * that writes the note for people on, its `## How to try` is fit to show; after a full spec's
 * acceptance phase, the tests it wrote blind are kept, or listed in the implementation note with why.
 * Returns the commit the work stands at, which the log keeps.
 */
async function checkRecorded(
  ctx: Ctx,
  st: State,
  work: string,
  spec: EpicSpec,
  phase: string,
  phases: readonly string[],
  main: string,
): Promise<string | undefined> {
  const tree = await existingWorktree(main, specBranch(work, spec.id));
  if (!tree) return undefined;
  const head = await git(tree, ["rev-parse", "HEAD"]);
  const paths = await pathsAt(ctx.root);
  const at = phases.indexOf(phase);
  const problems: string[] = [];
  const writer = phases.includes("note") ? "note" : "impl";
  if (at >= phases.indexOf(writer)) {
    const file = noteFile(paths, work, spec);
    const ids = [work, ...(st.docs.get(work)?.specs.map((s) => s.id) ?? [])];
    const found = howToTryProblems(await readIn(tree, file), ids);
    if (found.length > 0) problems.push(`${file}: ${found.join("; ")}`);
  }
  const range = phases.includes("acceptance")
    ? at > phases.indexOf("acceptance")
      ? acceptanceRange(st.plain, specAbout(work, spec.id))
      : undefined
    : undefined;
  if (range) {
    const own = `${specDir(paths, work, spec.id)}/`;
    const epicDir = `${paths.epics}/${work}/`;
    const changed = await acceptanceChanges(tree, range, head, (p) => p.startsWith(epicDir));
    const impl = `${own}notes/impl.md`;
    const unlisted = unlistedChanges(changed, await readIn(tree, impl));
    if (unlisted.length > 0)
      problems.push(
        `the acceptance tests written blind changed after they were written (${unlisted.join(", ")}): put them back, or, only when a test is wrong (never when a goal is inconvenient), list each file under \`## ${ACCEPTANCE_CHANGED}\` in ${impl} with why`,
      );
  }
  if (problems.length > 0)
    throw new Error(
      `${problems.join(". ")}. Fix it, commit and push, then record the outcome again`,
    );
  return head;
}

/** The commits the latest finished acceptance phase of a spec ran between, when the log has them. */
function acceptanceRange(events: Event[], about: About): { from: string; to: string } | undefined {
  const key = aboutKey(about);
  let from: string | undefined;
  let range: { from: string; to: string } | undefined;
  for (const e of events) {
    if (aboutKey(e.about) !== key) continue;
    if (e.kind === "phase.started" && e.phase === "acceptance") from = e.head;
    else if (
      e.kind === "phase.finished" &&
      e.phase === "acceptance" &&
      e.outcome.kind === "done" &&
      from &&
      e.head
    )
      range = { from, to: e.head };
  }
  return range;
}

/** A file in a worktree, or undefined when it is not there. */
async function readIn(tree: string, file: string): Promise<string | undefined> {
  try {
    return await readFile(join(tree, file), "utf8");
  } catch {
    return undefined;
  }
}

// --- run finish -----------------------------------------------------------

/**
 * Tidying up once the work has moved on: the epic's own worktree and branch in every repository
 * once G1 passed (with several specs, only once the epic is released: its branch is where they
 * merge), and each done spec's. A stopped work leaves nothing behind: every worktree and local
 * branch it had goes, and the right to run its specs is released. The remote branches are the
 * host's to delete when it merges.
 */
export async function runFinish(ctx: Ctx, work: string, opts: { dryRun?: boolean } = {}) {
  const st = await loadState(ctx);
  const w = st.derived.works[work];
  if (!w) throw new Error(`there is no work ${work}`);
  const doc = st.docs.get(work);
  const stopped = w.state === "stopped";
  const ended = stopped || w.state === "done";
  const places = doc ? await epicTrees(ctx, doc) : [await placeOf(ctx, w.component)];
  const targets: { main: string; branch: string }[] = [];
  const removed: string[] = [];
  // A catalog, or a spec that changed a catalog, held it until its work ended: free it now.
  if (ended && !opts.dryRun && catalogsLeft(st.derived, work))
    await releaseCatalogs(
      ctx,
      st.derived,
      work,
      `the work ${w.state === "done" ? "is done" : "was stopped"}`,
    );
  if (w.kind === "catalog") {
    if (ended) targets.push({ main: places[0]?.main ?? ctx.main, branch: catalogBranch(work) });
  } else {
    const epicKept = doc !== undefined && hasEpicBranch(doc) && w.state !== "done" && !stopped;
    if ((w.state !== "before-g1" || stopped) && !epicKept)
      for (const p of places) targets.push({ main: p.main, branch: epicBranch(work) });
    for (const s of Object.values(w.specs)) {
      // A dropped spec's branch and worktree go whenever the work is tidied.
      if (s.state !== "done" && !s.dropped && !stopped) continue;
      const spec = doc?.specs.find((x) => x.id === s.id);
      // The revised epic no longer says where a dropped spec worked: every repository of the epic is looked in.
      if (s.dropped && !spec)
        for (const p of places) targets.push({ main: p.main, branch: specBranch(work, s.id) });
      else {
        const main = spec ? (await placeOf(ctx, spec.component)).main : ctx.main;
        targets.push({ main, branch: specBranch(work, s.id) });
      }
    }
  }
  if (stopped && !opts.dryRun) {
    for (const s of Object.keys(w.specs)) {
      const held = st.derived.locks[runResource(work, s)];
      for (const r of held ? [held.holder, ...held.waiting] : [])
        await appendEvent(ctx, "lock.released", specAbout(work, s), {
          request: r.id,
          reason: "the work was stopped",
        });
    }
    for (const r of Object.values(st.derived.requests))
      if (
        !r.released &&
        isEnvResource(r.resource) &&
        (r.about.kind === "spec" || r.about.kind === "work") &&
        (r.about.kind === "spec" ? r.about.work : r.about.id) === work
      )
        await appendEvent(ctx, "lock.released", r.about, {
          request: r.id,
          reason: "the work was stopped",
        });
    const own = st.derived.locks[epicRunResource(work)];
    for (const r of own ? [own.holder, ...own.waiting] : [])
      await appendEvent(
        ctx,
        "lock.released",
        { kind: "work", id: work },
        {
          request: r.id,
          reason: "the work was stopped",
        },
      );
  }
  const left: string[] = [];
  for (const t of targets) {
    if (opts.dryRun) {
      if (await treeLeft(t.main, t.branch)) left.push(t.branch);
    } else removed.push(...(await removeTree(t.main, t.branch)));
  }
  // What the host does not delete by itself stays on origin: a person may delete it there.
  const remote: string[] = [];
  if (ended)
    for (const t of targets) {
      const found = await git(t.main, ["ls-remote", "--heads", "origin", `refs/heads/${t.branch}`])
        .then((out) => out.trim() !== "")
        .catch(() => false);
      if (found && !remote.includes(t.branch)) remote.push(t.branch);
    }
  return {
    work,
    state: w.state,
    removed,
    ...(opts.dryRun ? { left } : {}),
    ...(remote.length > 0
      ? {
          remoteBranches: remote,
          hint: `these branches remain on origin and can be deleted on the host: ${remote.join(", ")}`,
        }
      : {}),
  };
}

export { epicWorktreeName };
