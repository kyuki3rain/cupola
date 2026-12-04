import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadConfig } from "../config.js";
import { today } from "../day.js";
import { parseFrontMatter } from "../frontmatter.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { trackerFor } from "../tracker/index.js";
import { fromDraft, type Tracker } from "../tracker/tracker.js";
import { workspace } from "../workspace.js";
import { caseStatus, judgedEpics, notSolvedMarker } from "./status.js";

export interface WorkOptions {
  json: boolean;
  bodyFile?: string | undefined;
  /** close: the case needs no work, and no epic works on it. */
  withoutEpic?: boolean;
}

export async function trackerOf(io: Io): Promise<Tracker> {
  // Cases live in the hub: from another repository, through the hub's checkout.
  const ws = await workspace(io);
  const root = ws.here.isHub ? ws.root : ws.hub.main;
  return io.tracker ? io.tracker(root) : await trackerFor(root, ws.config);
}

/** `cupola work list`: every case, open and closed, so that duplicates can be looked for. */
export async function workList(io: Io, opts: WorkOptions): Promise<number> {
  const cases = await (await trackerOf(io)).list();
  if (opts.json) io.out(JSON.stringify({ cases }));
  else for (const c of cases) io.out(`${c.open ? "open  " : "closed"} ${c.id} — ${c.title}`);
  return 0;
}

/** `cupola work show <case>`: the case document, as Markdown with front matter. */
export async function workShow(io: Io, id: string, opts: WorkOptions): Promise<number> {
  const found = await (await trackerOf(io)).show(id);
  if (!found) throw new Error(`no case ${id}`);
  io.out(opts.json ? JSON.stringify(found) : found.text.trimEnd());
  return 0;
}

/**
 * `cupola work file --body-file <case.md>`: files a case. A case draft from a
 * run is accepted as it is: its draft keys are dropped and `filed` is set.
 */
export async function workFile(io: Io, opts: WorkOptions): Promise<number> {
  if (!opts.bodyFile) throw new Error("give the case: --body-file <file>");
  const text = await readFile(resolve(io.cwd, opts.bodyFile), "utf8");
  const doc = parseFrontMatter(text).data.draft === true ? fromDraft(text, await today(io)) : text;
  const filed = await (await trackerOf(io)).file(doc);
  io.out(opts.json ? JSON.stringify(filed) : `filed ${filed.id}: ${filed.url}`);
  return 0;
}

async function oneLine(io: Io, opts: WorkOptions): Promise<string> {
  if (!opts.bodyFile) throw new Error("give the line: --body-file <file>");
  const line = (await readFile(resolve(io.cwd, opts.bodyFile), "utf8")).trim();
  if (line === "" || line.includes("\n")) throw new Error("a Log entry is one line");
  if (line.includes("{{")) throw new Error("the Log entry still has template placeholders ({{…}})");
  return line;
}

/** `cupola work log <case> --body-file <f>`: appends one dated line to the case's Log. */
export async function workLog(io: Io, id: string, opts: WorkOptions): Promise<number> {
  const line = await oneLine(io, opts);
  await (await trackerOf(io)).log(id, `${await today(io)} ${line}`);
  io.out(opts.json ? JSON.stringify({ logged: id }) : `logged on ${id}`);
  return 0;
}

/**
 * `cupola work close <case> --body-file <f>`: resolution found the problem gone. The
 * human's words go to the Log, and the case is closed.
 */
export async function workClose(io: Io, id: string, opts: WorkOptions): Promise<number> {
  const line = await oneLine(io, opts);
  const root = await repoRoot(io.cwd);
  const found = await caseStatus(io, root, await loadConfig(root), id);
  if (!found) throw new Error(`no case ${id}`);
  const caseId = found.work.id;
  const ready = opts.withoutEpic ? "open" : "awaiting-resolution";
  if (found.status !== "resolved" && found.status !== ready) {
    throw new Error(
      opts.withoutEpic
        ? `${caseId} is ${found.status}: only a case no epic works on is closed without one`
        : `${caseId} is ${found.status}: a case is closed at resolution, once its epics are done (one that needs no work: --without-epic)`,
    );
  }
  const day = await today(io);
  const closed =
    found.status === "resolved"
      ? false
      : await (await trackerOf(io)).close(
          caseId,
          `${day} resolved${opts.withoutEpic ? " without an epic" : ""}: ${line}`,
          day,
        );
  io.out(
    opts.json
      ? JSON.stringify({ closed: caseId, already: !closed })
      : closed
        ? `closed ${caseId}`
        : `${caseId} was closed already`,
  );
  return 0;
}

/**
 * `cupola work reopen <case> --body-file <f>`: resolution found the problem not gone.
 * The reason goes to the Log with the epics judged, which then no longer
 * count, so the case is open again.
 */
export async function workReopen(io: Io, id: string, opts: WorkOptions): Promise<number> {
  const line = await oneLine(io, opts);
  const root = await repoRoot(io.cwd);
  const found = await caseStatus(io, root, await loadConfig(root), id);
  if (!found) throw new Error(`no case ${id}`);
  const caseId = found.work.id;
  // Its epics and executions alike: the marker names each work judged.
  const judgedBefore = judgedEpics((await (await trackerOf(io)).show(caseId))?.text ?? "");
  const epics = [
    ...(found.epics ?? []),
    ...(found.executions ?? []).flatMap((e) =>
      e.id ? [{ id: e.id, status: e.status, judged: judgedBefore.has(e.id) }] : [],
    ),
  ];
  // Run again after a lost answer: every done epic is judged, and the case is open.
  if (found.status === "open" && epics.some((e) => e.status === "done" && e.judged)) {
    const left = epics.filter((e) => e.status === "done" && !e.judged);
    if (left.length === 0) {
      io.out(opts.json ? JSON.stringify({ reopened: caseId, epics: [] }) : `${caseId} is open`);
      return 0;
    }
  }
  if (found.status !== "awaiting-resolution") {
    throw new Error(
      `${caseId} is ${found.status}: a case is judged at resolution, once all its epics are done`,
    );
  }
  const judged = epics.filter((e) => e.status === "done" && !e.judged).map((e) => e.id);
  await (await trackerOf(io)).log(
    caseId,
    `${await today(io)} not solved yet after ${judged.join(", ")}: ${line} ${notSolvedMarker(judged)}`,
  );
  io.out(opts.json ? JSON.stringify({ reopened: caseId, epics: judged }) : `reopened ${caseId}`);
  return 0;
}
