import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { adapterRun, warn, withAdapters } from "../adapters/wiring.js";
import { changeOpen } from "../commands/change.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { version } from "../version.js";
import { checkoutBehind } from "./behind.js";
import { type CaseStep, caseStep } from "./case.js";
import { adrCommand } from "./cli-adr.js";
import { caseCommand, epicNewServing } from "./cli-case.js";
import { catalogCommand, runRouted } from "./cli-catalog.js";
import { gateUrls, type Host, type HostReport, withHost } from "./cli-host.js";
import { operationCommand } from "./cli-operation.js";
import { ask, changeClosed, interpret, say } from "./cli-talk.js";
import { choose, epicCommand, readStdin, syncCommand } from "./cli-work.js";
import { CONDITIONS, parseCondition } from "./conditions.js";
import { openCtx } from "./ctx.js";
import { type Derived, whoseTurn, within } from "./derive.js";
import { runbookTemplate } from "./epic.js";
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
import { waitingLabels } from "./labels.js";
import { type Log, openLog } from "./log.js";
import { loadState } from "./state.js";
import { type Step, stepsOf } from "./steps.js";
import { trustAt, trustFrom } from "./trust.js";
import { waitUntil } from "./wait.js";

export { trustFrom };

export interface FlowOptions {
  json: boolean;
  file?: string | undefined;
  until?: string | undefined;
  by?: string | undefined;
  session?: string | undefined;
  timeout?: string | undefined;
  interval?: string | undefined;
  /** Where an epic came from (`epic new`). */
  from?: string | undefined;
  /** A file with the person's words, verbatim, in place of `from` (`epic new`). */
  fromFile?: string | undefined;
  /** What changed since a refusal, in plain words (`epic revise`). */
  note?: string | undefined;
  /** Why a person releases someone else's lock, or chooses an option. */
  reason?: string | undefined;
  why?: string | undefined;
  text?: string | undefined;
  source?: string | undefined;
  kind?: string | undefined;
  spec?: string | undefined;
  /** What blocks taking in a base: a conflict about behavior (`run sync`). */
  blocked?: string | undefined;
  /** A resource to release: `e2e:<environment>` (`run release`). */
  resource?: string | undefined;
  /** The judgment of `case resolve`. */
  resolved?: boolean | undefined;
  notSolved?: boolean | undefined;
  withdrawn?: boolean | undefined;
  /** `case new --ready`: the person who asked for it decided it is to be worked on. */
  ready?: boolean | undefined;
  /** `run record --with-next`: start the next phase and return what it is given. */
  withNext?: boolean | undefined;
  /** The cases an epic or a catalog serves (`epic new`, `catalog new`), one flag each. */
  serves?: string[] | undefined;
  /** The decisions file of a catalog (`catalog new`). */
  decisions?: string | undefined;
  /** `name=value`, one flag each (`operation new`). */
  params?: string[] | undefined;
  /** What a decision record applies to (`adr list`). */
  appliesTo?: string[] | undefined;
  /** The title and description file of a change (`change open`). */
  title?: string | undefined;
  bodyFile?: string | undefined;
}

/** Exit code of a wait that timed out. */
export const EXIT_TIMEOUT = 2;
const INTERVAL_S = 10;
/** A wait that finds nothing new slows down to this between readings. */
const MAX_INTERVAL_S = 300;
/** Readings that fail are borne this long (the network may be gone for a while) before a wait gives up. */
const BEAR_FAILURES_S = 600;

export const FLOW_USAGE = `  append [--file <file>] [--by <person>]   An event as JSON on stdin or in the file
  status [<about>] [--by <person>]         Whose turn it is, the next step, words to read, open messages (--by: that person's turn)
  say <about> --by <person> [--text <text>] [--source <adapter>:<host id>]
                                           Record a person's words (text on stdin when no --text); they have no effect
  interpret <words> [--file <reading.json>]
                                           Record how the AI read the words: a reply, or a proposal shown back to confirm
  ask <about> [--kind question|hold-question|no-go-follow-up] [--file <message.json>]
                                           An AI to person message (details as JSON)
  change closed <change> --by <person>     A change closed by hand: a hold by that person
  change open <branch> --title <title> --body-file <file>
                                           Push the branch and open a change for it, against the default branch (setup work, ADRs: no gate)
  sync                                     Read merges from git into the log
  wait --until <condition> [--timeout <s>] [--interval <s>]
  choose <message> <option> --by <person> [--why <text>]
                                           A person's choice; a departure from the recommendation, and a stop, take --why
  case template                            The case template
  case new [--file <case.md>] [--from <text>] [--by <person> [--ready]]
                                           File a case in the backlog (the AI may; --by: a person did; --ready: and decided it is to be worked on)
  case ready|unready <case> --by <person>  A person decides the case is to be worked on, or takes it back (on GitHub: the ready label)
  case show <case>                         The case's text, state, works, and what they delivered (the evidence)
  case list                                Every case and where it stands
  case link|unlink <case> <work> [--by <person>]
                                           Tie a work to a case, or untie it (a backlog case only with --by: the person's asking makes it ready)
  case resolve <case> --by <person> --resolved|--not-solved|--withdrawn [--why <text>]
                                           A person's judgment (not solved and withdrawn take --why)
  epic new <id> [--file <epic.md>] [--from <text> | --from-file <words.txt>] [--serves <case>]...
                                           Create an epic on its branch and open G1 (--from-file: the person's words verbatim, safe for quotes and backticks)
  epic revise <id> [--file <epic.md>] [--note <what changed>] [--spec <spec>=keep|redo|drop,...]
                                           Rewrite a draft epic (before G1, or after a rethink: a decision per spec); after a No-Go or a rethink, --note says in plain words what changed (the reopened gate shows it)
  epic template                            The epic template
  adr pending                              The choices that departed from the recommendation and have no ADR yet
  adr list [--applies-to <x>[,<y>...]]     The decision records, newest first, derived from their front matter
  runbook template                         The runbook template (what a spec delivered by operation writes)
  catalog new <component> [--decisions <file>] [--from <text>] [--serves <case>]...
                                           A catalog of one component's behavior as it is (passes only G2; its run takes the catalog of the component)
  operation new <runbook> --by <person> [--param <name>=<value>]...
                                           A person creates an operation from a released runbook, with its parameters (refused for an unreleased one)
  operation show <operation>               Its runbook's steps with the parameters put in, each result, the departures, whose turn
  operation start <operation> --by <person>
                                           A person starts it, or takes it up again (refused while it waits for the one before it)
  operation step <operation> [--file <step.json>] [--by <person>]
                                           Record a step: result (ok|failed|stopped|undone), checks, a departure with its reason, propose; a failure opens a blocking message
  catalog template|decisions               The template of a catalog's area file; the template of the decisions a run is given
  run next <work>                          The session level: each spec and what it needs (a catalog: --session <id>, its one runner: the next phase)
  run next <work>/<spec> --session <id> [--timeout <s>] [--interval <s>]
                                           The spec level: the next phase, or why none
  run record <work>/<spec> --session <id> [--file <outcome.json>] [--with-next]
                                           A phase's outcome; without a spec (record <work>), the epic's accept phase
  run release <work>[/<spec>] [--session <id>] [--resource e2e:<environment>|catalog:<component>] [--reason <text>]
                                           A person's command: free a holder whose session is gone (--reason is kept). A waiter frees a holder that is provably dead by itself, and asks a person about one that is only stale; the AI never runs this
  run accept <work> --session <id> [--timeout <s>]
                                           Once every spec passed G2 (an epic with several specs): the accept phase, before G3
  run gate <work> --session <id> [--timeout <s>]
                                           Once every spec passed G2 (an epic with several specs): take the default branch in and open G3
  run sync <work>[/<spec>] --session <id> [--blocked <text>]
                                           Finish taking in a base that stopped on conflicts (resolved and staged); --blocked: it is a conflict in behavior
  run redo <work>/<spec> [--from <phase>] --reason <text>
                                           After a refused G3: send a spec back to a phase
  run finish <work>                        Tidy up the worktrees and branches no longer needed (all of a stopped work's)`;

/** What \`wait --until\` takes. */
export const CONDITIONS_USAGE = CONDITIONS.map(([c, what]) => `  ${c}  ${what}`).join("\n");

export async function flowCommand(io: Io, args: string[], opts: FlowOptions): Promise<number> {
  const [sub, ...rest] = args;
  const log = async () => openLog(await logRoot(io));
  switch (sub) {
    case "append":
      return append(io, await log(), opts);
    case "status":
      return withHost(io, (host) => status(io, rest[0], opts, host));
    case "wait":
      return wait(io, await log(), opts);
    case "sync":
      return withHost(io, (host) => syncCommand(io, opts, host));
    case "choose":
      return choose(io, rest[0], rest[1], opts);
    case "say":
      return say(io, rest[0], opts);
    case "interpret":
      return interpret(io, rest[0], opts);
    case "ask":
      return ask(io, rest[0], opts);
    case "change":
      if (rest[0] === "open") return changeOpen(io, rest[1], opts);
      if (rest[0] !== "closed") throw new Error("change takes open <branch> | closed <change>");
      return changeClosed(io, rest[1], opts);
    case "case":
      return withAdapters(io, () => caseCommand(io, rest[0], rest.slice(1), opts));
    case "epic":
      if (rest[0] === "new" && opts.serves && opts.serves.length > 0)
        return withHost(io, (host) => epicNewServing(io, rest[1], opts.serves ?? [], opts, host), {
          ingestAlongside: true,
        });
      return withHost(io, (host) => epicCommand(io, rest[0], rest[1], opts, host), {
        ingestAlongside: rest[0] === "new",
      });
    case "operation":
      return operationCommand(io, rest[0], rest.slice(1), opts);
    case "catalog":
      return catalogCommand(io, rest[0], rest.slice(1), opts);
    case "run":
      return rest[0] === "next" || rest[0] === "gate" || rest[0] === "accept"
        ? withHost(io, (host) => runRouted(io, rest[0], rest[1], opts, host))
        : runRouted(io, rest[0], rest[1], opts);
    case "adr":
      return adrCommand(io, rest[0], opts);
    case "runbook":
      if (rest[0] !== "template") throw new Error("runbook takes template");
      io.out(runbookTemplate().trimEnd());
      return 0;
    default:
      throw new Error(`unknown command ${sub ?? ""}`);
  }
}

async function logRoot(io: Io): Promise<string> {
  return repoRoot(io.cwd);
}

function session(io: Io, opts: FlowOptions): string {
  return opts.session ?? io.env?.CUPOLA_SESSION ?? "cli";
}

async function append(io: Io, log: Log, opts: FlowOptions): Promise<number> {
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

/**
 * What `status` is asked about: a full about (`work:<id>`), or, when it is unambiguous, a bare work
 * id (`<epic>`) or a spec as `<work>/<spec>`.
 */
export function checkAbout(about: string): void {
  if (!parseAboutKey(about) && !/^[\w.@/-]+$/.test(about))
    throw new Error(`${about} is not an about (project, case:<id>, work:<id>, spec:<work>/<spec>)`);
}

export function readScope(about: string, d: Derived): About {
  const full = parseAboutKey(about);
  if (full) return full;
  const [work, spec] = about.split("/");
  if (work && spec !== undefined && d.works[work]?.specs[spec]) return { kind: "spec", work, spec };
  if (!about.includes("/") && d.works[about]) return { kind: "work", id: about };
  throw new Error(
    `${about} is not an about (project, case:<id>, work:<id>, spec:<work>/<spec>), and no work or spec has that name`,
  );
}

async function status(
  io: Io,
  about: string | undefined,
  opts: FlowOptions,
  host: Host,
): Promise<number> {
  if (about !== undefined) checkAbout(about);
  const ctx = await openCtx(io, opts.session);
  const st = await loadState(ctx);
  const scope = about === undefined ? undefined : readScope(about, st.derived);
  const d = st.derived;
  const turn = whoseTurn(d, scope, opts.by);
  const steps = (await stepsOf(ctx, st)).filter(
    (s) => scope === undefined || within({ kind: "work", id: s.work }, scope),
  );
  // Cases of the scope: all of them, one, or those a work serves.
  const caseSteps = Object.values(d.cases)
    .filter(
      (c) =>
        scope === undefined ||
        scope.kind === "project" ||
        (scope.kind === "case" && scope.id === c.id) ||
        (scope.kind !== "case" && c.works.includes(scope.kind === "spec" ? scope.work : scope.id)),
    )
    .map((c) => caseStep(d, c));
  // The host shows the derived state before it is read out, so that a change presented now has its address.
  const shown = await host.reconcile();
  const labels = waitingLabels(st);
  const behind = await checkoutBehind(ctx.root);
  if (behind) warn(io, behind);
  if (opts.json) {
    io.out(
      JSON.stringify({
        scope: about ?? null,
        ...d,
        turn,
        steps,
        caseSteps,
        labels,
        urls: shown.urls,
        ...(behind ? { behind } : {}),
      }),
    );
    return 0;
  }
  for (const line of describe(d, scope, turn, steps, caseSteps, labels, shown)) io.out(line);
  return 0;
}

/** The options of a message, on the line where its text ends: ` [reject, go-on*]` (`*` is the recommendation). */
function optionsOf(m: { options: { key: string }[]; recommendation?: string | undefined }): string {
  if (m.options.length === 0) return "";
  return ` [${m.options.map((o) => (o.key === m.recommendation ? `${o.key}*` : o.key)).join(", ")}]`;
}

/** The first sentence of a text (at most about 160 characters), to name a message already shown in full. */
function firstSentence(text: string, max = 160): string {
  const flat = text.trim().replace(/\s+/g, " ");
  const end = /[.!?。！？](?=\s|$)/u.exec(flat);
  const sentence = end ? flat.slice(0, end.index + 1) : flat;
  return sentence.length <= max ? sentence : `${sentence.slice(0, max - 1).trimEnd()}…`;
}

function describe(
  d: Derived,
  scope: About | undefined,
  turn: ReturnType<typeof whoseTurn>,
  steps: Step[],
  caseSteps: CaseStep[],
  labels: Record<string, string>,
  shown: HostReport,
): string[] {
  const out: string[] = [];
  const who = [turn.persons.length > 0 ? "a person's" : undefined, turn.ai ? "the AI's" : undefined]
    .filter(Boolean)
    .join(" and ");
  out.push(`turn: ${who}`);
  const n = turn.next;
  /** Messages whose whole text `next:` has shown: under `open messages:` they are only named. */
  const shownInFull = new Set<string>();
  if (n.kind === "person") shownInFull.add(n.message.id);
  out.push(
    `next: ${
      n.kind === "person"
        ? `${n.message.addressee ?? "anyone trusted"} answers ${n.message.id}: ${n.message.text}${optionsOf(n.message)}`
        : n.kind === "ai"
          ? n.step === "talk"
            ? `cupola-talk (${n.words.length} words to read)`
            : n.step === "hold-question"
              ? `cupola-talk asks the hold question of ${n.work}${n.heldBy ? ` (held by ${n.heldBy})` : ""}`
              : n.step === "no-go-follow-up"
                ? `cupola-talk asks ${n.unexplained.by} what was wrong with ${n.unexplained.message} and where to restart`
                : "the AI continues the work"
          : "nothing"
    }`,
  );
  if (d.uninterpreted.length > 0) out.push("words to read (cupola-talk):");
  for (const w of d.uninterpreted.filter((w) => within(w.about, scope)))
    out.push(
      `  ${w.id} (${aboutKey(w.about)}, ${w.by.kind === "person" ? w.by.id : "ai"}): ${w.text}`,
    );
  for (const s of steps)
    out.push(
      `step (${s.who}${s.spec ? `, ${s.work}/${s.spec}` : `, ${s.work}`}): ${s.do}${s.skill ? ` ${s.skill}` : ""}`,
    );
  const open = [...turn.persons, ...turn.nonBlocking].sort((a, b) => a.seq - b.seq);
  if (open.length > 0) out.push("open messages:");
  for (const m of open) {
    const named = shownInFull.has(m.id);
    out.push(
      `  ${m.blocking ? "blocking" : "open"} ${m.id} (${m.messageKind}, ${aboutKey(m.about)}${m.addressee ? `, to ${m.addressee}` : ""}): ${named ? firstSentence(m.text) : `${m.text}${optionsOf(m)}`}`,
    );
    const at = m.messageKind === "gate" && m.gate ? gateUrls(d, m.about, m.gate, shown.urls) : [];
    if (at.length > 0) out.push(`    presented at: ${at.join(", ")}`);
  }
  const inScope = (id: string) =>
    scope === undefined ||
    aboutKey(scope) === `work:${id}` ||
    (scope.kind === "spec" && scope.work === id);
  for (const w of Object.values(d.works).filter((w) => inScope(w.id))) {
    out.push(
      `${w.kind} ${w.id} [${w.component}]: ${labels[`work:${w.id}`] ?? w.state}${w.state === "held" && w.heldBy ? ` by ${w.heldBy}` : ""}${w.state === "stopped" && w.stopReason ? ` (${w.stopReason})` : ""}`,
    );
    for (const s of Object.values(w.specs))
      out.push(`  spec ${s.id}: ${labels[`spec:${w.id}/${s.id}`] ?? s.state}`);
  }
  for (const s of caseSteps) {
    const c = d.cases[s.case];
    out.push(
      `case ${s.case}: ${c?.state ?? "open"}${c?.outcome ? ` (${c.outcome})` : ""}; ${s.phase.replace("-", " ")}${s.works.length > 0 ? `; works: ${s.works.map((w) => `${w.id} ${w.state}`).join(", ")}` : ""}`,
    );
    if (s.phase !== "resolved")
      out.push(`step (${s.who}, case ${s.case}): ${s.do}${s.skill ? ` ${s.skill}` : ""}`);
  }
  for (const [resource, l] of Object.entries(d.locks)) {
    const who = (by: By) => (by.kind === "person" ? by.id : by.session);
    out.push(
      `${resource}: held by ${who(l.holder.by)} since ${l.holder.at}${l.waiting.length > 0 ? `; waiting: ${l.waiting.map((r) => who(r.by)).join(", ")}` : ""}`,
    );
  }
  for (const r of d.rejected) out.push(`not counted: ${r.kind} #${r.seq}: ${r.reason}`);
  return out;
}

async function wait(io: Io, log: Log, opts: FlowOptions): Promise<number> {
  if (!opts.until) throw new Error(`wait takes --until <condition>`);
  const condition = parseCondition(opts.until);
  const seconds = (v: string | undefined, flag: string) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} takes seconds, not ${v}`);
    return n;
  };
  const timeout = seconds(opts.timeout, "--timeout");
  const interval = seconds(opts.interval, "--interval") ?? INTERVAL_S;
  const warned = new Set<string>();
  const adapters = await adapterRun(io);
  const result = await waitUntil(log, condition, {
    ...(adapters ? { adapters } : {}),
    // The same warning at every reading is said once.
    onWarning: (w) => {
      if (!warned.has(w)) warn(io, w);
      warned.add(w);
    },
    trusted: await trustAt(await logRoot(io), io.env),
    ...(timeout === undefined ? {} : { timeoutMs: timeout * 1000 }),
    intervalMs: interval * 1000,
    maxIntervalMs: Math.max(interval, MAX_INTERVAL_S) * 1000,
    bearFailuresMs: BEAR_FAILURES_S * 1000,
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
