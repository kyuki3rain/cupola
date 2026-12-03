import { z } from "zod";
import type { Problem } from "./check.js";
import { stripComments } from "./epic.js";
import { parseFrontMatter } from "./frontmatter.js";
import type { Change, Reach } from "./host/host.js";
import type { StatusResult } from "./status.js";

/**
 * An execution: one run of a runbook, by a human, for an epic or a case. Its
 * record is a permanent document next to the runbook
 * (`<paths.runbooks>/<runbook>/executions/<n>.md`), written on its own branch
 * one step at a time and merged at G3 to accept it. Its status is derived from
 * that document and its change, never stored.
 */

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const EXECUTION_RESULTS = ["finished", "given-up"] as const;
export type ExecutionResult = (typeof EXECUTION_RESULTS)[number];

export const ExecutionFront = z.strictObject({
  kind: z.literal("execution"),
  method: z.number().int(),
  id: z.string().regex(KEBAB, "a kebab-case name"),
  runbook: z.string().regex(KEBAB, "a kebab-case name"),
  /** The commit of the runbook it follows. */
  version: z.string().min(1),
  /** The epic or case it is for. */
  for: z.string().regex(KEBAB, "an epic or case id"),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  started: z.union([z.string(), z.date()]),
  result: z.enum(EXECUTION_RESULTS).nullable().default(null),
});
export type ExecutionFront = z.infer<typeof ExecutionFront>;

/** How this execution differs from its runbook: a step added, changed, or skipped. */
export interface Arrangement {
  step: string;
  how: "add" | "change" | "skip";
  /** For an added step: the step it comes after, or `first`. */
  after?: string;
  line: number;
}

/** A step as recorded: what the human did and what the check showed. */
export interface StepRecord {
  step: string;
  result: "done" | "stopped";
  text: string;
  line: number;
}

export interface Execution {
  front: unknown;
  arrangement: Arrangement[];
  records: StepRecord[];
  placeholders: number[];
}

const STEP_ID = "(?:P|X)\\d+";
const ARRANGED = new RegExp(
  `^-\\s+(${STEP_ID})\\s+(add|change|skip)(?:\\s+(?:after\\s+(${STEP_ID})|(first)))?\\s*:\\s*(.*)$`,
);
const RECORDED = new RegExp(`^-\\s+(${STEP_ID})\\s+(done|stopped)\\b[^:]*:\\s*(.*)$`);

/** Where `cupola execution record` writes the next step: before this marker. */
export const NEXT_STEP = "<!-- cupola:next-step -->";
/** Where it writes the end: before this marker. */
export const RESULT_MARK = "<!-- cupola:result -->";

/** Reads an execution's front matter and its ID-led entries; headings and prose are not read. */
export function parseExecution(raw: string): Execution {
  const text = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const { data, body } = parseFrontMatter(text);
  const offset = text.slice(0, text.length - body.length).split("\n").length - 1;
  const arrangement: Arrangement[] = [];
  const records: StepRecord[] = [];
  const placeholders: number[] = [];
  let comment = false;
  let fence = false;
  body.split("\n").forEach((original, i) => {
    const n = offset + i + 1;
    if (/^\s*(```|~~~)/.test(original)) {
      fence = !fence;
      return;
    }
    if (fence) return;
    let line: string;
    [line, comment] = stripComments(original, comment);
    if (line.includes("{{")) placeholders.push(n);
    const a = ARRANGED.exec(line);
    if (a) {
      const after = a[4] ? "first" : a[3];
      arrangement.push({
        step: a[1] ?? "",
        how: a[2] as Arrangement["how"],
        ...(after ? { after } : {}),
        line: n,
      });
      return;
    }
    const r = RECORDED.exec(line);
    if (r)
      records.push({
        step: r[1] ?? "",
        result: r[2] as StepRecord["result"],
        text: (r[3] ?? "").trim(),
        line: n,
      });
  });
  return { front: data, arrangement, records, placeholders };
}

/**
 * The steps this execution carries out, in order: the runbook's, without
 * those it skips, with those it adds after the step each names. Problems are
 * arrangements that name a step that is not there.
 */
export function arrangedSteps(
  runbook: string[],
  arrangement: Arrangement[],
): { steps: string[]; problems: { message: string; line: number }[] } {
  const problems: { message: string; line: number }[] = [];
  const steps = [...runbook];
  let firsts = 0;
  const added = new Map<string, number>();
  for (const a of arrangement) {
    if (a.how === "add") {
      if (a.step.startsWith("P")) {
        problems.push({ message: `${a.step}: an added step is X1, X2, …`, line: a.line });
        continue;
      }
      if (steps.includes(a.step)) {
        problems.push({ message: `${a.step} is added twice`, line: a.line });
        continue;
      }
      if (!a.after) {
        problems.push({
          message: `${a.step}: say where it goes: \`add after <step>\` or \`add first\``,
          line: a.line,
        });
        continue;
      }
      if (a.after === "first") {
        steps.splice(firsts, 0, a.step);
        firsts += 1;
        continue;
      }
      const at = steps.indexOf(a.after);
      if (at < 0) {
        problems.push({ message: `${a.step}: no step ${a.after} to add it after`, line: a.line });
        continue;
      }
      // Several added after the same step keep the order they are written in.
      const n = added.get(a.after) ?? 0;
      steps.splice(at + 1 + n, 0, a.step);
      added.set(a.after, n + 1);
      continue;
    }
    if (!runbook.includes(a.step))
      problems.push({ message: `${a.step} is not a step of the runbook`, line: a.line });
  }
  const skipped = new Set(arrangement.filter((a) => a.how === "skip").map((a) => a.step));
  return { steps: steps.filter((s) => !skipped.has(s)), problems };
}

export interface ExecutionState {
  steps: string[];
  done: string[];
  /** The step it stopped at, when the last record is a stop. */
  stopped?: { step: string; text: string };
  /** The step to carry out next; none when every step is done. */
  next?: string;
}

/** How far an execution got, from its records. */
export function executionState(steps: string[], records: StepRecord[]): ExecutionState {
  const done = [...new Set(records.filter((r) => r.result === "done").map((r) => r.step))].filter(
    (s) => steps.includes(s),
  );
  const last = records.at(-1);
  const next = steps.find((s) => !done.includes(s));
  return {
    steps,
    done,
    ...(last?.result === "stopped" ? { stopped: { step: last.step, text: last.text } } : {}),
    ...(next ? { next } : {}),
  };
}

export interface ExecutionInput {
  id: string;
  front: ExecutionFront;
  state: ExecutionState;
  change: Change | undefined;
  /** Feedback people left on the ready change, not answered yet: a send-back. */
  feedback?: number;
  /** Merged, and its worktree is still here: `cupola-complete` has not tidied up after it. */
  untidy?: boolean;
  /** Executions of its epic, earlier in the epic's procedures, that are not done: it waits. */
  waits?: string[];
  /** How a person reaches the change, as its host says; its page when not given. */
  reach?: Reach;
}

/** The status of an execution: from its record and its change only. */
export function deriveExecution(e: ExecutionInput): StatusResult {
  const { id, front, state, change } = e;
  const operate = `cupola-operate ${id}`;
  const base = {
    work: { kind: "execution", id, component: "" },
    change: change ?? null,
    cards: [] as number[],
    run: null,
    execution: {
      runbook: front.runbook,
      for: front.for,
      params: front.params,
      result: front.result,
      steps: state.steps,
      done: state.done,
      ...(state.stopped ? { stopped: state.stopped.step } : {}),
      ...(state.next ? { next: state.next } : {}),
    },
  };
  const ended = front.result === "given-up" ? "given up" : "finished";
  if (change?.state === "merged") {
    const complete = `cupola-complete ${id}`;
    return {
      ...base,
      status: "done",
      turn: e.untidy ? "human" : "none",
      gate: null,
      next: e.untidy
        ? { kind: "run", text: `Merged: \`${complete}\` tidies up.`, command: complete }
        : { kind: "nothing", text: `Done (${ended}).` },
    };
  }
  if (change?.state === "closed") {
    return {
      ...base,
      status: "dropped",
      turn: "none",
      gate: null,
      next: { kind: "nothing", text: "Dropped: its change was closed without merging." },
    };
  }
  const operating = (text: string): StatusResult => ({
    ...base,
    status: "operating",
    turn: "human",
    gate: null,
    next: { kind: "run", text, command: operate },
  });
  if (front.result) {
    if (change?.state === "open" && !change.draft) {
      const reach = e.reach ?? { read: change.url, merge: "merge it", feedback: true };
      if (e.feedback && e.feedback > 0)
        return operating(
          `Sent back on the change (${e.feedback} remark${e.feedback === 1 ? "" : "s"} to answer): answer them, and redo a step if they ask.`,
        );
      return {
        ...base,
        status: "awaiting-acceptance",
        turn: "human",
        gate: "G3",
        next: {
          kind: "gate",
          text: `Read the execution record (${ended}) in ${reach.read}, ${reach.merge} to accept it, then run the command; or send it back ${reach.feedback ? "by leaving feedback on the change, or " : ""}by turning it into a draft (\`cupola change draft ${id}\`).`,
          command: `cupola-complete ${id}`,
        },
      };
    }
    return operating(
      `Recorded ${ended}, but its change is not ready: sent back as a draft, or the run stopped before marking it; carry on.`,
    );
  }
  if (e.waits && e.waits.length > 0 && state.done.length === 0 && !state.stopped) {
    return {
      ...base,
      status: "waiting",
      turn: "none",
      gate: null,
      next: {
        kind: "nothing",
        text: `It waits for ${e.waits.join(", ")}, earlier in ${front.for}'s procedures; it starts once they are done.`,
      },
    };
  }
  if (state.stopped) {
    return {
      ...base,
      status: "blocked",
      turn: "human",
      gate: null,
      next: {
        kind: "run",
        text: `Stopped at ${state.stopped.step}: ${state.stopped.text} Fix the cause and resume from ${state.stopped.step}, or give it up (\`${operate} --give-up\`).`,
        command: operate,
      },
    };
  }
  if (!state.next)
    return operating("Every step is done; record the end and mark the change ready.");
  return operating(
    state.done.length > 0
      ? `${state.done.join(", ")} done; next ${state.next}.`
      : `Start at ${state.next}.`,
  );
}

/** What `cupola check` lints in an execution record. */
export function checkExecution(file: string, raw: string, runbookSteps?: string[]): Problem[] {
  const problems: Problem[] = [];
  const p = (message: string, line?: number) =>
    problems.push({ file, ...(line ? { line } : {}), message });
  let doc: Execution;
  try {
    doc = parseExecution(raw);
  } catch (error) {
    return [{ file, message: (error as Error).message }];
  }
  const front = ExecutionFront.safeParse(doc.front);
  if (!front.success) {
    for (const issue of front.error.issues)
      p(`front matter ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  const parts = file.split("/");
  const n = parts.at(-1)?.replace(/\.md$/, "");
  const runbook = parts.at(-3);
  if (front.success) {
    if (front.data.runbook !== runbook)
      p(`runbook is ${front.data.runbook}, but its folder is ${runbook}`);
    if (front.data.id !== `${runbook}-${n}`) p(`id is ${front.data.id}, expected ${runbook}-${n}`);
  }
  for (const line of doc.placeholders) p("template placeholder left ({{…}})", line);
  if (runbookSteps) {
    const { steps, problems: arranged } = arrangedSteps(runbookSteps, doc.arrangement);
    for (const a of arranged) p(a.message, a.line);
    for (const r of doc.records)
      if (!steps.includes(r.step)) p(`${r.step} is not a step of this execution`, r.line);
  }
  return problems;
}
