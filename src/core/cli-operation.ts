import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Io } from "../io.js";
import { input, show, type WorkOptions } from "./cli-work.js";
import { appendEvent, type Ctx, openCtx } from "./ctx.js";
import {
  type CheckedStep,
  checkStep,
  expectedStep,
  findRelease,
  type OperationView,
  readRunbook,
  runbookName,
  StepInput,
  startRefusal,
  viewOf,
} from "./operation.js";
import { fill, paramProblems, type RunbookDoc } from "./runbook-doc.js";
import { loadState, type State } from "./state.js";

/**
 * `cupola core operation ...` (docs/model.md, "operation"): an operation follows a released runbook
 * with the parameters it is given, and a person carries out each step (`cupola-operate` walks them
 * through it). A person creates and starts one; the release creates the ones its epic declares.
 */

/** `name=value`, one flag each. */
export function parseParams(list: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of list ?? []) {
    const eq = p.indexOf("=");
    if (eq <= 0) throw new Error(`${p} is <name>=<value>`);
    const name = p.slice(0, eq);
    if (out[name] !== undefined) throw new Error(`parameter ${name} is given twice`);
    out[name] = p.slice(eq + 1);
  }
  return out;
}

/** A person's own envelope: starting and creating an operation is theirs, never the AI's. */
function person(ctx: Ctx, opts: WorkOptions, what: string): Ctx {
  if (!opts.by) throw new Error(`${what} takes --by <person>: starting an operation is a person's`);
  if (!ctx.trusted(opts.by)) throw new Error(`${opts.by} is not trusted by the configuration`);
  return { ...ctx, by: { kind: "person", id: opts.by } };
}

function opOf(st: State, id: string | undefined): OperationView {
  if (!id) throw new Error("operation takes <operation>");
  return viewOf(st, id);
}

async function whole(ctx: Ctx, st: State, view: OperationView) {
  const rel = findRelease(st, view.runbook);
  const doc = await readRunbook(ctx, view.component, view.runbook);
  const expected = expectedStep(doc, view.recorded);
  return { rel, doc, expected };
}

/** What `show` tells: the runbook's steps with the parameters put in, what each result was, whose turn. */
function describe(
  view: OperationView,
  doc: RunbookDoc,
  expected: string | undefined,
  released: boolean,
) {
  const latest = new Map(view.recorded.map((r) => [r.step, r.result]));
  const problems = paramProblems(doc, view.params);
  return {
    id: view.id,
    runbook: doc.id,
    title: doc.title,
    component: view.component,
    status: view.status,
    ...(view.waitingFor ? { waitingFor: view.waitingFor } : {}),
    released,
    params: doc.params.map((p) => ({
      name: p.name,
      meaning: p.meaning,
      value: view.params[p.name] ?? null,
    })),
    problems,
    steps: doc.steps.map((s) => ({
      id: s.id,
      title: s.title,
      do: fill(s.do, view.params),
      check: fill(s.check, view.params),
      stopWhen: fill(s.stopWhen, view.params),
      undo: fill(s.undo, view.params),
      confirm: s.confirm,
      result: latest.get(s.id) ?? null,
    })),
    next: expected ?? null,
    recorded: view.recorded,
    departures: view.recorded.flatMap((r) =>
      r.departure ? [{ step: r.step, why: r.departure }] : [],
    ),
    blocking: view.blocking.map((m) => ({ id: m.id, text: m.text })),
  };
}

export async function operationCommand(
  io: Io,
  sub: string | undefined,
  rest: string[],
  opts: WorkOptions,
): Promise<number> {
  const ctx = await openCtx(io, opts.session);
  switch (sub) {
    case "new":
      return operationNew(io, ctx, rest[0], opts);
    case "show": {
      const st = await loadState(ctx);
      const view = opOf(st, rest[0]);
      const { rel, doc, expected } = await whole(ctx, st, view);
      const value = describe(view, doc, expected, rel?.released === true);
      const lines = [
        `${value.id} (${doc.id}: ${doc.title}) [${value.component}]: ${value.status}${value.waitingFor ? ` ${value.waitingFor}` : ""}`,
        ...value.params.map(
          (p) => `  param ${p.name} = ${p.value ?? "(not given)"} (${p.meaning})`,
        ),
        ...value.problems.map((p) => `  problem: ${p}`),
        ...value.steps.map(
          (s) =>
            `  ${s.id} ${s.title}${s.result ? ` [${s.result}]` : ""}${s.id === value.next ? " <- next" : ""}\n    do: ${s.do}\n    check: ${s.check}\n    stop when: ${s.stopWhen}\n    undo: ${s.undo}${s.confirm ? "\n    confirm: ask for an explicit go before it" : ""}`,
        ),
        ...value.departures.map((d) => `  departure at ${d.step}: ${d.why}`),
        ...value.blocking.map((m) => `  blocked (${m.id}): ${m.text}`),
      ];
      show(io, opts, value, lines.join("\n"));
      return 0;
    }
    case "start":
      return operationStart(io, ctx, rest[0], opts);
    case "step":
      return operationStep(io, ctx, rest[0], opts);
    default:
      throw new Error("operation takes new <runbook> | show <id> | start <id> | step <id>");
  }
}

/**
 * Creates an operation by hand: a person, a released runbook, and its parameters (given here,
 * never at a gate). The runbook must belong to an epic that has been released.
 */
async function operationNew(io: Io, base: Ctx, runbook: string | undefined, opts: WorkOptions) {
  if (!runbook)
    throw new Error("operation new takes <runbook> --by <person> [--param name=value]...");
  const ctx = person(base, opts, "operation new");
  const st = await loadState(ctx);
  const rel = findRelease(st, runbook);
  if (!rel)
    throw new Error(
      `no epic's operations declare the runbook ${runbook}: an operation follows a runbook an epic has released`,
    );
  if (!rel.released)
    throw new Error(
      `the runbook ${runbook} belongs to epic ${rel.epic}, which has not been released: nothing reaches production before the release`,
    );
  const doc = await readRunbook(ctx, rel.spec.component, runbook);
  const params = parseParams(opts.params);
  const problems = paramProblems(doc, params);
  if (problems.length > 0) throw new Error(problems.join("; "));
  const name = runbookName(runbook);
  let n = Object.values(st.derived.works).filter(
    (w) => w.kind === "operation" && w.runbook !== undefined && runbookName(w.runbook) === name,
  ).length;
  let id: string;
  do id = `${name}-run-${++n}`;
  while (st.derived.works[id]);
  await appendEvent(
    ctx,
    "work.created",
    { kind: "work", id },
    {
      work: id,
      workKind: "operation",
      component: rel.spec.component,
      from: `started by ${opts.by} with the runbook ${name} of epic ${rel.epic}`,
      cases: [],
      runbook,
      params,
    },
  );
  show(
    io,
    opts,
    { work: id, runbook: doc.id, params },
    `operation ${id} created, ready. Next: operation start ${id} --by ${opts.by}`,
  );
  return 0;
}

/** A person starts the operation, or takes it up again; refused when the runbook is not released or it waits. */
async function operationStart(io: Io, base: Ctx, id: string | undefined, opts: WorkOptions) {
  const ctx = person(base, opts, "operation start");
  const st = await loadState(ctx);
  const view = opOf(st, id);
  const { rel, doc, expected } = await whole(ctx, st, view);
  const refused = startRefusal(view, rel);
  if (refused) throw new Error(refused);
  const problems = paramProblems(doc, view.params);
  if (problems.length > 0)
    throw new Error(`the parameters do not fit the runbook: ${problems.join("; ")}`);
  if (!view.started)
    await appendEvent(
      ctx,
      "phase.started",
      { kind: "work", id: view.id },
      { phase: "operate", session: ctx.session },
    );
  show(
    io,
    opts,
    { work: view.id, started: true, resumed: view.started, next: expected ?? null },
    `${view.id} ${view.started ? "resumed" : "started"} by ${opts.by}; next: ${expected ?? "nothing"}`,
  );
  return 0;
}

/**
 * Records one step of the run: what happened (ok, failed, stopped, undone), what was checked, and
 * any departure from the runbook with its reason. A failure or a stop condition opens a blocking
 * message whose answer is a fix in the world; the last step recorded ok ends the operation.
 */
async function operationStep(io: Io, ctx: Ctx, id: string | undefined, opts: WorkOptions) {
  const st = await loadState(ctx);
  const view = opOf(st, id);
  let given: StepInput;
  try {
    const parsed = StepInput.safeParse(JSON.parse(await input(io, opts.file)));
    if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
    given = parsed.data;
  } catch (error) {
    throw new Error(`not a step: ${(error as Error).message}`);
  }
  const doc = await readRunbook(ctx, view.component, view.runbook);
  const checked: CheckedStep = checkStep(view, doc, given);
  if (given.propose?.trim() && !checked.departure)
    throw new Error(
      "a change to the runbook is proposed from a departure: say why it departed (departure)",
    );
  // A person recording by hand is themselves; otherwise the session is.
  const by: Ctx = opts.by ? { ...ctx, by: { kind: "person", id: opts.by } } : ctx;
  await appendEvent(by, "step.recorded", { kind: "work", id: view.id }, { ...checked });
  let message: string | undefined;
  if (checked.result === "failed" || checked.result === "stopped") {
    message = `blocked-${view.id}-${checked.step}-${randomBytes(3).toString("hex")}`;
    await appendEvent(
      ctx,
      "message.opened",
      { kind: "work", id: view.id },
      {
        id: message,
        messageKind: "blocked",
        text: `Step ${checked.step} of ${view.id} ${checked.result === "failed" ? "failed" : "met its stop condition"}${checked.checks?.length ? ` (${checked.checks.join("; ")})` : ""}: a person fixes it and answers fixed, or holds the operation and stops it`,
        blocking: true,
        options: [{ key: "fixed", label: "It is fixed in the world; carry on" }],
      },
    );
  }
  let proposal: string | undefined;
  if (given.propose?.trim()) {
    proposal = `q-${view.id}-${checked.step}-${randomBytes(3).toString("hex")}`;
    await appendEvent(
      ctx,
      "message.opened",
      { kind: "work", id: view.id },
      {
        id: proposal,
        messageKind: "question",
        text: `Proposed change to the runbook ${view.runbook}, from a departure at ${checked.step} (${checked.departure}): ${given.propose.trim()}`,
        blocking: false,
        options: [
          { key: "epic", label: "Change the runbook through an epic" },
          { key: "ignore", label: "Leave the runbook as it is" },
        ],
        recommendation: "epic",
      },
    );
  }
  const after = viewOf(await loadState(ctx, { ingest: false }), view.id);
  show(
    io,
    opts,
    {
      work: view.id,
      step: checked.step,
      result: checked.result,
      status: after.status,
      ...(message ? { message } : {}),
      ...(proposal ? { proposal } : {}),
      next: expectedStep(doc, after.recorded) ?? null,
    },
    `${checked.step} ${checked.result}; ${view.id} is ${after.status}${message ? ` (a person fixes it: ${message})` : ""}`,
  );
  return 0;
}
