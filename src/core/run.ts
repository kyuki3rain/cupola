import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { pathsAt } from "../config.js";
import { abortTakeIn, ensureEpicBranch, type TakeIn, takeIn } from "./branches.js";
import { appendEvent, type Ctx } from "./ctx.js";
import type { OpenMessage, Request } from "./derive.js";
import { type EpicDoc, type EpicSpec, hasEpicBranch } from "./epic-doc.js";
import { type About, aboutKey } from "./events.js";
import { openGate } from "./gates.js";
import { fetchDefaultBranch, pushedBranch } from "./merges.js";
import {
  epicBranch,
  epicDocPath,
  epicRunResource,
  epicWorktreeName,
  runResource,
  specBranch,
  specDir,
  specWorktreeName,
} from "./names.js";
import { LIGHT_PHASES, LIGHT_SKILL, REJECT_RESTART } from "./phases.js";
import { type Place, placeOf, placesOfEpic, rootOfPlace } from "./places.js";
import { type EpicPlan, type Plan, planEpic, planSpec, specAbout } from "./plan.js";
import { loadState, type State } from "./state.js";
import { ensureWorktree, removeTree, treeLeft } from "./trees.js";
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

const who = (r: Request) => (r.by.kind === "person" ? r.by.id : r.by.session);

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
interface Right {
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
async function acquire(
  ctx: Ctx,
  st: State,
  right: Right,
  opts: LockOptions,
): Promise<{ held: true } | { held: false; holder?: Request }> {
  const { resource, about } = right;
  let id = ownRequests(st, ctx, resource)[0]?.id;
  if (!id) {
    id = `run-${ctx.session}-${randomBytes(3).toString("hex")}`;
    await appendEvent(ctx, "lock.requested", about, { id, resource });
  }
  const result = await waitUntil(
    ctx.log,
    { kind: "holds", request: id },
    {
      trusted: ctx.trusted,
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

async function release(ctx: Ctx, st: State, right: Right, reason?: string) {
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
  opts: { reason?: string | undefined; session?: string | undefined },
): Promise<{ released: string[] }> {
  const st = await loadState(ctx, { ingest: false });
  if (specId) specOf(st, work, specId);
  else if (!st.derived.works[work]) throw new Error(`there is no work ${work}`);
  const { about, resource } = specId ? specRight(work, specId) : epicRight(work);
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
    throw new Error("releasing the holder of the run takes a reason (--reason)");
  for (const r of requests)
    await appendEvent(ctx, "lock.released", about, {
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
function unanswered(st: State, work: string) {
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

/** A plan as a skill reads it. */
function describePlan(plan: Plan): { kind: string } & Record<string, unknown> {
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
    case "unsupported":
      return { kind: "unsupported", reason: plan.reason };
    case "depends":
      return { kind: "waiting", reason: "depends", on: plan.on };
    case "blocked":
      return { kind: "waiting", reason: "blocked", messages: plan.messages.map(message) };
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
    case "open-g3":
      return { kind: "run", step: "open-g3" };
    case "g3":
      return { kind: "waiting", reason: "gate", gate: "G3", message: message(plan.gate) };
    case "g3-refused":
      return { kind: "run", step: "redo", ...(plan.reason ? { reason: plan.reason } : {}) };
    case "no-go":
      return { kind: "waiting", reason: "no-go-follow-up", message: plan.message };
    case "blocked":
      return { kind: "waiting", reason: "blocked", messages: plan.messages.map(message) };
  }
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
      : runnable.length > 0 || (epic.kind === "run" && epic.step === "open-g3")
        ? "run"
        : "waiting";
  return {
    work,
    state: w.state,
    kind,
    runnable,
    specs,
    epic,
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
  /** Where the design note (or the runbook spec's note) is, relative to the worktree. */
  note: string;
  /** Where the phase writes its outcome (JSON), for the runner to record. */
  outcome: string;
  redoReason?: string;
}

/** Where a phase agent writes its outcome for the runner: outside the worktree, never committed. */
export function outcomePath(work: string, spec: string, phase: string): string {
  const dir = join(tmpdir(), "cupola-outcomes");
  mkdirSync(dir, { recursive: true });
  return join(dir, `${work}--${spec}--${phase}.json`);
}

/** What a branch that had to take in its base says when it could not: where, and what to do. */
function conflictResult(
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

/** The spec level: takes the right to run, then starts the next phase or opens the gate. */
export async function runNextSpec(ctx: Ctx, work: string, specId: string, lock: LockOptions) {
  let st = await loadState(ctx);
  let { doc, spec } = specOf(st, work, specId);
  const right = specRight(work, specId);
  const about = right.about as ReturnType<typeof specAbout>;
  let plan = planSpec(st, work, spec);
  if (plan.kind !== "phase" && plan.kind !== "open-gate") {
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
  if (plan.kind !== "phase" && plan.kind !== "open-gate") {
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
  if (hasEpicBranch(doc)) {
    const merged = await takeIn(worktree, branch, base);
    if (merged.kind === "conflict")
      return conflictResult(
        work,
        specId,
        { repo: place.repo, branch, worktree, from: base.name },
        merged.files,
      );
  }

  if (plan.kind === "open-gate") {
    const multi = hasEpicBranch(doc);
    const opened = await openGate(ctx, st.derived, {
      about,
      gate: "G2",
      targets: [{ repo: place.repo, root, branch, ...(multi ? { base: base.name } : {}) }],
      what: `accept spec ${specId} of epic ${work}: ${doc.title}${multi ? ` (merging it into ${base.name} takes it in; G3 releases the epic)` : " (merging it releases the epic)"}`,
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
  await appendEvent(ctx, "phase.started", about, { phase: plan.phase, session: ctx.session });
  const given: PhaseGiven = {
    epic: { id: work, title: doc.title, path: epicDocPath(paths, work) },
    spec,
    repo: place.repo,
    base: base.name,
    branch,
    worktree,
    note: `${specDir(paths, work, specId)}/note.md`,
    outcome: outcomePath(work, specId, plan.phase),
    ...(plan.redoReason === undefined ? {} : { redoReason: plan.redoReason }),
  };
  return {
    work,
    spec: specId,
    kind: "phase",
    phase: plan.phase,
    skill: LIGHT_SKILL,
    phases: LIGHT_PHASES,
    given,
  };
}

// --- the epic's own steps: G3, taking in the default branch, redoing a spec ----

const epicTrees = (ctx: Ctx, doc: EpicDoc) => placesOfEpic(ctx, doc.specs);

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
  if (plan.kind !== "open-g3") return { work, ...describeEpicPlan(plan) };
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
  if (plan.kind !== "open-g3") {
    await release(ctx, st, right);
    return { work, ...describeEpicPlan(plan) };
  }
  const targets = [];
  const base = await fetchDefaultBranch(ctx.root);
  for (const place of await epicTrees(ctx, doc)) {
    const branch = epicBranch(work);
    const root = rootOfPlace(ctx, place);
    await ensureEpicBranch(place.main, work);
    const worktree = await ensureWorktree(place.main, branch, epicWorktreeName(work));
    const merged = await takeIn(worktree, branch, { ref: `refs/remotes/origin/${base.name}` });
    if (merged.kind === "conflict")
      return conflictResult(
        work,
        undefined,
        { repo: place.repo, branch, worktree, from: base.name },
        merged.files,
      );
    // The hub's branch carries the document G1 merged: nothing to accept there once it is in.
    if ((await pushedBranch(root, branch))?.ahead) targets.push({ repo: place.repo, root, branch });
  }
  const opened = await openGate(ctx, st.derived, {
    about: right.about,
    gate: "G3",
    targets,
    what: `release epic ${work}: ${doc.title}`,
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
  if (!st.derived.works[work] || !doc) throw new Error(`there is no epic ${work}`);
  const about: About = specId ? specAbout(work, specId) : { kind: "work", id: work };
  const right = specId ? specRight(work, specId) : epicRight(work);
  const trees: {
    place: Place;
    branch: string;
    name: string;
    from: { name: string; ref: string };
  }[] = [];
  if (specId) {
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
  const results: { repo: string; result: TakeIn; worktree: string; from: string }[] = [];
  for (const t of trees) {
    const worktree = await ensureWorktree(t.place.main, t.branch, t.name);
    if (opts.blocked) {
      await abortTakeIn(worktree);
      continue;
    }
    results.push({
      repo: t.place.repo,
      result: await takeIn(worktree, t.branch, t.from),
      worktree,
      from: t.from.name,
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
  return {
    work,
    ...(specId ? { spec: specId } : {}),
    kind: "synced",
    taken: results.filter((r) => r.result.kind === "merged").map((r) => r.repo),
  };
}

/**
 * `run redo <work>/<spec>`: sends a spec that passed G2 back to a phase, when the epic's G3 was
 * refused and its reason names the spec. The open G3 changes are closed (their round is over), and
 * the spec's next G2 is a new round; G3 opens again once every spec is through.
 */
export async function runRedo(
  ctx: Ctx,
  work: string,
  specId: string,
  opts: { from?: string | undefined; reason?: string | undefined },
) {
  const st = await loadState(ctx);
  const { doc } = specOf(st, work, specId);
  const plan = planEpic(st, work, doc);
  if (plan.kind !== "g3-refused" && plan.kind !== "g3")
    throw new Error(`epic ${work} has no G3 to redo a spec for`);
  if (st.derived.running[`spec:${work}/${specId}`])
    throw new Error(`a phase of spec ${specId} is running: record its outcome first`);
  const from = opts.from ?? REJECT_RESTART;
  if (!(LIGHT_PHASES as readonly string[]).includes(from))
    throw new Error(`a redo goes back to ${LIGHT_PHASES.join(", ")}, not ${from}`);
  if (!opts.reason?.trim()) throw new Error("a redo says why (--reason)");
  const about = specAbout(work, specId);
  const own: About = { kind: "work", id: work };
  for (const c of Object.values(st.derived.changes))
    if (aboutKey(c.about) === aboutKey(own) && c.gate === "G3" && c.status === "open")
      await appendEvent(ctx, "change.closed", own, { change: c.change });
  await appendEvent(ctx, "phase.finished", about, {
    phase: "release",
    outcome: { kind: "redo", from },
    note: opts.reason,
  });
  return { work, spec: specId, from };
}

// --- run record -----------------------------------------------------------

export const PhaseOutcome = z.strictObject({
  outcome: z.enum(["done", "redo", "blocked"]),
  /** For a redo: the phase to go back to. */
  from: z.string().optional(),
  /** What happened; for blocked, what a person has to fix. */
  note: z.string().optional(),
});
export type PhaseOutcome = z.infer<typeof PhaseOutcome>;

export async function runRecord(ctx: Ctx, work: string, specId: string, raw: unknown) {
  const parsed = PhaseOutcome.safeParse(raw);
  if (!parsed.success) throw new Error(`not a phase outcome:\n${z.prettifyError(parsed.error)}`);
  const o = parsed.data;
  const st = await loadState(ctx, { ingest: false });
  specOf(st, work, specId);
  const about = specAbout(work, specId);
  const running = st.derived.running[`spec:${work}/${specId}`];
  if (!running) throw new Error(`no phase of ${work}/${specId} is running: ask \`run next\` first`);
  if (running.session !== ctx.session)
    throw new Error(`the running phase belongs to session ${running.session}, not ${ctx.session}`);
  const phase = running.phase;
  if (o.outcome === "redo") {
    const at = (LIGHT_PHASES as readonly string[]).indexOf(phase);
    const from = o.from === undefined ? -1 : (LIGHT_PHASES as readonly string[]).indexOf(o.from);
    if (from < 0 || from > at)
      throw new Error(
        `a redo goes back to ${LIGHT_PHASES.slice(0, at + 1).join(", ")}, not ${o.from ?? "nothing"}`,
      );
  }
  if (o.outcome === "blocked" && !o.note?.trim())
    throw new Error("a blocked phase says what blocks it (note)");
  const outcome = o.outcome === "redo" ? { kind: "redo", from: o.from } : { kind: o.outcome };
  await appendEvent(ctx, "phase.finished", about, {
    phase,
    outcome,
    ...(o.note ? { note: o.note } : {}),
  });
  let blockedMessage: string | undefined;
  if (o.outcome === "blocked") {
    blockedMessage = `blocked-${work}-${specId}-${phase}-${randomBytes(3).toString("hex")}`;
    await appendEvent(ctx, "message.opened", about, {
      id: blockedMessage,
      messageKind: "blocked",
      text: `Phase ${phase} of ${work}/${specId} is blocked: ${o.note}`,
      blocking: true,
      options: [{ key: "fixed", label: "It is fixed in the world; run again" }],
    });
  }
  const after = await loadState(ctx, { ingest: false });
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
  const places = doc ? await epicTrees(ctx, doc) : [await placeOf(ctx, w.component)];
  const targets: { main: string; branch: string }[] = [];
  const epicKept = doc !== undefined && hasEpicBranch(doc) && w.state !== "done" && !stopped;
  if ((w.state !== "before-g1" || stopped) && !epicKept)
    for (const p of places) targets.push({ main: p.main, branch: epicBranch(work) });
  for (const s of Object.values(w.specs)) {
    if (s.state !== "done" && !stopped) continue;
    const spec = doc?.specs.find((x) => x.id === s.id);
    const main = spec ? (await placeOf(ctx, spec.component)).main : ctx.main;
    targets.push({ main, branch: specBranch(work, s.id) });
  }
  const removed: string[] = [];
  if (stopped && !opts.dryRun) {
    for (const s of Object.keys(w.specs)) {
      const held = st.derived.locks[runResource(work, s)];
      for (const r of held ? [held.holder, ...held.waiting] : [])
        await appendEvent(ctx, "lock.released", specAbout(work, s), {
          request: r.id,
          reason: "the work was stopped",
        });
    }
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
  return { work, state: w.state, removed, ...(opts.dryRun ? { left } : {}) };
}

export { epicWorktreeName };
