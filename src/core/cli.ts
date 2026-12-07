import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { version } from "../version.js";
import { CONDITIONS, parseCondition } from "./conditions.js";
import { type Derived, type DeriveInput, derive, whoseTurn } from "./derive.js";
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
import { sync } from "./sync.js";
import { waitUntil } from "./wait.js";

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
}

/** Exit code of a wait that timed out. */
export const EXIT_TIMEOUT = 2;
const INTERVAL_S = 5;

const USAGE = `Usage: cupola ${CORE_GROUP} append [--file <file>] [--by <person>] | status [<about>] [--json] | wait --until <condition> [--timeout <s>] [--interval <s>]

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
      return status(io, await log(), rest[0], opts);
    case "wait":
      return wait(io, await log(), opts);
    default:
      io.err(USAGE);
      return 1;
  }
}

async function logRoot(io: Io): Promise<string> {
  return repoRoot(io.cwd);
}

/**
 * Whose words and choices count. Stage 1 has no configuration of it: the
 * people in `CUPOLA_TRUSTED` (comma separated), or everyone when it is unset.
 */
export function trustFrom(env: NodeJS.ProcessEnv | undefined): DeriveInput["trusted"] {
  const list = env?.CUPOLA_TRUSTED?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list === undefined || list.length === 0 ? () => true : (person) => list.includes(person);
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

async function readStdin(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function status(
  io: Io,
  log: Log,
  about: string | undefined,
  opts: CoreOptions,
): Promise<number> {
  let scope: About | undefined;
  if (about !== undefined) {
    scope = parseAboutKey(about);
    if (!scope)
      throw new Error(
        `${about} is not an about (project, case:<id>, work:<id>, spec:<work>/<spec>)`,
      );
  }
  const { events } = await sync(log);
  const d = derive(
    events.map((e) => e.event),
    { trusted: trustFrom(io.env) },
  );
  const turn = whoseTurn(d, scope);
  if (opts.json) {
    io.out(JSON.stringify({ scope: about ?? null, ...d, turn }));
    return 0;
  }
  for (const line of describe(d, scope, turn)) io.out(line);
  return 0;
}

function describe(
  d: Derived,
  scope: About | undefined,
  turn: ReturnType<typeof whoseTurn>,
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
