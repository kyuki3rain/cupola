import { z } from "zod";
import { pathsAt } from "../config.js";
import { git } from "../git.js";
import type { Ctx } from "./ctx.js";
import type { OpenMessage, WorkState } from "./derive.js";
import { type EpicOperation, type EpicSpec, releaseOperations } from "./epic-doc.js";
import { fetchDefaultBranch } from "./merges.js";
import { placeOf, rootOfPlace } from "./places.js";
import { ADDED_STEP_ID, paramProblems, parseRunbook, type RunbookDoc } from "./runbook-doc.js";
import type { State } from "./state.js";

/**
 * An operation, as it is derived (docs/model.md, "operation"): it follows a released runbook with
 * the parameters it is given, passes no gate, and is walked through by a person who carries out
 * each step. What the log holds is `work.created`, the person's start, the steps recorded, and the
 * messages of a failure; everything here is derived from it and from the epics' documents.
 */

export type OperationStatus =
  | "waiting"
  | "ready"
  | "in-progress"
  | "blocked"
  | "held"
  | "done"
  | "stopped";

export interface RecordedStep {
  step: string;
  result: "ok" | "failed" | "stopped" | "undone";
  checks?: string[] | undefined;
  departure?: string | undefined;
  last?: boolean | undefined;
}

export interface OperationView {
  id: string;
  component: string;
  /** The runbook as it was given: a name or a path. */
  runbook: string;
  params: Record<string, string>;
  status: OperationStatus;
  /** The operation before it, in the order its epic's release created them, while that one is not done. */
  waitingFor?: string;
  /** A person started it, or a step was recorded: it is no longer ready. */
  started: boolean;
  recorded: RecordedStep[];
  /** Blocking messages open about it: a failure or a stop condition waits for a person. */
  blocking: OpenMessage[];
}

/** The runbook's name: its file name without the extension, whether it is given as a name or a path. */
export const runbookName = (ref: string): string =>
  (ref.split("/").pop() ?? ref).replace(/\.md$/, "");

/** Where the runbook is in its repository: the path as given, or `<paths.runbooks>/<name>.md`. */
export const runbookPath = (paths: { runbooks: string }, ref: string): string =>
  ref.includes("/") ? ref : `${paths.runbooks}/${runbookName(ref)}.md`;

/** What an epic's release creates before this operation: the one before it in the release's order. */
function previousOf(st: State, id: string): string | undefined {
  for (const doc of st.docs.values()) {
    const list = releaseOperations(doc);
    const at = list.findIndex((o) => o.work === id);
    if (at > 0) return list[at - 1]?.work;
  }
  return undefined;
}

export function viewOf(st: State, id: string): OperationView {
  const w: WorkState | undefined = st.derived.works[id];
  if (w?.kind !== "operation") throw new Error(`there is no operation ${id}`);
  const mine = (e: { about: { kind: string; id?: string } }) =>
    e.about.kind === "work" && e.about.id === id;
  const recorded: RecordedStep[] = [];
  let started = false;
  for (const e of st.plain) {
    if (e.kind === "phase.started" && mine(e)) started = true;
    if (e.kind === "step.recorded" && mine(e)) {
      started = true;
      recorded.push({
        step: e.step,
        result: e.result,
        ...(e.checks ? { checks: e.checks } : {}),
        ...(e.departure ? { departure: e.departure } : {}),
        ...(e.last ? { last: true } : {}),
      });
    }
  }
  const blocking = st.derived.open.filter(
    (m) => m.blocking && m.about.kind === "work" && m.about.id === id,
  );
  const previous = previousOf(st, id);
  const waitingFor =
    !started && previous && st.derived.works[previous]?.state !== "done" ? previous : undefined;
  const status: OperationStatus =
    w.state === "done"
      ? "done"
      : w.state === "stopped"
        ? "stopped"
        : w.state === "held"
          ? "held"
          : waitingFor
            ? "waiting"
            : blocking.length > 0
              ? "blocked"
              : started
                ? "in-progress"
                : "ready";
  return {
    id,
    component: w.component,
    runbook: w.runbook ?? "",
    params: w.params ?? {},
    status,
    ...(waitingFor ? { waitingFor } : {}),
    started,
    recorded,
    blocking,
  };
}

// --- the released runbook ----------------------------------------------------

export interface ReleasedRunbook {
  epic: string;
  spec: EpicSpec;
  operation: EpicOperation;
  /** The epic was released: its runbook is on the default branch and is the agreement. */
  released: boolean;
}

/**
 * The epics whose specs declare the runbook among the operations to run after their release, a
 * released one first. Starting an operation needs a released runbook: nothing reaches production
 * before the release (docs/model.md, "Gates").
 */
export function findRelease(st: State, ref: string): ReleasedRunbook | undefined {
  const found: ReleasedRunbook[] = [];
  for (const doc of st.docs.values())
    for (const spec of doc.specs)
      for (const operation of spec.operations ?? [])
        if (runbookName(operation.runbook) === runbookName(ref))
          found.push({
            epic: doc.id,
            spec,
            operation,
            released: st.derived.works[doc.id]?.state === "done",
          });
  return found.find((f) => f.released) ?? found[0];
}

/** Why an operation cannot be started or carried on now, or undefined when it can. */
export function startRefusal(
  view: OperationView,
  rel: ReleasedRunbook | undefined,
): string | undefined {
  if (view.status === "done" || view.status === "stopped")
    return `${view.id} is ${view.status}: nothing more to do`;
  if (view.status === "held")
    return `${view.id} is held: the hold question comes first (cupola-talk)`;
  if (view.status === "waiting")
    return `${view.id} waits for ${view.waitingFor} to be done (the operations of a release follow each other in the order their runbooks depend on)`;
  if (!rel)
    return `no epic's operations declare the runbook ${view.runbook}: an operation follows a runbook an epic has released`;
  if (!rel.released)
    return `the runbook ${view.runbook} belongs to epic ${rel.epic}, which has not been released: nothing reaches production before the release`;
  return undefined;
}

/** The runbook's text as the default branch of its component's repository has it, parsed. */
export async function readRunbook(ctx: Ctx, component: string, ref: string): Promise<RunbookDoc> {
  const place = await placeOf(ctx, component);
  const root = rootOfPlace(ctx, place);
  const base = await fetchDefaultBranch(root);
  const path = runbookPath(await pathsAt(ctx.root), ref);
  let text: string;
  try {
    text = await git(root, ["show", `${base.ref}:${path}`]);
  } catch {
    throw new Error(`the runbook ${ref} is not at ${path} on ${base.name}`);
  }
  return parseRunbook(text, path);
}

// --- recording a step ----------------------------------------------------------

export const StepInput = z.strictObject({
  step: z.string().min(1),
  result: z.enum(["ok", "failed", "stopped", "undone"]),
  /** What was checked, and what it showed. */
  checks: z.array(z.string().min(1)).optional(),
  /** What differs from the runbook, with the reason. */
  departure: z.string().optional(),
  /** Whether it is the last step: set by the CLI for the runbook's final step; given only to end early. */
  last: z.boolean().optional(),
  /** A change to the runbook a departure suggests: it is shown, never applied (only an epic changes a runbook). */
  propose: z.string().optional(),
});
export type StepInput = z.infer<typeof StepInput>;

/** The step the run is at: the one after the last one recorded ok, or that one again after a failure. */
export function expectedStep(doc: RunbookDoc, recorded: RecordedStep[]): string | undefined {
  const own = recorded.filter((r) => doc.steps.some((s) => s.id === r.step));
  const last = own.at(-1);
  if (!last) return doc.steps[0]?.id;
  const at = doc.steps.findIndex((s) => s.id === last.step);
  return last.result === "ok" ? doc.steps[at + 1]?.id : last.step;
}

export interface CheckedStep {
  step: string;
  result: RecordedStep["result"];
  checks?: string[];
  departure?: string;
  last?: boolean;
}

/**
 * Checks a step against the runbook and the run so far; throws why not. A departure (a step out of
 * order, an added step, ending before the last) is allowed, and says why: it is evidence when the
 * case is judged, and may become a change to the runbook through an epic.
 */
export function checkStep(view: OperationView, doc: RunbookDoc, given: StepInput): CheckedStep {
  if (!view.started)
    throw new Error(
      `${view.id} was not started: a person starts it (operation start ${view.id} --by <person>)`,
    );
  if (view.status === "done" || view.status === "stopped" || view.status === "held")
    throw new Error(`${view.id} is ${view.status}: no step is recorded`);
  if (view.blocking.length > 0)
    throw new Error(
      `${view.id} is blocked (${view.blocking[0]?.id}): a person fixes it and answers \`fixed\`, or holds the operation and stops it`,
    );
  const problems = paramProblems(doc, view.params);
  if (problems.length > 0)
    throw new Error(`the parameters do not fit the runbook: ${problems.join("; ")}`);
  const departure = given.departure?.trim() ? given.departure.trim() : undefined;
  const known = doc.steps.find((s) => s.id === given.step);
  if (!known) {
    if (!ADDED_STEP_ID.test(given.step))
      throw new Error(
        `${given.step} is not a step of ${doc.id} (${doc.steps.map((s) => s.id).join(", ")}); a step added for this run is X1, X2, … and says why in \`departure\``,
      );
    if (!departure)
      throw new Error(`the added step ${given.step} is a departure: say why (departure)`);
  } else {
    const expected = expectedStep(doc, view.recorded);
    if (expected !== given.step && !departure)
      throw new Error(
        `${expected ?? "no step"} is next; recording ${given.step} departs from the runbook: say why (departure)`,
      );
  }
  const final = doc.steps.at(-1)?.id;
  const ends = given.result === "ok" && given.step === final;
  if (given.last === true && given.result !== "ok")
    throw new Error("only a step recorded ok can be the last");
  if (given.last === false && ends)
    throw new Error(`${given.step} is the runbook's last step: recording it ok ends the operation`);
  if (given.last === true && !ends && !departure)
    throw new Error("ending before the runbook's last step is a departure: say why (departure)");
  const last = ends || given.last === true;
  return {
    step: given.step,
    result: given.result,
    ...(given.checks && given.checks.length > 0 ? { checks: given.checks } : {}),
    ...(departure ? { departure } : {}),
    ...(last ? { last: true } : {}),
  };
}
