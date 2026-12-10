import { readFileSync } from "node:fs";
import type { Io } from "../io.js";
import { type Host, urlSuffix, urlsOf, withUrls } from "./cli-host.js";
import { appendEvent, eventOf, openCtx } from "./ctx.js";
import { epicNew, epicRevise, epicTemplate, parseDecisions } from "./epic.js";
import { aboutKey } from "./events.js";
import {
  parseTarget,
  runAccept,
  runFinish,
  runGate,
  runNextSpec,
  runNextWork,
  runRecord,
  runRecordAccept,
  runRedo,
  runRelease,
  runSync,
} from "./run.js";
import { loadState, refusal } from "./state.js";

/** The commands that make a work move: an epic's creation, the runs, a choice, and the sync. */

export interface WorkOptions {
  json: boolean;
  file?: string | undefined;
  by?: string | undefined;
  session?: string | undefined;
  timeout?: string | undefined;
  interval?: string | undefined;
  from?: string | undefined;
  /** A file holding the person's words, verbatim, in place of `from` (`epic new`). */
  fromFile?: string | undefined;
  /** `run record --with-next`: start the next phase and return what it is given. */
  withNext?: boolean | undefined;
  /** What changed since a refusal, in plain words (`epic revise`). */
  note?: string | undefined;
  reason?: string | undefined;
  why?: string | undefined;
  /** The words (`say`). */
  text?: string | undefined;
  /** Where words came from on a host: `<adapter>:<host id>` (`say`). */
  source?: string | undefined;
  /** The kind of message (`ask`). */
  kind?: string | undefined;
  /** What a rethink does with each spec: `<spec>=keep|redo|drop,...` (`epic revise`). */
  spec?: string | undefined;
  /** What blocks taking in a base (`run sync`). */
  blocked?: string | undefined;
  /** A resource to release (`run release`): `e2e:<environment>` or `catalog:<component>`. */
  resource?: string | undefined;
  /** The decisions file of a catalog (`catalog new`). */
  decisions?: string | undefined;
  /** `name=value` parameters of an operation (`operation new`). */
  params?: string[] | undefined;
}

export async function readStdin(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** What is given in a file, or on stdin. */
export async function input(io: Io, file: string | undefined): Promise<string> {
  return file ? readFileSync(file, "utf8") : await (io.stdin ?? readStdin)();
}

export function show(io: Io, opts: WorkOptions, value: unknown, text: string): void {
  io.out(opts.json ? JSON.stringify(value) : text);
}

export function seconds(v: string | undefined, flag: string, fallback: number): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} takes seconds, not ${v}`);
  return n;
}

export async function syncCommand(io: Io, opts: WorkOptions, host?: Host): Promise<number> {
  const ctx = await openCtx(io, opts.session);
  const st = await loadState(ctx);
  const shown = (await host?.reconcile()) ?? { did: [], urls: {} };
  const lines = [
    ...st.ingested.map((e) => `${e.kind} ${"change" in e ? e.change : ""} (${aboutKey(e.about)})`),
    ...shown.did,
  ];
  // Where each open change is presented, when the host said.
  const presented = Object.values(st.derived.changes)
    .filter((c) => c.status === "open" && shown.urls[c.change])
    .map((c) => `${c.change} (${aboutKey(c.about)}, ${c.gate}): ${shown.urls[c.change]}`);
  show(
    io,
    opts,
    { ingested: st.ingested, did: shown.did, urls: shown.urls },
    lines.length === 0 && presented.length === 0
      ? "nothing new in git or on the host"
      : [...lines, ...presented.map((p) => `presented: ${p}`)].join("\n"),
  );
  return 0;
}

/**
 * A person's choice on an open message. It is checked before it is written, by the derivation
 * that will judge it: the log keeps what does not count, but nobody should write it by mistake.
 */
export async function choose(
  io: Io,
  message: string | undefined,
  option: string | undefined,
  opts: WorkOptions,
): Promise<number> {
  if (!message || !option || !opts.by)
    throw new Error("choose takes <message> <option> --by <person> [--why <text>]");
  const ctx = await openCtx(io, opts.session);
  // A person's own choice: the envelope names them, not the session.
  const own = { ...ctx, by: { kind: "person" as const, id: opts.by } };
  const st = await loadState(ctx);
  const open = st.derived.open.find((m) => m.id === message);
  if (!open) throw new Error(`${message} is not open`);
  const payload = { message, option, ...(opts.why ? { why: opts.why } : {}) };
  const bad = refusal(st, ctx, eventOf(own, "choice.made", open.about, payload));
  if (bad) throw new Error(`${bad} (${open.options.map((o) => o.key).join(", ")})`);
  await appendEvent(own, "choice.made", open.about, payload);
  show(io, opts, { message, option, by: opts.by }, `chose ${option} on ${message}`);
  return 0;
}

export async function epicCommand(
  io: Io,
  sub: string | undefined,
  id: string | undefined,
  opts: WorkOptions,
  host?: Host,
): Promise<number> {
  if (sub === "template") {
    io.out(epicTemplate().trimEnd());
    return 0;
  }
  if ((sub !== "new" && sub !== "revise") || !id)
    throw new Error("epic takes new <id> | revise <id> | template");
  const ctx = await openCtx(io, opts.session);
  const text = await input(io, opts.file);
  if (sub === "new") {
    if (opts.from !== undefined && opts.fromFile !== undefined)
      throw new Error("--from and --from-file are alternatives: give the words one way");
    if (opts.note !== undefined) throw new Error("--note is for `epic revise`");
    // The words as the person wrote them: a file keeps quotes and backticks a shell would eat.
    const from =
      opts.fromFile !== undefined
        ? readFileSync(opts.fromFile, "utf8").replace(/\r?\n$/, "")
        : (opts.from ?? "a request");
    if (from.trim() === "") throw new Error("the person's words (--from-file) are empty");
    const created = await epicNew(ctx, id, text, from);
    const r = withUrls(created, (await host?.reconcile())?.urls ?? {});
    for (const w of r.warnings) io.err(`warning: ${w}`);
    show(
      io,
      opts,
      r,
      `epic ${r.work} created on ${r.branch} (${r.worktree}); G1 is open: ${r.gate}${urlSuffix(urlsOf(r))}`,
    );
  } else {
    if (opts.from !== undefined || opts.fromFile !== undefined)
      throw new Error("--from and --from-file are for `epic new`");
    const revised = await epicRevise(ctx, id, text, parseDecisions(opts.spec), {
      note: opts.note,
    });
    const r = withUrls(revised, (await host?.reconcile())?.urls ?? {});
    for (const w of r.warnings) io.err(`warning: ${w}`);
    show(
      io,
      opts,
      r,
      r.reopened
        ? `epic ${id} revised; G1 opened again: ${r.gate}${urlSuffix(urlsOf(r))}`
        : `epic ${id} revised; G1 is still open`,
    );
  }
  return 0;
}

export async function runCommand(
  io: Io,
  sub: string | undefined,
  target: string | undefined,
  opts: WorkOptions,
  host?: Host,
): Promise<number> {
  if (
    !target ||
    !["next", "record", "release", "finish", "gate", "accept", "sync", "redo"].includes(sub ?? "")
  )
    throw new Error("run takes next|record|release|finish|gate|accept|sync|redo <work>[/<spec>]");
  const { work, spec } = parseTarget(target);
  const needSpec = () => {
    if (!spec) throw new Error(`${sub} takes <work>/<spec>`);
    return spec;
  };
  if (sub === "next" && !spec) {
    const r = await runNextWork(await openCtx(io, opts.session), work);
    show(
      io,
      opts,
      r,
      `${r.work}: ${r.kind}${r.runnable.length > 0 ? ` (${r.runnable.join(", ")})` : ""}${"why" in r.epic ? `; ${String(r.epic.why)}` : ""}${r.finish && "hint" in r.finish ? `\n${r.finish.hint}` : ""}`,
    );
    return 0;
  }
  if (sub === "finish") {
    const r = await runFinish(await openCtx(io, opts.session), work);
    show(
      io,
      opts,
      r,
      [
        r.removed.length === 0 ? "nothing to tidy up" : r.removed.join("\n"),
        ...("hint" in r ? [r.hint] : []),
      ].join("\n"),
    );
    return 0;
  }
  // The right to run and the outcome of a phase belong to a session: it must say which.
  const session = opts.session ?? io.env?.CUPOLA_SESSION;
  if (["next", "record", "gate", "accept", "sync"].includes(sub ?? "") && !session)
    throw new Error(
      `run ${sub} takes --session <id> (or CUPOLA_SESSION): the right to run is held by a session`,
    );
  const ctx = await openCtx(io, session);
  if (sub === "next") {
    const next = await runNextSpec(ctx, work, needSpec(), {
      timeoutSeconds: seconds(opts.timeout, "--timeout", 0),
      intervalSeconds: seconds(opts.interval, "--interval", 5) || 5,
    });
    const r = "opened" in next ? withUrls(next, (await host?.reconcile())?.urls ?? {}) : next;
    show(
      io,
      opts,
      r,
      `${work}/${spec}: ${r.kind}${"phase" in r ? ` ${r.phase}` : "reason" in r ? ` (${r.reason})` : ""}${urlSuffix(urlsOf(r))}`,
    );
    return 0;
  }
  if (sub === "record") {
    let raw: unknown;
    try {
      raw = JSON.parse(await input(io, opts.file));
    } catch (error) {
      throw new Error(`the outcome is not JSON: ${(error as Error).message}`);
    }
    // Without a spec it is the epic's own accept phase.
    const recorded = spec
      ? await runRecord(ctx, work, spec, raw)
      : await runRecordAccept(ctx, work, raw);
    let r = recorded;
    // The next phase comes with what it is given (what `run next` would say), so that nobody asks twice.
    if (opts.withNext && spec && (recorded.next as { kind?: string }).kind === "phase") {
      try {
        const next = await runNextSpec(ctx, work, spec, { timeoutSeconds: 0, intervalSeconds: 5 });
        r = { ...recorded, next };
      } catch (error) {
        io.err(
          `warning: the next phase was not started (${(error as Error).message}); ask \`run next\``,
        );
      }
    }
    show(
      io,
      opts,
      r,
      `recorded ${r.phase}: ${r.outcome}; next: ${(r.next as { kind: string }).kind}`,
    );
    return 0;
  }
  if (sub === "gate") {
    if (spec) throw new Error("gate takes <work>");
    const gate = await runGate(ctx, work, {
      timeoutSeconds: seconds(opts.timeout, "--timeout", 0),
      intervalSeconds: seconds(opts.interval, "--interval", 5) || 5,
    });
    const r = "opened" in gate ? withUrls(gate, (await host?.reconcile())?.urls ?? {}) : gate;
    show(
      io,
      opts,
      r,
      "opened" in r && "message" in r
        ? `${work}: G3 opened: ${r.message}${urlSuffix(urlsOf(r))}`
        : `${work}: ${r.kind}${"reason" in r ? ` (${r.reason})` : ""}`,
    );
    return 0;
  }
  if (sub === "accept") {
    if (spec) throw new Error("accept takes <work>");
    const r = await runAccept(ctx, work, {
      timeoutSeconds: seconds(opts.timeout, "--timeout", 0),
      intervalSeconds: seconds(opts.interval, "--interval", 5) || 5,
    });
    show(io, opts, r, `${work}: ${r.kind}${"reason" in r ? ` (${r.reason})` : ""}`);
    return 0;
  }
  if (sub === "sync") {
    const r = await runSync(ctx, work, spec, { blocked: opts.blocked });
    show(
      io,
      opts,
      r,
      r.kind === "conflict"
        ? `conflict in ${(r as { files: string[] }).files.join(", ")}`
        : `${target}: ${r.kind}`,
    );
    return 0;
  }
  if (sub === "redo") {
    const r = await runRedo(ctx, work, needSpec(), { from: opts.from, reason: opts.reason });
    show(io, opts, r, `${target} goes back to ${r.from}`);
    return 0;
  }
  const r = await runRelease(ctx, work, spec, {
    reason: opts.reason,
    session: opts.session,
    resource: opts.resource,
  });
  show(
    io,
    opts,
    r,
    r.released.length === 0 ? "nothing was held" : `released ${r.released.join(", ")}`,
  );
  return 0;
}
