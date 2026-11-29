/**
 * How far an epic's procedures have run. Each step a
 * human carries out is recorded as a Log line on every case of the epic, with
 * a marker; the status is derived from those lines and never stored.
 */

export type ProcedureResult = "done" | "stopped" | "finished";

export interface ProcedureRecord {
  epic: string;
  runbook: string;
  /** The step; none for `finished`, which closes the procedure. */
  step?: string;
  result: ProcedureResult;
}

const MARKER = /<!--\s*cupola:procedure\s+(\{.*?\})\s*-->/g;

/** The marker `cupola procedure record` appends to the Log line. */
export function procedureMarker(r: ProcedureRecord): string {
  const { epic, runbook, step, result } = r;
  return `<!-- cupola:procedure ${JSON.stringify({ epic, runbook, ...(step ? { step } : {}), result })} -->`;
}

/**
 * The records of one epic, in the order they were written. Every case of the
 * epic carries the same lines; when a write reached only some of them, the
 * case with the most records has them all.
 */
export function procedureRecords(caseTexts: string[], epic: string): ProcedureRecord[] {
  let best: ProcedureRecord[] = [];
  for (const text of caseTexts) {
    const out: ProcedureRecord[] = [];
    for (const m of text.matchAll(MARKER)) {
      let r: Partial<ProcedureRecord>;
      try {
        r = JSON.parse(m[1] ?? "{}") as Partial<ProcedureRecord>;
      } catch {
        continue; // a marker edited by hand: it records nothing
      }
      if (r.epic !== epic || typeof r.runbook !== "string") continue;
      if (r.result !== "done" && r.result !== "stopped" && r.result !== "finished") continue;
      out.push({
        epic,
        runbook: r.runbook,
        ...(typeof r.step === "string" ? { step: r.step } : {}),
        result: r.result,
      });
    }
    if (out.length > best.length) best = out;
  }
  return best;
}

export interface ProcedureState {
  /** The first procedure not finished, in the epic's order; none when all are. */
  runbook: string;
  /** Steps recorded done, in order. */
  done: string[];
  /** The step it stopped at, when the last record of this procedure is a stop. */
  stopped?: string;
}

/** The procedure to carry out next, or undefined when every one is finished. */
export function currentProcedure(
  procedures: string[],
  records: ProcedureRecord[],
): ProcedureState | undefined {
  for (const runbook of procedures) {
    const own = records.filter((r) => r.runbook === runbook);
    if (own.some((r) => r.result === "finished")) continue;
    const last = own.at(-1);
    const done = own.filter((r) => r.result === "done" && r.step).map((r) => r.step as string);
    return {
      runbook,
      done: [...new Set(done)],
      ...(last?.result === "stopped" && last.step ? { stopped: last.step } : {}),
    };
  }
  return undefined;
}
