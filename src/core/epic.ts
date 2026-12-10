import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig, pathsAt, resolveComponents } from "../config.js";
import { commitPaths, git } from "../git.js";
import { templateFile } from "../templates.js";
import { checkoutBehind } from "./behind.js";
import { takeInMessage } from "./branches.js";
import { appendEvent, type Ctx } from "./ctx.js";
import { liveSpecs } from "./derive.js";
import { assertSupported, goalOf, parseEpicDoc, specsWithoutGoal } from "./epic-doc.js";
import { aboutKey, type Event } from "./events.js";
import { openGate } from "./gates.js";
import { fetchDefaultBranch } from "./merges.js";
import { epicBranch, epicDocPath, epicWorktreeName } from "./names.js";
import { BASE_MOVED_RESTART, LIGHT_PHASES, modeOf } from "./phases.js";
import { hubPlace } from "./places.js";
import { specAbout } from "./plan.js";
import { deriveAfter, loadState } from "./state.js";
import { ensureWorktree, worktreePath } from "./trees.js";

/** A template of the package. */
function coreTemplate(name: string): string {
  return readFileSync(templateFile(name), "utf8");
}

export const epicTemplate = () => coreTemplate("epic");
/** What a spec delivered by operation writes: the runbook, which operations follow after the release. */
export const runbookTemplate = () => coreTemplate("runbook");

/** The components the project's configuration names; undefined when it has none to check against. */
export async function configuredComponents(root: string): Promise<string[] | undefined> {
  try {
    return resolveComponents(await loadConfig(root)).map((c) => c.name);
  } catch {
    return undefined;
  }
}

/** Writes the epic's document into its worktree, commits it, and pushes the branch. */
async function commitDoc(
  ctx: Ctx,
  id: string,
  text: string,
  message: string,
  opts: { catchUp?: boolean } = {},
): Promise<void> {
  const path = await ensureWorktree(ctx.main, epicBranch(id), epicWorktreeName(id));
  if (opts.catchUp) {
    // A rethought epic was merged once: its branch takes in the default branch first (a squash
    // merge left it without the branch's history), so that the revision can be merged again.
    const base = await fetchDefaultBranch(ctx.root);
    try {
      await git(path, ["merge", "--quiet", "-m", takeInMessage(base.ref), base.ref]);
    } catch (error) {
      await git(path, ["merge", "--abort"]).catch(() => undefined);
      throw new Error(
        `the epic's branch could not take in ${base.name}: ${(error as Error).message.split("\n")[0]}`,
      );
    }
  }
  const file = epicDocPath(await pathsAt(ctx.root), id);
  mkdirSync(dirname(join(path, file)), { recursive: true });
  writeFileSync(join(path, file), text.endsWith("\n") ? text : `${text}\n`);
  const { pushed } = await commitPaths(path, epicBranch(id), [file], message);
  if (!pushed) throw new Error("there is no origin to push the epic's branch to");
}

/**
 * `epic new`: the epic's document on its own branch, `work.created`, and G1
 * opened (a gate message and the change that is the branch). The AI that
 * wrote it is done; a person answers by merging.
 */
export async function epicNew(
  ctx: Ctx,
  id: string,
  text: string,
  from: string,
): Promise<{
  work: string;
  branch: string;
  worktree: string;
  gate: string;
  change: string;
  /** What the author should know and nothing refused: a spec without a goal, a checkout that is behind. */
  warnings: string[];
}> {
  const doc = parseEpicDoc(text);
  if (doc.id !== id) throw new Error(`the document is epic ${doc.id}, not ${id}`);
  assertSupported(doc);
  const known = await configuredComponents(ctx.root);
  for (const s of doc.specs)
    if (known && !known.includes(s.component))
      throw new Error(
        `spec ${s.id}: ${s.component} is not a configured component (${known.join(", ")})`,
      );
  const [warnings, st] = await Promise.all([
    epicWarnings(ctx, doc),
    loadState(ctx, { ingest: false }),
  ]);
  if (st.derived.works[id])
    throw new Error(`the work ${id} exists: revise it with \`epic revise\``);

  ctx.io.err("pushing the epic branch…");
  await commitDoc(ctx, id, text, `epic ${id}: ${doc.title}`);
  const component = doc.specs[0]?.component ?? "";
  const created = await appendEvent(
    ctx,
    "work.created",
    { kind: "work", id },
    {
      work: id,
      workKind: "epic",
      component,
      from,
      cases: [],
    },
  );
  // What was just appended is all that changed: nothing is read from origin again to know it.
  const fresh = deriveAfter(ctx, st, [created], [[id, doc]]);
  ctx.io.err("opening the start gate…");
  const gate = await openGate(ctx, fresh, {
    about: { kind: "work", id },
    gate: "G1",
    targets: [{ repo: (await hubPlace(ctx)).repo, root: ctx.root, branch: epicBranch(id) }],
    what: `accept epic ${id}: ${doc.title}`,
    details: [plannedAs(doc)],
  });
  return {
    work: id,
    branch: gate.branch,
    worktree: worktreePath(ctx.main, epicWorktreeName(id)),
    gate: gate.message,
    change: gate.change,
    warnings,
  };
}

/**
 * What G1 says of how each spec is planned, in plain words: a person who starts the epic sees what
 * kind of work each spec will get, not the names of the modes.
 */
export function plannedAs(doc: ReturnType<typeof parseEpicDoc>): string {
  return `Planned as: ${doc.specs.map((s) => `${goalOf(doc, s)}: ${s.mode === "full" ? "full design path" : "quick path"}`).join("; ")}.`;
}

/** The plan in one plain line: the title, and each spec with what the user gets from it. */
export function planLine(doc: ReturnType<typeof parseEpicDoc>): string {
  return `Plan: ${doc.title}; specs: ${doc.specs.map((s) => (s.goal ? `${s.id} (${s.goal})` : s.id)).join("; ")}.`;
}

/** What is worth telling the author of an epic, none of it a reason to refuse it. */
async function epicWarnings(ctx: Ctx, doc: ReturnType<typeof parseEpicDoc>): Promise<string[]> {
  const out = specsWithoutGoal(doc).map(
    (s) => `spec ${s} has no goal: say in one line what the user gets from it (gate texts show it)`,
  );
  const behind = await checkoutBehind(ctx.root);
  if (behind) out.push(behind);
  return out;
}

/** What a rethink does with a spec of the epic as it was (docs/model.md, "The hold question"). */
export const SPEC_DECISIONS = ["keep", "redo", "drop"] as const;
export type SpecDecision = (typeof SPEC_DECISIONS)[number];

/** `api=redo,ui=keep`: a decision for each spec. */
export function parseDecisions(text: string | undefined): Record<string, SpecDecision> {
  const out: Record<string, SpecDecision> = {};
  for (const part of (text ?? "").split(",").filter((p) => p.trim() !== "")) {
    const [spec, decision, extra] = part.split("=").map((s) => s.trim());
    if (
      !spec ||
      extra !== undefined ||
      !(SPEC_DECISIONS as readonly (string | undefined)[]).includes(decision)
    )
      throw new Error(`${part} is <spec>=${SPEC_DECISIONS.join("|")}`);
    out[spec] = decision as SpecDecision;
  }
  return out;
}

/**
 * `epic revise`: the epic is still a draft (before G1), so the AI rewrites
 * it. The branch gets a new commit; when the last G1 was answered No-Go, a
 * new round of the gate opens. While it is still open, the change is the
 * branch and carries the new commit by itself.
 *
 * After a rethink the epic has been through G1 before, so each spec it had
 * gets a decision. `keep`: what it did stays, and it resumes once G1 is passed
 * again. `redo`: its phases start over, and the gate it had open is moot. `drop`:
 * the spec ends (`spec.dropped`): its open change is closed, its gate is moot, and the
 * revised epic must not list it. A spec already accepted cannot be dropped (its work is
 * in the epic's branch): redo it instead. The gates follow the revised document: with one
 * spec its G2 is the release, with several G3 is. When the revision changes which of the two
 * applies, a kept spec at its gate is sent back to verify so that its change is opened again
 * against the right base; an accepted spec that would be left on the epic's branch with no
 * G3 cannot be kept (docs/model.md, "Rethink").
 */
export async function epicRevise(
  ctx: Ctx,
  id: string,
  text: string,
  decisions: Record<string, SpecDecision> = {},
  opts: {
    /** What changed since the refusal, in plain words: the reopened gate shows it. */
    note?: string | undefined;
  } = {},
): Promise<{
  work: string;
  branch: string;
  reopened: boolean;
  gate?: string;
  warnings: string[];
}> {
  const doc = parseEpicDoc(text);
  if (doc.id !== id) throw new Error(`the document is epic ${doc.id}, not ${id}`);
  assertSupported(doc);
  const warnings = specsWithoutGoal(doc).map(
    (s) => `spec ${s} has no goal: say in one line what the user gets from it (gate texts show it)`,
  );
  ctx.io.err("reading the project's state…");
  const st = await loadState(ctx, { ingest: true });
  const w = st.derived.works[id];
  if (w?.kind !== "epic") throw new Error(`there is no epic ${id}: create it with \`epic new\``);
  if (w.state !== "before-g1")
    throw new Error(`epic ${id} is ${w.state}: only a draft before G1 is rewritten here`);
  const redo: string[] = [];
  const drop: string[] = [];
  const reopen: string[] = [];
  if (w.rethinking) {
    const had = liveSpecs(w).map((x) => x.id);
    for (const spec of Object.keys(decisions))
      if (!had.includes(spec)) throw new Error(`epic ${id} had no spec ${spec}`);
    for (const s of doc.specs)
      if (w.specs[s.id]?.dropped)
        throw new Error(`spec ${s.id} was dropped: a new spec takes another id`);
    const running = (spec: string, what: string) => {
      if (st.derived.running[`spec:${id}/${spec}`])
        throw new Error(
          `a phase of spec ${spec} is still running: record its outcome (\`run record\`) before ${what} the spec`,
        );
    };
    for (const spec of had) {
      const decision = decisions[spec];
      if (!decision)
        throw new Error(
          `epic ${id} was rethought: say what happens to spec ${spec} (--spec ${spec}=${SPEC_DECISIONS.join("|")})`,
        );
      const listed = doc.specs.some((s) => s.id === spec);
      if (decision === "drop") {
        if (w.specs[spec]?.state === "done")
          throw new Error(
            `spec ${spec} is accepted and its work is in the epic's branch: keep it, or redo it (a redo replaces what it did)`,
          );
        if (listed)
          throw new Error(`spec ${spec} is dropped but still in the revised epic: remove it`);
        running(spec, "dropping");
        drop.push(spec);
        continue;
      }
      if (!listed)
        throw new Error(
          `spec ${spec} is ${decision === "keep" ? "kept" : "redone"} but not in the revised epic`,
        );
      if (decision === "redo") {
        running(spec, "redoing");
        redo.push(spec);
      }
    }
    // The gates follow the revised document: one spec is its own release (G2), several have G3.
    if (doc.specs.length > 1 !== had.length > 1) {
      for (const spec of had) {
        if (decisions[spec] !== "keep") continue;
        if (w.specs[spec]?.state === "done")
          throw new Error(
            `spec ${spec} is accepted into the epic's branch, and the revised epic has ${doc.specs.length === 1 ? "one spec, so no G3 to release that branch" : "several specs, so its work must go through the epic's branch"}: redo it`,
          );
        reopen.push(spec);
      }
    }
  } else if (Object.keys(decisions).length > 0)
    throw new Error(`epic ${id} was not rethought: there is nothing to decide for its specs`);
  ctx.io.err("pushing the revised epic branch…");
  await commitDoc(ctx, id, text, `epic ${id}: revised`, { catchUp: w.rethinking === true });
  /** What this command appends: the state after it is derived from these, not read again. */
  const appended: Event[] = [];
  const append: typeof appendEvent = async (...a) => {
    const e = await appendEvent(...a);
    appended.push(e);
    return e;
  };
  const closeChanges = async (about: ReturnType<typeof specAbout>) => {
    for (const c of Object.values(st.derived.changes))
      if (aboutKey(c.about) === aboutKey(about) && c.status === "open")
        await append(ctx, "change.closed", about, { change: c.change });
  };
  for (const spec of redo) {
    const about = specAbout(id, spec);
    // The round of G2 it had is moot: its change is closed, and the next G2 is a new round.
    await closeChanges(about);
    await append(ctx, "phase.finished", about, {
      phase: "rethink",
      outcome: { kind: "redo", from: LIGHT_PHASES[0] },
      note: "the epic was rethought: this spec starts over",
    });
  }
  for (const spec of reopen) {
    const about = specAbout(id, spec);
    const atGate = Object.values(st.derived.changes).some(
      (c) => aboutKey(c.about) === aboutKey(about) && c.status === "open",
    );
    if (!atGate) continue;
    const mode = modeOf(
      doc.specs.find((s) => s.id === spec) ?? { mode: "light" },
      w.specs[spec]?.raisedToFull,
    );
    // Its change was made against the other base: it is closed, and verified and opened again against the right one.
    await closeChanges(about);
    await append(ctx, "phase.finished", about, {
      phase: "rethink",
      outcome: { kind: "redo", from: BASE_MOVED_RESTART[mode] },
      note: `the epic was rethought and now has ${doc.specs.length === 1 ? "one spec: its G2 is the release, into the default branch" : "several specs: G2 merges into the epic's branch"}; verify the spec as it is, then it is presented again`,
    });
  }
  for (const spec of drop) {
    const about = specAbout(id, spec);
    await closeChanges(about);
    for (const r of Object.values(st.derived.requests))
      if (!r.released && aboutKey(r.about) === aboutKey(about))
        await append(ctx, "lock.released", about, {
          request: r.id,
          reason: "the spec was dropped",
        });
    await append(ctx, "spec.dropped", about, {
      reason: "the epic was rethought: this spec is no longer part of it",
    });
  }
  const fresh = deriveAfter(ctx, st, appended, [[id, doc]]);
  const open = fresh.open.find(
    (m) =>
      m.messageKind === "gate" && m.gate === "G1" && m.about.kind === "work" && m.about.id === id,
  );
  if (open) return { work: id, branch: epicBranch(id), reopened: false, gate: open.id, warnings };
  ctx.io.err("opening the start gate again…");
  const gate = await openGate(ctx, fresh, {
    about: { kind: "work", id },
    gate: "G1",
    targets: [{ repo: (await hubPlace(ctx)).repo, root: ctx.root, branch: epicBranch(id) }],
    what: `accept epic ${id}: ${doc.title}`,
    details: [planLine(doc), plannedAs(doc)],
    ...(opts.note ? { changed: opts.note } : {}),
    ...(w.rethinking ? { rethought: true } : {}),
  });
  return { work: id, branch: gate.branch, reopened: true, gate: gate.message, warnings };
}
