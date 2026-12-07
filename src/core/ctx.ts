import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { version } from "../version.js";
import { mainCheckout } from "../workspace.js";
import type { DeriveInput } from "./derive.js";
import { type About, type By, type Event, METHOD, parseEvent, type Via } from "./events.js";
import { type Log, openLog } from "./log.js";
import { trustAt } from "./trust.js";

/** What a core command works with: where, who, and the log. */
export interface Ctx {
  io: Io;
  /** The checkout the command was run in (a worktree is fine): the log and origin are reached from it. */
  root: string;
  /** The main checkout of the repository: worktrees are made next to it. */
  main: string;
  log: Log;
  session: string;
  by: By;
  /** Whose words and choices count here (src/core/trust.ts). */
  trusted: DeriveInput["trusted"];
}

/** The session a command acts as: `--session`, `CUPOLA_SESSION`, or "cli". */
export function sessionOf(io: Io, given?: string): string {
  return given ?? io.env?.CUPOLA_SESSION ?? "cli";
}

export async function openCtx(io: Io, session?: string): Promise<Ctx> {
  const root = await repoRoot(io.cwd);
  const id = sessionOf(io, session);
  return {
    io,
    root,
    main: await mainCheckout(root),
    log: openLog(root),
    session: id,
    by: { kind: "ai", session: id, cli: version() },
    trusted: await trustAt(root, io.env),
  };
}

/** An event with the envelope of this session, validated before anything is pushed. */
export function eventOf(
  ctx: Ctx,
  kind: Event["kind"],
  about: About,
  payload: Record<string, unknown>,
  via: Via = { kind: "session", session: ctx.session },
): Event {
  return parseEvent({
    at: (ctx.io.now?.() ?? new Date()).toISOString(),
    by: ctx.by,
    via,
    about,
    method: METHOD,
    kind,
    ...payload,
  });
}

export async function appendEvent(
  ctx: Ctx,
  kind: Event["kind"],
  about: About,
  payload: Record<string, unknown>,
  via?: Via,
): Promise<Event> {
  const event = eventOf(ctx, kind, about, payload, via);
  await ctx.log.append(event);
  return event;
}
