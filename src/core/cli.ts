import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { version } from "../version.js";
import { choose, epicCommand, readStdin, runCommand, syncCommand } from "./cli-work.js";
import { CONDITIONS, parseCondition } from "./conditions.js";
import { openCtx } from "./ctx.js";
import { type Derived, whoseTurn, within } from "./derive.js";
import {
  type About,
  aboutKey,
  type By,
  type Event,
  KINDS_WITH_ID,
  METHOD,
  parseAboutKey,
  parseEvent,
} from "./events.js";
import { type Log, openLog } from "./log.js";
import { loadState } from "./state.js";
import { type Step, stepsOf } from "./steps.js";
import { trustFrom } from "./trust.js";
import { waitUntil } from "./wait.js";

export { trustFrom };

/**
 * The group the commands are under while the old method still owns the top
 * level (`cupola core status`). Renamed to the top level in one place later.
 */
export const CORE_GROUP = "core";

export interface CoreOptions {
  json: boolean;
  file?: string | undefined;
  until?: string | undefined;
  by?: string | undefined;
  session?: string | undefined;
  timeout?: string | undefined;
  interval?: string | undefined;
  /** Where an epic came from (`epic new`). */
  from?: string | undefined;
  /** Why a person releases someone else's lock, or chooses an option. */
  reason?: string | undefined;
  why?: string | undefined;
}

/** Exit code of a wait that timed out. */
export const EXIT_TIMEOUT = 2;
const INTERVAL_S = 5;

const USAGE = `Usage: cupola ${CORE_GROUP} <command>

  append [--file <file>] [--by <person>]   An event as JSON on stdin or in the file
  status [<about>]                         Whose turn it is, the next step of each work, open messages
  sync                                     Read merges from git into the log
  wait --until <condition> [--timeout <s>] [--interval <s>]
  choose <message> <option> --by <person> [--why <text>]
  epic new <id> [--file <epic.md>] [--from <text>]   Create an epic on its branch and open G1
  epic revise <id> [--file <epic.md>]      Rewrite a draft epic (before G1)
  epic template                            The epic template
  run next <work>                          The session level: each spec and what it needs
  run next <work>/<spec> --session <id> [--timeout <s>] [--interval <s>]
                                           The spec level: the next phase, or why none
  run record <work>/<spec> --session <id> [--file <outcome.json>]
  run release <work>/<spec> [--session <id>] [--reason <text>]
  run finish <work>                        Tidy up the worktrees and branches no longer needed

Conditions:
${CONDITIONS.map(([c, what]) => `  ${c}  ${what}`).join("\n")}`;

export async function coreCommand(io: Io, args: string[], opts: CoreOptions): Promise<number> {
  const [sub, ...rest] = args;
  // The hub is the repository here for now; finding it from a component's checkout comes with the move to the top level.
  const log = async () => openLog(await logRoot(io));
  switch (sub) {
    case "append":
      return append(io, await log(), opts);
    case "status":
      return status(io, rest[0], opts);
    case "wait":
      return wait(io, await log(), opts);
    case "sync":
      return syncCommand(io, opts);
    case "choose":
      return choose(io, rest[0], rest[1], opts);
    case "epic":
      return epicCommand(io, rest[0], rest[1], opts);
    case "run":
      return runCommand(io, rest[0], rest[1], opts);
    default:
      io.err(USAGE);
      return 1;
  }
}

async function logRoot(io: Io): Promise<string> {
  return repoRoot(io.cwd);
}

function session(io: Io, opts: CoreOptions): string {
  return opts.session ?? io.env?.CUPOLA_SESSION ?? "cli";
}

async function append(io: Io, log: Log, opts: CoreOptions): Promise<number> {
  const raw = opts.file ? readFileSync(opts.file, "utf8") : await (io.stdin ?? readStdin)();
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch (error) {
    throw new Error(`the event is not JSON: ${(error as Error).message}`);
  }
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new Error("the event is a JSON object");
  const given = input as Record<string, unknown>;
  const by: By = opts.by
    ? { kind: "person", id: opts.by }
    : { kind: "ai", session: session(io, opts), cli: version() };
  const filled: Record<string, unknown> = {
    at: (io.now?.() ?? new Date()).toISOString(),
    by,
    via: { kind: "session", session: session(io, opts) },
    method: METHOD,
    ...given,
  };
  // Things others refer to are given an ID when the writer leaves it out.
  if (KINDS_WITH_ID.includes(filled.kind as Event["kind"]) && filled.id === undefined)
    filled.id = randomBytes(4).toString("hex");
  let event: Event;
  try {
    event = parseEvent(filled);
  } catch (error) {
    if (error instanceof z.ZodError)
      throw new Error(`not a valid event:\n${z.prettifyError(error)}`);
    throw error;
  }
  const { commit } = await log.append(event);
  const id = "id" in event ? event.id : undefined;
  io.out(
    opts.json
      ? JSON.stringify({ commit, event })
      : `appended ${event.kind}${id ? ` ${id}` : ""} (${commit.slice(0, 8)})`,
  );
  return 0;
}

async function status(io: Io, about: string | undefined, opts: CoreOptions): Promise<number> {
  let scope: About | undefined;
  if (about !== undefined) {
    scope = parseAboutKey(about);
    if (!scope)
      throw new Error(
        `${about} is not an about (project, case:<id>, work:<id>, spec:<work>/<spec>)`,
      );
  }
  const ctx = await openCtx(io, opts.session);
  const st = await loadState(ctx);
  const d = st.derived;
  const turn = whoseTurn(d, scope);
  const steps = (await stepsOf(ctx, st)).filter(
    (s) => scope === undefined || within({ kind: "work", id: s.work }, scope),
  );
  if (opts.json) {
    io.out(JSON.stringify({ scope: about ?? null, ...d, turn, steps }));
    return 0;
  }
  for (const line of describe(d, scope, turn, steps)) io.out(line);
  return 0;
}

function describe(
  d: Derived,
  scope: About | undefined,
  turn: ReturnType<typeof whoseTurn>,
  steps: Step[],
): string[] {
  const out: string[] = [];
  const who = [turn.persons.length > 0 ? "a person's" : undefined, turn.ai ? "the AI's" : undefined]
    .filter(Boolean)
    .join(" and ");
  out.push(`turn: ${who}`);
  const n = turn.next;
  out.push(
    `next: ${
      n.kind === "person"
        ? `${n.message.addressee ?? "anyone trusted"} answers ${n.message.id}: ${n.message.text}`
        : n.kind === "ai"
          ? n.step === "talk"
            ? `cupola-talk (${n.words.length} words to read)`
            : n.step === "hold-question"
              ? `the AI asks the hold question of ${n.work}`
              : "the AI continues the work"
          : "nothing"
    }`,
  );
  for (const s of steps)
    out.push(
      `step (${s.who}${s.spec ? `, ${s.work}/${s.spec}` : `, ${s.work}`}): ${s.do}${s.skill ? ` ${s.skill}` : ""}`,
    );
  const open = [...turn.persons, ...turn.nonBlocking].sort((a, b) => a.seq - b.seq);
  if (open.length > 0) out.push("open messages:");
  for (const m of open) {
    const options = m.options
      .map((o) => (o.key === m.recommendation ? `${o.key}*` : o.key))
      .join(", ");
    out.push(
      `  ${m.blocking ? "blocking" : "open"} ${m.id} (${m.messageKind}, ${aboutKey(m.about)}${m.addressee ? `, to ${m.addressee}` : ""}): ${m.text} [${options}]`,
    );
  }
  const inScope = (id: string) =>
    scope === undefined ||
    aboutKey(scope) === `work:${id}` ||
    (scope.kind === "spec" && scope.work === id);
  for (const w of Object.values(d.works).filter((w) => inScope(w.id))) {
    out.push(`${w.kind} ${w.id} [${w.component}]: ${w.state}`);
    for (const s of Object.values(w.specs)) out.push(`  spec ${s.id}: ${s.state}`);
  }
  if (scope === undefined || scope.kind === "case")
    for (const c of Object.values(d.cases).filter(
      (c) => scope === undefined || (scope.kind === "case" && scope.id === c.id),
    ))
      out.push(`case ${c.id}: ${c.state}${c.outcome ? ` (${c.outcome})` : ""}`);
  for (const [resource, l] of Object.entries(d.locks)) {
    const who = (by: By) => (by.kind === "person" ? by.id : by.session);
    out.push(
      `${resource}: held by ${who(l.holder.by)} since ${l.holder.at}${l.waiting.length > 0 ? `; waiting: ${l.waiting.map((r) => who(r.by)).join(", ")}` : ""}`,
    );
  }
  for (const r of d.rejected) out.push(`not counted: ${r.kind} #${r.seq}: ${r.reason}`);
  return out;
}

async function wait(io: Io, log: Log, opts: CoreOptions): Promise<number> {
  if (!opts.until) throw new Error(`wait takes --until <condition>\n\n${USAGE}`);
  const condition = parseCondition(opts.until);
  const seconds = (v: string | undefined, flag: string) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} takes seconds, not ${v}`);
    return n;
  };
  const timeout = seconds(opts.timeout, "--timeout");
  const interval = seconds(opts.interval, "--interval") ?? INTERVAL_S;
  const result = await waitUntil(log, condition, {
    trusted: trustFrom(io.env),
    ...(timeout === undefined ? {} : { timeoutMs: timeout * 1000 }),
    intervalMs: interval * 1000,
    ...(io.sleep ? { sleep: io.sleep } : {}),
    ...(io.now ? { now: () => (io.now as () => Date)().getTime() } : {}),
  });
  io.out(
    opts.json
      ? JSON.stringify({ until: opts.until, held: result.held })
      : result.held
        ? `holds: ${opts.until}`
        : `timed out; still not: ${opts.until}`,
  );
  return result.held ? 0 : EXIT_TIMEOUT;
}
