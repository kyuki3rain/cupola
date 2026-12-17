import { readFileSync } from "node:fs";
import { loadConfig } from "../config.js";
import { today } from "../day.js";
import type { Io } from "../io.js";
import { templateFile } from "../templates.js";
import { filesTracker } from "../tracker/files.js";
import { trackerFor } from "../tracker/index.js";
import type { Tracker } from "../tracker/tracker.js";
import { caseStep, workEvidence } from "./case.js";
import { criteriaOfText, parseCaseDoc } from "./case-doc.js";
import type { Host } from "./cli-host.js";
import { epicCommand, input, show, type WorkOptions } from "./cli-work.js";
import { appendEvent, type Ctx, eventOf, openCtx } from "./ctx.js";
import { aboutKey, type By, type Candidate, type Event, METHOD } from "./events.js";
import { loadState, refusal, type State } from "./state.js";

/** `cupola case ...`: a need, its works, and the person's judgment of it. */

export interface CaseOptions extends WorkOptions {
  /** `case resolve`: the three judgments. */
  resolved?: boolean | undefined;
  notSolved?: boolean | undefined;
  withdrawn?: boolean | undefined;
  ready?: boolean | undefined;
}

/**
 * The tracker the case documents are kept in: the one the configuration names, or the files
 * tracker in the hub when there is no configuration (a project that has not been set up has
 * nowhere else to put them).
 */
async function trackerOf(io: Io, ctx: Ctx): Promise<Tracker> {
  if (io.tracker) return io.tracker(ctx.root);
  try {
    return await trackerFor(ctx.root, await loadConfig(ctx.root));
  } catch (error) {
    if (/not found/.test((error as Error).message)) return filesTracker(ctx.root);
    throw error;
  }
}

/** The adapter name `case.opened` records, as the tracker's kind says. */
async function adapterName(ctx: Ctx): Promise<string> {
  try {
    return (await loadConfig(ctx.root)).tracker.kind;
  } catch {
    return "files";
  }
}

/** A person's own envelope when `--by` names one, the session's otherwise. */
function actor(ctx: Ctx, opts: WorkOptions): Ctx {
  return opts.by ? { ...ctx, by: { kind: "person", id: opts.by } satisfies By } : ctx;
}

function caseOf(st: State, id: string) {
  const c = st.derived.cases[id];
  if (!c) throw new Error(`no case ${id} in the log (cupola case list)`);
  return c;
}

export async function caseCommand(
  io: Io,
  sub: string | undefined,
  rest: string[],
  opts: CaseOptions,
): Promise<number> {
  switch (sub) {
    case "new":
      return caseNew(io, opts);
    case "show":
      return caseShow(io, rest[0], opts);
    case "list":
      return caseList(io, opts);
    case "link":
    case "unlink":
      return caseLink(io, sub, rest[0], rest[1], opts);
    case "resolve":
      return caseResolve(io, rest[0], opts);
    case "ready":
    case "unready":
      return caseReady(io, sub, rest[0], opts);
    case "template":
      io.out(readFileSync(templateFile("case"), "utf8").trimEnd());
      return 0;
    default:
      throw new Error(
        "case takes new | show <id> | list | ready <case> | unready <case> | link <case> <work> | unlink <case> <work> | resolve <case> | template",
      );
  }
}

/**
 * Files the case in the tracker and opens it in the log. The AI may do this on its own (the
 * envelope records who, and `from` where the need came from); nothing waits on it.
 */
async function caseNew(io: Io, opts: CaseOptions): Promise<number> {
  const ctx = actor(await openCtx(io, opts.session), opts);
  if (ctx.by.kind === "person" && !ctx.trusted(ctx.by.id))
    throw new Error(`${ctx.by.id} is not trusted by the configuration`);
  const text = await input(io, opts.file);
  const doc = parseCaseDoc(text);
  const st = await loadState(ctx, { ingest: false });
  if (st.derived.cases[doc.id]) throw new Error(`case ${doc.id} is open already`);
  const tracker = await trackerOf(io, ctx);
  // A filing that was made but not opened (the log write failed) is resumed, not refused.
  const existing = await tracker.show(doc.id);
  let url: string;
  if (existing) {
    if (existing.text.trim() !== text.trim())
      throw new Error(`case ${doc.id} is already filed in the tracker, with other text`);
    url = existing.url;
  } else url = (await tracker.file(text)).url;
  const from = opts.from ?? (ctx.by.kind === "person" ? "a person's words" : "noticed by the AI");
  if (opts.ready && ctx.by.kind !== "person")
    throw new Error("--ready takes --by <person>: only a person decides a case is to be worked on");
  await appendEvent(
    ctx,
    "case.opened",
    { kind: "case", id: doc.id },
    { tracker: { adapter: await adapterName(ctx), ref: url }, from },
  );
  if (opts.ready) await markReady(io, ctx, doc.id, true);
  show(
    io,
    opts,
    { case: doc.id, title: doc.title, url, criteria: doc.criteria },
    opts.ready
      ? `case ${doc.id} opened and ready (${url}); ${doc.criteria.length} criteria. Next: cupola-epic ${doc.id}`
      : `case ${doc.id} opened in the backlog (${url}); ${doc.criteria.length} criteria; nothing waits on it. Next: a person marks it ready (the ready label, or cupola case ready ${doc.id} --by <person>) to have it worked on, or withdraws it`,
  );
  return 0;
}

/** Everything a person needs to judge the case: its text, state, works, and what they did. */
async function caseShow(io: Io, id: string | undefined, opts: CaseOptions): Promise<number> {
  if (!id) throw new Error("case show takes <case>");
  const ctx = await openCtx(io, opts.session);
  const st = await loadState(ctx);
  const c = caseOf(st, id);
  const doc = await (await trackerOf(io, ctx)).show(id);
  if (!doc) throw new Error(`case ${id} is in the log but not in the tracker`);
  const step = caseStep(st.derived, c);
  const created = new Map(
    st.plain.flatMap((e) => (e.kind === "work.created" ? [[e.work, e.from] as const] : [])),
  );
  const works = c.works.map((w) => {
    const state = st.derived.works[w];
    return {
      id: w,
      kind: state?.kind ?? "unknown",
      state: state?.state ?? "unknown",
      from: created.get(w) ?? "",
      evidence: workEvidence(st.plain, w),
    };
  });
  const value = {
    id,
    title: doc.title,
    url: doc.url,
    text: doc.text,
    criteria: criteriaOfText(doc.text),
    state: c.state,
    outcome: c.outcome ?? null,
    phase: step.phase,
    awaitingResolution: step.phase === "awaiting-resolution",
    works,
    next: { who: step.who, do: step.do, skill: step.skill ?? null },
  };
  const lines = [
    doc.text.trimEnd(),
    "",
    `state: ${c.state}${c.outcome ? ` (${c.outcome})` : ""}; ${step.phase}`,
    ...works.flatMap((w) => [
      `work ${w.id} (${w.kind}): ${w.state}${w.from ? `; from ${w.from}` : ""}`,
      ...w.evidence.map((l) => `  - ${l}`),
    ]),
    `next (${step.who}): ${step.do}${step.skill ? ` — ${step.skill}` : ""}`,
  ];
  show(io, opts, value, lines.join("\n"));
  return 0;
}

async function caseList(io: Io, opts: CaseOptions): Promise<number> {
  const ctx = await openCtx(io, opts.session);
  const st = await loadState(ctx);
  // Titles live in the tracker; a tracker that cannot be reached leaves them out, not the list.
  const titles = new Map<string, string>();
  try {
    for (const c of await (await trackerOf(io, ctx)).list()) titles.set(c.id, c.title);
  } catch {
    // listed without titles
  }
  const cases = Object.values(st.derived.cases).map((c) => {
    const step = caseStep(st.derived, c);
    return {
      id: c.id,
      title: titles.get(c.id) ?? "",
      state: c.state,
      outcome: c.outcome ?? null,
      phase: step.phase,
      works: c.works,
    };
  });
  show(
    io,
    opts,
    { cases },
    cases
      .map(
        (c) =>
          `${c.id}: ${c.state}${c.outcome ? ` (${c.outcome})` : ""}; ${c.phase}${c.works.length > 0 ? `; works: ${c.works.join(", ")}` : ""}${c.title ? ` — ${c.title}` : ""}`,
      )
      .join("\n") || "no cases",
  );
  return 0;
}

async function caseLink(
  io: Io,
  sub: "link" | "unlink",
  id: string | undefined,
  work: string | undefined,
  opts: CaseOptions,
): Promise<number> {
  if (!id || !work) throw new Error(`case ${sub} takes <case> <work>`);
  const ctx = actor(await openCtx(io, opts.session), opts);
  const st = await loadState(ctx, { ingest: false });
  const c = caseOf(st, id);
  if (!st.derived.works[work]) throw new Error(`no work ${work}`);
  if (sub === "link" && c.works.includes(work)) throw new Error(`${work} serves ${id} already`);
  if (sub === "unlink" && !c.works.includes(work)) throw new Error(`${work} does not serve ${id}`);
  if (sub === "link") await readyFirst(io, ctx, st, id);
  const kind = sub === "link" ? "case.linked" : "case.unlinked";
  const about = { kind: "case" as const, id };
  const bad = refusal(st, ctx, eventOf(ctx, kind, about, { work }));
  if (bad) throw new Error(bad);
  await appendEvent(ctx, kind, about, { work });
  show(
    io,
    opts,
    { case: id, work, linked: sub === "link" },
    `${work} ${sub === "link" ? "now serves" : "no longer serves"} ${id}`,
  );
  return 0;
}

/**
 * A person's judgment: is the need met. The tracker is written first and the log second: a
 * failure between them leaves a case the log still calls open, and running the command again
 * finishes it (closing a closed case changes nothing).
 */
async function caseResolve(io: Io, id: string | undefined, opts: CaseOptions): Promise<number> {
  if (!id) throw new Error("case resolve takes <case> --resolved|--not-solved|--withdrawn");
  const chosen = [
    opts.resolved && "met",
    opts.notSolved && "not-met",
    opts.withdrawn && "withdrawn",
  ].filter((o): o is "met" | "not-met" | "withdrawn" => typeof o === "string");
  if (chosen.length !== 1) throw new Error("say one of --resolved, --not-solved, --withdrawn");
  const outcome = chosen[0] as "met" | "not-met" | "withdrawn";
  if (!opts.by)
    throw new Error("case resolve takes --by <person>: a person judges whether the need is met");
  if (outcome !== "met" && !opts.why)
    throw new Error(
      `${outcome === "not-met" ? "not solved" : "withdrawn"} takes --why <the person's words>`,
    );
  const ctx = actor(await openCtx(io, opts.session), opts);
  const st = await loadState(ctx);
  const c = caseOf(st, id);
  const reason = opts.why ?? "";
  const payload = { outcome, reason };
  const about = { kind: "case" as const, id };
  // Checked by the derivation that will judge it: the trust, and that the case is still open.
  const bad = refusal(st, ctx, eventOf(ctx, "case.resolved", about, payload));
  if (bad) throw new Error(`${bad} (${aboutKey(about)})`);
  const tracker = await trackerOf(io, ctx);
  const day = await today(io);
  const label = { met: "resolved", "not-met": "not solved yet", withdrawn: "withdrawn" }[outcome];
  const line = `${day} ${label}${reason ? `: ${reason}` : ""} (${opts.by})`;
  if (outcome === "not-met") await tracker.log(id, line);
  else await tracker.close(id, line, day);
  const event: Event = await appendEvent(ctx, "case.resolved", about, payload);
  const after = (await loadState(ctx, { ingest: false })).derived.cases[id] ?? c;
  show(
    io,
    opts,
    { case: id, outcome, state: after.state, by: opts.by, at: event.at },
    outcome === "not-met"
      ? `case ${id} stays open: not solved yet. Next: cupola-epic ${id} for the rest, or cupola-resolve ${id} again once more work has ended`
      : `case ${id} ${label}. Nothing is waiting on it`,
  );
  return 0;
}

/**
 * `epic new <id> --serves <case>`: the epic is made as before, and each case it serves is linked
 * to it. The cases are checked first, so that nothing is created for a case that is not there.
 * (A link is the same fact as listing the case in `work.created`, and `epic new` need not know.)
 */
export async function epicNewServing(
  io: Io,
  id: string | undefined,
  cases: string[],
  opts: CaseOptions,
  host?: Host,
): Promise<number> {
  const ctx = await openCtx(io, opts.session);
  const st = await loadState(ctx, { ingest: false });
  const asker = actor(ctx, opts);
  for (const c of cases) {
    if (caseOf(st, c).state === "resolved") throw new Error(`case ${c} is resolved already`);
    if (!caseOf(st, c).ready && asker.by.kind !== "person") throw new Error(backlogRefusal(c));
  }
  for (const c of cases) await readyFirst(io, asker, st, c);
  const code = await epicCommand(io, "new", id, opts, host);
  if (code !== 0 || !id) return code;
  for (const c of cases)
    await appendEvent(ctx, "case.linked", { kind: "case", id: c }, { work: id });
  io.out(opts.json ? JSON.stringify({ serves: cases }) : `epic ${id} serves ${cases.join(", ")}`);
  return 0;
}

const backlogRefusal = (c: string) =>
  `case ${c} is in the backlog: a person marks it ready first (the ready label, or cupola case ready ${c} --by <person>), or asks for this work themself (--by <person>)`;

/**
 * Work is linked only to a ready case (docs/model.md, "Case"). A person who asks for work on a
 * backlog case decides by asking: the case is made ready, as their own act, before the link.
 */
async function readyFirst(io: Io, ctx: Ctx, st: State, id: string): Promise<void> {
  if (caseOf(st, id).ready) return;
  if (ctx.by.kind !== "person") throw new Error(backlogRefusal(id));
  await markReady(io, ctx, id, true);
}

/** Records a person's decision, checked as the derivation will judge it, and shows it in the tracker. */
async function markReady(io: Io, ctx: Ctx, id: string, ready: boolean): Promise<void> {
  const st = await loadState(ctx, { ingest: false });
  const kind = ready ? "case.readied" : "case.unreadied";
  const about = { kind: "case" as const, id };
  const bad = refusal(st, ctx, eventOf(ctx, kind, about, {}));
  if (bad) throw new Error(`${bad} (${aboutKey(about)})`);
  await appendEvent(ctx, kind, about, {});
  await (await trackerOf(io, ctx)).mark?.(id, ready);
}

/** `case ready|unready <case> --by <person>`: whether the case is to be worked on. */
async function caseReady(
  io: Io,
  sub: "ready" | "unready",
  id: string | undefined,
  opts: CaseOptions,
): Promise<number> {
  if (!id) throw new Error(`case ${sub} takes <case> --by <person>`);
  if (!opts.by)
    throw new Error(
      `case ${sub} takes --by <person>: only a person decides a case is to be worked on`,
    );
  const ctx = actor(await openCtx(io, opts.session), opts);
  const c = caseOf(await loadState(ctx, { ingest: false }), id);
  if (c.ready === (sub === "ready")) {
    show(
      io,
      opts,
      { case: id, ready: c.ready },
      `case ${id} is ${c.ready ? "ready" : "in the backlog"} already`,
    );
    return 0;
  }
  await markReady(io, ctx, id, sub === "ready");
  show(
    io,
    opts,
    { case: id, ready: sub === "ready" },
    sub === "ready"
      ? `case ${id} is ready. Next: cupola-epic ${id}`
      : `case ${id} is back in the backlog. Nothing is waiting on it`,
  );
  return 0;
}

/** The case a catalog files for a candidate: its id, made from the catalog's and the candidate's. */
export const candidateCaseId = (work: string, candidate: string) => `${work}-${candidate}`;

/**
 * The case document of a case candidate: it says that Cupola filed it while recording a catalog and
 * that nobody has decided anything yet, then what the code does today, why it may not be what was
 * meant, and what it may be instead (how a person would tell it changed).
 */
export function candidateCase(work: string, component: string, c: Candidate): string {
  const line = (s: string) => s.replace(/\s+/g, " ").trim();
  const recorded = c.entries?.length
    ? ` The catalog records it as it is: ${c.entries.join(", ")}.`
    : "";
  const today =
    c.kind === "structure"
      ? `Users of ${component} see nothing of this: it is how the code is built. Today: ${line(c.observed)}`
      : `Today: ${line(c.observed)}`;
  return `---
kind: case
method: ${METHOD}
id: ${candidateCaseId(work, c.id)}
title: ${JSON.stringify(line(c.title))}
---

Filed by Cupola while recording the catalog ${work} of ${component}: a case candidate, in the backlog. Nobody has decided anything about it yet. If what it describes is as intended, withdraw it; if it should change, mark it ready (the \`ready\` label).

## Need

${today}${recorded}

Why it may not be what was meant: ${line(c.why)}

## Solved when

- C1 ${line(c.expected)}
`;
}

/**
 * Files each case candidate of a catalog in the backlog that is not filed yet (a phase recorded
 * again files nothing twice). Returns the cases, filed now or before.
 */
export async function fileCandidates(
  ctx: Ctx,
  work: string,
  component: string,
  candidates: Candidate[],
): Promise<string[]> {
  const ids: string[] = [];
  let tracker: Tracker | undefined;
  for (const c of candidates) {
    const id = candidateCaseId(work, c.id);
    ids.push(id);
    const st = await loadState(ctx, { ingest: false });
    if (st.derived.cases[id]) continue;
    tracker ??= await trackerOf(ctx.io, ctx);
    const text = candidateCase(work, component, c);
    const url = (await tracker.show(id))?.url ?? (await tracker.file(text)).url;
    await appendEvent(
      ctx,
      "case.opened",
      { kind: "case", id },
      {
        tracker: { adapter: await adapterName(ctx), ref: url },
        from: `catalog ${work}: a case candidate`,
      },
    );
  }
  return ids;
}
