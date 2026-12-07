import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { pathsAt } from "../config.js";
import { appendEvent, type Ctx } from "./ctx.js";
import type { OpenMessage, Request } from "./derive.js";
import type { EpicDoc, EpicSpec } from "./epic-doc.js";
import { openGate } from "./gates.js";
import { fetchDefaultBranch } from "./merges.js";
import {
  epicBranch,
  epicDocPath,
  epicWorktreeName,
  runResource,
  specBranch,
  specDir,
  specWorktreeName,
} from "./names.js";
import { LIGHT_PHASES, LIGHT_SKILL } from "./phases.js";
import { type Plan, planSpec, specAbout } from "./plan.js";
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

/** Requests the right to run and waits for it; gives the request up when it did not come in time. */
async function acquire(
  ctx: Ctx,
  st: State,
  spec: ReturnType<typeof specAbout>,
  opts: LockOptions,
): Promise<{ held: true } | { held: false; holder?: Request }> {
  const resource = runResource(spec.work, spec.spec);
  let id = ownRequests(st, ctx, resource)[0]?.id;
  if (!id) {
    id = `run-${ctx.session}-${randomBytes(3).toString("hex")}`;
    await appendEvent(ctx, "lock.requested", spec, { id, resource });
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
  await appendEvent(ctx, "lock.released", spec, { request: id, reason: "gave up waiting" });
  const holder = result.derived.locks[resource]?.holder;
  return holder ? { held: false, holder } : { held: false };
}

async function release(ctx: Ctx, st: State, spec: ReturnType<typeof specAbout>, reason?: string) {
  for (const r of ownRequests(st, ctx, runResource(spec.work, spec.spec)))
    await appendEvent(ctx, "lock.released", spec, {
      request: r.id,
      ...(reason ? { reason } : {}),
    });
}

/**
 * `run release`: the lock is released by whoever holds it, when the run ends
 * some way `run next` does not see. A person releasing someone else's gives a
 * reason, which is kept in the log.
 */
export async function runRelease(
  ctx: Ctx,
  work: string,
  specId: string,
  opts: { reason?: string | undefined; session?: string | undefined },
): Promise<{ released: string[] }> {
  const st = await loadState(ctx, { ingest: false });
  specOf(st, work, specId);
  const about = specAbout(work, specId);
  const resource = runResource(work, specId);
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
    case "blocked":
      return { kind: "waiting", reason: "blocked", messages: plan.messages.map(message) };
    case "gate":
      return { kind: "waiting", reason: "gate", gate: plan.gate.gate, message: message(plan.gate) };
    case "open-gate":
    case "phase":
      return { kind: "run" };
  }
}

/** The session level: each spec of the epic and what it needs, nothing finer. */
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
  const kind = w.state === "done" ? "done" : runnable.length > 0 ? "run" : "waiting";
  return {
    work,
    state: w.state,
    kind,
    runnable,
    specs,
    ...(open.length > 0 ? { unanswered: open } : {}),
  };
}

export interface PhaseGiven {
  epic: { id: string; title: string; path: string };
  spec: EpicSpec;
  /** The base the spec's change is made against. */
  base: string;
  branch: string;
  worktree: string;
  /** Where the design note is, relative to the worktree. */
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

/** The spec level: takes the right to run, then starts the next phase or opens the gate. */
export async function runNextSpec(ctx: Ctx, work: string, specId: string, lock: LockOptions) {
  let st = await loadState(ctx);
  let { doc, spec } = specOf(st, work, specId);
  const about = specAbout(work, specId);
  let plan = planSpec(st, work, spec);
  if (plan.kind !== "phase" && plan.kind !== "open-gate") {
    await release(ctx, st, about);
    return {
      work,
      spec: specId,
      ...describePlan(plan),
      ...(plan.kind === "gate" ? { unanswered: unanswered(st, work) } : {}),
    };
  }
  const taken = await acquire(ctx, st, about, lock);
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

  if (plan.kind === "open-gate") {
    const opened = await openGate(ctx, st.derived, {
      about,
      gate: "G2",
      branch: specBranch(work, specId),
      what: `accept spec ${specId} of epic ${work}: ${doc.title}${doc.specs.length === 1 ? " (merging it releases the epic)" : ""}`,
    });
    await release(ctx, await loadState(ctx, { ingest: false }), about);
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
  if (plan.kind !== "phase") {
    await release(ctx, st, about);
    return {
      work,
      spec: specId,
      ...describePlan(plan),
      ...(plan.kind === "gate" ? { unanswered: unanswered(st, work) } : {}),
    };
  }

  const paths = await pathsAt(ctx.root);
  const branch = specBranch(work, specId);
  const worktree = await ensureWorktree(ctx, branch, specWorktreeName(work, specId));
  await appendEvent(ctx, "phase.started", about, { phase: plan.phase, session: ctx.session });
  const given: PhaseGiven = {
    epic: { id: work, title: doc.title, path: epicDocPath(paths, work) },
    spec,
    base: (await fetchDefaultBranch(ctx.root)).name,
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
  if (o.outcome === "blocked") await release(ctx, after, about, "blocked");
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
 * Tidying up once the work has moved on: the epic's own worktree and branch
 * once G1 passed, and each done spec's. A stopped work leaves nothing behind:
 * every worktree and local branch it had goes, and the right to run its specs
 * is released. The remote branches are the host's to delete when it merges.
 */
export async function runFinish(ctx: Ctx, work: string, opts: { dryRun?: boolean } = {}) {
  const st = await loadState(ctx);
  const w = st.derived.works[work];
  if (!w) throw new Error(`there is no work ${work}`);
  const targets: string[] = [];
  const stopped = w.state === "stopped";
  if (w.state !== "before-g1" || stopped) targets.push(epicBranch(work));
  for (const s of Object.values(w.specs))
    if (s.state === "done" || stopped) targets.push(specBranch(work, s.id));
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
  }
  const left: string[] = [];
  for (const branch of targets) {
    if (opts.dryRun) {
      if (await treeLeft(ctx, branch)) left.push(branch);
    } else removed.push(...(await removeTree(ctx, branch)));
  }
  return { work, state: w.state, removed, ...(opts.dryRun ? { left } : {}) };
}

export { epicWorktreeName };
