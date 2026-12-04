import { randomUUID } from "node:crypto";
import { z } from "zod";
import { METHOD, type Mode, modeOf, PHASES, phaseDef, type WorkKind } from "./method/v1.js";

/**
 * The progress record: `.cupola/runs/<work>/record.json`
 * on the work's branch. Only the CLI writes it; every write raises `serial`.
 */

const workKind = z.enum(["spec", "fix", "fix-spec", "catalog", "epic"]);
const mode = z.enum(["full", "fix", "catalog", "epic"]);
const phaseState = z.enum(["pending", "running", "done", "redo", "skipped"]);

const active = z.strictObject({
  id: z.string().min(1),
  who: z.string(),
  session: z.string().min(1),
  since: z.string(),
  cli: z.string(),
  phase: z.string(),
});

const outside = z.strictObject({
  kind: z.string().min(1),
  id: z.string().min(1),
  where: z.string(),
  credential: z.string(),
  phase: z.string().optional(),
  cleanup: z.string().regex(/^(done|pending|kept: .+)$/, "done | pending | kept: <reason>"),
});

const phase = z.strictObject({
  name: z.string().min(1),
  state: phaseState,
  commit: z.string().optional(),
  started: z.string().optional(),
  finished: z.string().optional(),
  note: z.string().optional(),
  /** For a skipped phase: the phase whose outcome skipped it, so that a No-Go keeps the skip. */
  skipped_by: z.string().optional(),
  /** The shared e2e environments its plan needs (an id, or `pool:<name>`); `run next` locks them. */
  needs: z.array(z.string()).optional(),
  /** The shared environments this phase holds the locks of, until `run record` releases them. */
  locks: z.array(z.string()).optional(),
});

const event = z.strictObject({
  at: z.string(),
  phase: z.string(),
  what: z.string().min(1),
  note: z.string().optional(),
});

export const recordSchema = z.strictObject({
  kind: z.literal("record"),
  method: z.literal(METHOD),
  work: z.strictObject({
    kind: workKind,
    id: z.string().min(1),
    epic: z.string().nullable(),
    component: z.string().min(1),
    mode,
  }),
  lineage: z.string().min(1),
  serial: z.int().nonnegative(),
  started_from: z.strictObject({ card: z.int().positive().nullable() }),
  active: active.nullable(),
  phases: z.array(phase).min(1),
  outside: z.array(outside),
  drafts: z.array(z.string()),
  events: z.array(event),
  review: z.strictObject({ rounds: z.int().nonnegative(), max: z.int().positive() }),
});

export type Record = z.infer<typeof recordSchema>;
export type Active = z.infer<typeof active>;

export const outcomeSchema = z
  .strictObject({
    phase: z.string().min(1),
    result: z.enum([
      "done",
      "redo",
      "cards",
      "blocked",
      "waiting",
      "not-a-fix",
      "needs-environment",
    ]),
    redo: z.string().nullable().optional(),
    cards: z.array(z.string()).optional(),
    blocker: z.string().nullable().optional(),
    outside: z.array(outside.omit({ phase: true })).optional(),
    drafts: z.array(z.string()).optional(),
    /** Later phases found not to apply to this work, e.g. doc and e2e of a fix. */
    skip: z.array(z.string()).optional(),
    /** For `needs-environment`: the shared environments the plan needs. */
    environments: z.array(z.string().min(1)).optional(),
    note: z.string(),
  })
  .superRefine((o, ctx) => {
    if (o.result === "redo" && !o.redo) {
      ctx.addIssue({ code: "custom", path: ["redo"], message: "required when result is redo" });
    }
    if (o.result === "cards" && !o.cards?.length) {
      ctx.addIssue({ code: "custom", path: ["cards"], message: "required when result is cards" });
    }
    if (o.result === "needs-environment" && !o.environments?.length) {
      ctx.addIssue({
        code: "custom",
        path: ["environments"],
        message: "required when result is needs-environment",
      });
    }
    if (o.result === "blocked" && !o.blocker) {
      ctx.addIssue({
        code: "custom",
        path: ["blocker"],
        message: "required when result is blocked",
      });
    }
  });

export type Outcome = z.infer<typeof outcomeSchema>;

export type Stopped = "decision" | "acceptance" | "release" | "waiting" | "blocked" | "not-a-fix";

export class RecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordError";
  }
}

function issues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
}

export function parseRecord(raw: string): Record {
  const result = recordSchema.safeParse(JSON.parse(raw));
  if (!result.success) throw new RecordError(`invalid progress record: ${issues(result.error)}`);
  return result.data;
}

export function parseOutcome(raw: string): Outcome {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new RecordError(`phase outcome is not valid JSON: ${(error as Error).message}`);
  }
  const result = outcomeSchema.safeParse(json);
  if (!result.success) throw new RecordError(`invalid phase outcome: ${issues(result.error)}`);
  return result.data;
}

export function serializeRecord(record: Record): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

export interface NewWork {
  kind: WorkKind;
  id: string;
  epic: string | null;
  component: string;
  /** Full mode only: whether the spec is its epic's only spec, which runs `accept`. */
  onlySpecOfEpic?: boolean;
}

export function createRecord(work: NewWork, maxRounds: number): Record {
  const m: Mode = modeOf(work.kind);
  return {
    kind: "record",
    method: METHOD,
    work: { kind: work.kind, id: work.id, epic: work.epic, component: work.component, mode: m },
    lineage: randomUUID(),
    serial: 0,
    started_from: { card: null },
    active: null,
    phases: PHASES[m].map((p) => ({
      name: p.name,
      state: m === "full" && p.name === "accept" && !work.onlySpecOfEpic ? "skipped" : "pending",
    })),
    outside: [],
    drafts: [],
    events: [],
    review: { rounds: 0, max: maxRounds },
  };
}

/** Who is running, as recorded in the active marker. */
export interface Runner {
  who: string;
  session: string;
  cli: string;
  now: string;
  /** Releases a marker held by another session, naming its exact id. */
  takeOver?: string;
}

export type NextAction =
  | { kind: "phase"; phase: string; skill: string; restarted: boolean }
  | { kind: "stop"; stopped: Stopped; note: string };

function clone(record: Record): Record {
  return structuredClone(record);
}

function bump(record: Record): Record {
  record.serial += 1;
  return record;
}

/**
 * Whether a `--take-over` names this marker: by its id, or by the session holding it — the
 * session itself, or one of its runners (`<session>-<component>`), as `cupola-epic-run <epic>
 * --take-over <session>` names every marker of an epic's run at once.
 */
export function takeOverNames(
  takeOver: string | undefined,
  held: { id: string; session: string },
): boolean {
  if (!takeOver) return false;
  return (
    takeOver === held.id || takeOver === held.session || held.session.startsWith(`${takeOver}-`)
  );
}

/** Takes over another session's marker when it is named; returns whether the record changed. */
function claim(record: Record, runner: Runner): boolean {
  const held = record.active;
  if (held && held.session !== runner.session) {
    if (!takeOverNames(runner.takeOver, held)) {
      throw new RecordError(
        `${record.work.id} is being run by ${held.who} (session ${held.session}, since ${held.since}). ` +
          `If that session is gone, run again with --take-over ${held.id}`,
      );
    }
    record.events.push({
      at: runner.now,
      phase: held.phase,
      what: "taken-over",
      note: `marker ${held.id} of ${held.who} (session ${held.session})`,
    });
    record.active = null;
    return true;
  }
  return false;
}

/** A card as the CLI sees it. */
export interface Card {
  card: number;
  type: string;
  file: string;
  /** The chosen option's effect, or null while unanswered. A No-Go card is answered once it names `redo`. */
  effect: string | null;
  answered: boolean;
  /** No-Go only: the earliest phase to redo (`epic` at the start gate, `revision` at release). */
  redo?: string | undefined;
  /** No-Go only: the try branch whose diff the run takes in. */
  take?: string | undefined;
  /** The effects the card's options offer. */
  offers?: string[] | undefined;
  /** Stop-fix only: the case draft (in `drafts/`) that `to-case` files and `abort` leaves unfiled. */
  case?: string | undefined;
  /** The option the card recommends. */
  recommended?: string | undefined;
  /** Who should answer it (`ask:`): logins or roles, as written; empty when it names nobody. */
  ask?: string[] | undefined;
}

/** Effects of an answer that end the run; `cupola-decide` carries them out. */
const ENDING_EFFECTS = new Set(["revise-epic", "abort", "to-case"]);

/**
 * No-Go cards of a work's acceptance, answered (they name the phase to redo) and
 * written after the record started, oldest first.
 */
export function pendingNoGos(record: Record | undefined, cards: Card[]): Card[] {
  const since = record?.started_from.card ?? 0;
  return cards.filter(
    (c) => c.type === "no-go" && c.answered && c.effect === "continue" && c.card > since,
  );
}

/**
 * An answered card of this record whose effect ends the run (abort, revise
 * the epic, turn into a case). Cards from before the record started are
 * history: their effects were carried out.
 */
export function endingCard(record: Record | undefined, cards: Card[]): Card | undefined {
  const since = record?.started_from.card ?? 0;
  return cards.find((c) => c.card > since && c.effect !== null && ENDING_EFFECTS.has(c.effect));
}

/**
 * Sends a full spec's run back to its acceptance tests for an agreed revision
 * that redesigns it: the tests were written from the examples the revision may
 * change. Changes `record` in place.
 */
export function redoFromAcceptance(record: Record): void {
  const order = record.phases.map((p) => p.name);
  const from = order.indexOf("acceptance");
  if (from < 0) return;
  for (const p of record.phases.slice(from)) {
    if (p.state === "done") p.state = "redo";
    else if (p.state === "running") p.state = "pending";
    else if (p.state === "skipped" && p.skipped_by && order.indexOf(p.skipped_by) >= from) {
      p.state = "pending";
      delete p.skipped_by;
      delete p.note;
    }
  }
}

/**
 * Starts a new record from No-Go cards: the phases they touch are
 * to be redone from the earliest one named, and the phases before it are done.
 */
export function createFromNoGos(
  work: NewWork,
  maxRounds: number,
  noGos: Card[],
  now: string,
  previous?: Record,
  /** Whether `previous` is the record a finish removed: its drafts are filed already. */
  finished = false,
): Record {
  const record = createRecord(work, maxRounds);
  // What the earlier run left outside the repository, or did not file yet, is still owed.
  if (previous) {
    record.outside = previous.outside.filter((o) => o.cleanup !== "done");
    if (!finished) record.drafts = [...previous.drafts];
  }
  const order = record.phases.map((p) => p.name);
  for (const c of noGos) {
    if (!order.includes(c.redo ?? "")) {
      throw new RecordError(
        `No-Go card ${c.card}: redo must name a phase of this work, not ${String(c.redo)}`,
      );
    }
  }
  const from = Math.min(...noGos.map((c) => order.indexOf(c.redo as string)));
  record.phases.forEach((p, i) => {
    if (i < from && p.state !== "skipped") {
      p.state = "done";
      p.note = "done before the No-Go";
    }
    // A later phase skipped by a phase that does not run again stays skipped.
    const before = previous?.phases.find((q) => q.name === p.name);
    if (i >= from && before?.state === "skipped" && before.skipped_by) {
      const by = order.indexOf(before.skipped_by);
      if (by >= 0 && by < from)
        Object.assign(p, { state: "skipped", note: before.note, skipped_by: before.skipped_by });
    }
  });
  const numbers = noGos.map((c) => c.card).sort((a, b) => a - b);
  record.started_from.card = numbers.at(-1) || null;
  record.events.push({
    at: now,
    phase: order[from] as string,
    what: "no-go",
    note:
      noGos.map((c) => `card ${c.card}`).join(", ") +
      (previous ? ` (after lineage ${previous.lineage})` : ""),
  });
  return record;
}

/**
 * Decides what comes next for a work item: the phase to run, or where the run
 * stops. `unansweredCards` are the card numbers still waiting for a human.
 */
export function next(
  current: Record,
  cards: Card[],
  runner: Runner,
): { record: Record; action: NextAction } {
  const record = clone(current);
  const tookOver = claim(record, runner);

  const stop = (stopped: Stopped, note: string) => {
    const changed = tookOver || record.active !== null;
    record.active = null;
    return {
      record: changed ? bump(record) : record,
      action: { kind: "stop", stopped, note } as const,
    };
  };

  const unanswered = cards.filter((c) => !c.answered).map((c) => c.card);
  if (unanswered.length > 0) {
    return stop("decision", `cards waiting for a decision: ${unanswered.join(", ")}`);
  }
  const ending = endingCard(record, cards);
  if (ending) {
    return stop(
      "blocked",
      `card ${ending.card} chose ${ending.effect}; \`cupola-decide\` carries that out, not the run`,
    );
  }

  const running = record.phases.find((p) => p.state === "running");
  const target = running ?? record.phases.find((p) => p.state === "pending" || p.state === "redo");
  if (!target) {
    const spent = record.events.filter((e) => e.what === "review-budget-spent").at(-1);
    return stop(
      // An epic's own run ends at the release gate.
      record.work.mode === "epic" ? "release" : "acceptance",
      spent
        ? `every phase is done; review budget spent: ${spent.note ?? ""}`
        : "every phase is done; look back over the record, then finish with `cupola run finish`",
    );
  }

  const def = phaseDef(record.work.mode, target.name);
  if (!def) throw new RecordError(`phase ${target.name} is not in the ${record.work.mode} table`);

  const restarted = running !== undefined;
  if (restarted) {
    record.events.push({ at: runner.now, phase: target.name, what: "restarted" });
  }
  target.state = "running";
  target.started = runner.now;
  delete target.finished;
  record.active = {
    id: record.active?.id ?? randomUUID().slice(0, 8),
    who: runner.who,
    session: runner.session,
    since: record.active?.since ?? runner.now,
    cli: runner.cli,
    phase: target.name,
  };
  return {
    record: bump(record),
    action: { kind: "phase", phase: target.name, skill: def.skill, restarted },
  };
}

export type RecordResult = { continue: true } | { continue: false; stopped: Stopped; note: string };

/** Records a phase agent's outcome on the running phase. */
export function recordOutcome(
  current: Record,
  outcome: Outcome,
  runner: Runner & { commit: string },
  cards: Card[] = [],
): { record: Record; result: RecordResult } {
  const record = clone(current);
  const held = record.active;
  if (!held || held.session !== runner.session) {
    throw new RecordError(
      `${record.work.id}: this session holds no active run; ask \`cupola run next\` first`,
    );
  }
  const running = record.phases.find((p) => p.state === "running");
  if (!running || running.name !== outcome.phase) {
    throw new RecordError(
      `${record.work.id}: the outcome is for ${outcome.phase}, but the running phase is ${running?.name ?? "none"}`,
    );
  }

  for (const o of outcome.outside ?? []) {
    const i = record.outside.findIndex((x) => x.kind === o.kind && x.id === o.id);
    const entry = { ...o, phase: outcome.phase };
    if (i >= 0) record.outside[i] = entry;
    else record.outside.push(entry);
  }
  for (const d of outcome.drafts ?? []) if (!record.drafts.includes(d)) record.drafts.push(d);

  const order = record.phases.map((p) => p.name);
  const here = order.indexOf(running.name);
  for (const name of outcome.skip ?? []) {
    const i = order.indexOf(name);
    const p = record.phases[i];
    // A phase that runs again (after a blocked stop, say) may repeat its own skip.
    if (p?.state === "skipped" && p.skipped_by === running.name && i > here) continue;
    if (!p || i <= here || p.state !== "pending") {
      throw new RecordError(
        `cannot skip ${name}: only a later, pending phase of this work can be skipped`,
      );
    }
    p.state = "skipped";
    p.note = outcome.note;
    p.skipped_by = running.name;
  }

  if (outcome.result === "cards" || outcome.result === "not-a-fix") {
    const named = outcome.cards ?? [];
    for (const file of named) {
      const card = cards.find((c) => c.file === file);
      if (!card) throw new RecordError(`card ${file} is not in the run's cards directory`);
      if (card.answered) throw new RecordError(`card ${file} is already answered`);
    }
    const stopFix = cards.find((c) => named.includes(c.file) && c.type === "stop-fix");
    if (outcome.result === "not-a-fix" && !stopFix) {
      throw new RecordError("not-a-fix needs a stop-fix card among `cards`");
    }
    if (
      stopFix?.offers?.includes("to-case") &&
      !(stopFix.case && record.drafts.includes(stopFix.case))
    ) {
      throw new RecordError(
        `card ${stopFix.file} offers to-case: name its case draft in \`case:\` and list it in \`drafts\``,
      );
    }
  }
  if (running.name === "review" && (outcome.result === "done" || outcome.result === "redo")) {
    record.review.rounds += 1;
  }

  const finish = (state: "done" | "pending") => {
    running.state = state;
    running.note = outcome.note;
    // Whatever the result, the phase's locks are released by `run record`.
    delete running.needs;
    delete running.locks;
    if (state === "done") {
      running.commit = runner.commit;
      running.finished = runner.now;
    } else {
      delete running.started;
    }
  };
  const stop = (stopped: Stopped, note: string): { record: Record; result: RecordResult } => {
    record.active = null;
    return { record: bump(record), result: { continue: false, stopped, note } };
  };

  switch (outcome.result) {
    case "needs-environment": {
      if (!phaseDef(record.work.mode, running.name)?.locks) {
        throw new RecordError(`${running.name} takes no shared environment`);
      }
      if (running.locks?.length) {
        throw new RecordError(
          `${running.name} already holds ${running.locks.join(", ")}: run the checks, then record their outcome`,
        );
      }
      const needs = outcome.environments ?? [];
      finish("pending");
      running.needs = needs;
      record.events.push({
        at: runner.now,
        phase: running.name,
        what: "needs-environment",
        note: needs.join(", "),
      });
      return { record: bump(record), result: { continue: true } };
    }
    case "done":
      finish("done");
      return { record: bump(record), result: { continue: true } };
    case "redo": {
      const target = outcome.redo as string;
      const from = order.indexOf(target);
      if (from < 0) throw new RecordError(`cannot redo ${target}: not a phase of this work`);
      if (from > here) {
        throw new RecordError(`cannot redo ${target}: it comes after ${running.name}`);
      }
      finish("done");
      if (running.name === "review" && record.review.rounds >= record.review.max) {
        // The round budget is spent: the loop stops and reports.
        record.events.push({
          at: runner.now,
          phase: "review",
          what: "review-budget-spent",
          note: `${record.review.rounds} of ${record.review.max} rounds; not redoing ${target}: ${outcome.note}`,
        });
        return { record: bump(record), result: { continue: true } };
      }
      for (const p of record.phases.slice(from)) {
        if (p.state === "done") p.state = "redo";
        // A skip decided by a phase that is redone is decided again.
        else if (p.state === "skipped" && p.skipped_by && order.indexOf(p.skipped_by) >= from) {
          p.state = "pending";
          delete p.skipped_by;
          delete p.note;
        }
      }
      record.events.push({
        at: runner.now,
        phase: running.name,
        what: "redo",
        note: `${target}: ${outcome.note}`,
      });
      return { record: bump(record), result: { continue: true } };
    }
    case "cards":
    case "not-a-fix":
      finish(
        outcome.result === "cards" && phaseDef(record.work.mode, running.name)?.resumesAfterCards
          ? "pending"
          : "done",
      );
      record.events.push({
        at: runner.now,
        phase: running.name,
        what: outcome.result === "cards" ? "card" : "not-a-fix",
        note: (outcome.cards ?? []).join(", ") || outcome.note,
      });
      return stop(outcome.result === "cards" ? "decision" : "not-a-fix", outcome.note);
    case "blocked":
      finish("pending");
      record.events.push({
        at: runner.now,
        phase: running.name,
        what: "blocked",
        note: outcome.blocker ?? "",
      });
      return stop("blocked", outcome.blocker ?? outcome.note);
    case "waiting":
      finish("pending");
      record.events.push({
        at: runner.now,
        phase: running.name,
        what: "waiting",
        note: outcome.note,
      });
      return stop("waiting", outcome.note);
  }
}
