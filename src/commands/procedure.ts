import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { epicPath } from "../config.js";
import { today } from "../day.js";
import { originDefaultBranch } from "../git.js";
import type { Io } from "../io.js";
import {
  type ProcedureRecord,
  type ProcedureResult,
  procedureMarker,
  procedureRecords,
} from "../procedure.js";
import { parseRunbook } from "../runbook.js";
import { epicFront } from "../spec.js";
import { gitTree } from "../tree.js";
import { workspace } from "../workspace.js";
import { workStatus } from "./status.js";
import { trackerOf } from "./work.js";

export interface ProcedureOptions {
  json: boolean;
  bodyFile?: string | undefined;
  step?: string | undefined;
  result?: string | undefined;
}

const RESULTS: ProcedureResult[] = ["done", "stopped", "finished"];

/**
 * `cupola procedure record <epic> <runbook> --result done|stopped --step <P#>`,
 * or `--result finished`: records one step of the procedure a human is
 * carrying out, or its end, as a Log line on every case of the epic. The epic must be operating,
 * on that procedure.
 */
export async function procedureRecord(
  io: Io,
  epic: string,
  runbook: string,
  opts: ProcedureOptions,
): Promise<number> {
  const result = opts.result as ProcedureResult;
  if (!RESULTS.includes(result)) throw new Error("give --result done, stopped, or finished");
  const step = opts.step;
  if (result === "finished" ? step !== undefined : step === undefined)
    throw new Error(
      result === "finished"
        ? "a finished procedure names no step"
        : `give the step it records: --step <P#>`,
    );
  if (!opts.bodyFile) throw new Error("give the line: --body-file <file>");
  const line = (await readFile(resolve(io.cwd, opts.bodyFile), "utf8")).trim();
  if (line === "" || line.includes("\n")) throw new Error("a Log entry is one line");
  if (line.includes("{{")) throw new Error("the Log entry still has template placeholders ({{…}})");

  // Epics, runbooks, and cases are the hub's.
  const ws = await workspace(io);
  const root = ws.here.isHub ? ws.root : ws.hub.main;
  const now = await workStatus(io, root, ws.config, epic);
  if (now.work.kind !== "epic") throw new Error(`${epic} is not an epic`);
  if (now.status !== "operating" || !now.procedure)
    throw new Error(
      `${epic} is ${now.status}: a procedure is recorded while its epic is operating`,
    );
  if (now.procedure.runbook !== runbook)
    throw new Error(`${epic} carries out ${now.procedure.runbook} now, not ${runbook}`);
  // Operating means agreed: the epic and its runbooks are on origin's default branch.
  const base = await originDefaultBranch(root);
  const agreed = gitTree(root, base ? `refs/remotes/origin/${base}` : "HEAD");
  const path = epicPath(ws.config.paths, epic);
  const { front } = epicFront(path, (await agreed.read(path)) ?? "");
  const bookPath = `${ws.config.paths.runbooks}/${runbook}.md`;
  const raw = await agreed.read(bookPath);
  if (raw === undefined) throw new Error(`no ${bookPath} on origin's default branch`);
  const steps = parseRunbook(raw).steps.map((s) => s.id);
  // Steps are carried out in the runbook's order: the next is the first not done yet.
  const next = steps.find((s) => !now.procedure?.done.includes(s));
  if (step !== undefined) {
    if (!steps.includes(step)) throw new Error(`${runbook} has no step ${step}`);
    if (step !== next)
      throw new Error(
        next
          ? `${runbook} goes on at ${next}, not ${step}: steps are recorded in the runbook's order`
          : `every step of ${runbook} is done: record it finished`,
      );
  } else if (next) {
    throw new Error(`${runbook} is not done: ${next} is next`);
  }

  const tracker = await trackerOf(io);
  const day = await today(io);
  const record = { epic, runbook, ...(step ? { step } : {}), result };
  const marker = procedureMarker(record);
  const what = `epic ${epic}: ${runbook}${step ? ` ${step}` : ""} ${result}`;
  // Run again after a write that reached only some cases: the cases that have it are left alone.
  const latest = (text: string) => procedureRecords([text], epic).at(-1);
  const same = (r: ProcedureRecord | undefined) =>
    r !== undefined && JSON.stringify(r) === JSON.stringify(record);
  const texts = new Map<string, string>();
  for (const c of front.cases) texts.set(c, (await tracker.show(c))?.text ?? "");
  const retry = [...texts.values()].some((t) => same(latest(t)));
  const logged: string[] = [];
  for (const c of front.cases) {
    if (retry && same(latest(texts.get(c) ?? ""))) continue;
    await tracker.log(c, `${day} ${what}: ${line} ${marker}`);
    logged.push(c);
  }
  io.out(
    opts.json
      ? JSON.stringify({ epic, runbook, step, result, logged })
      : `${what}; logged on ${logged.join(", ") || "no case (already recorded)"}`,
  );
  return 0;
}
