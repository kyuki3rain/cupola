import { appendEvent, type Ctx } from "./ctx.js";
import type { Derived } from "./derive.js";
import { type About, aboutKey, type Event, type Gate, REJECT_OPTION } from "./events.js";
import { pushedBranch } from "./merges.js";

/** What a gate is called in ids: the work, and the spec for a spec's gate. */
function slug(about: About): string {
  return about.kind === "spec"
    ? `${about.work}-${about.spec}`
    : about.kind === "work"
      ? about.id
      : "project";
}

/** A change of a gate: a branch pushed to a repository, to be merged into its base. */
export interface GateTarget {
  /** The repository's slug, as the change records it. */
  repo: string;
  /** A checkout of the repository: where git is asked about the branch. */
  root: string;
  branch: string;
  /** What it is merged into; the default branch when absent (a spec of an epic with several specs: the epic's). */
  base?: string;
}

export interface OpenedGate {
  message: string;
  /** The first change; see `changes` for all of them. */
  change: string;
  branch: string;
  head: string;
  round: number;
  changes: { change: string; repo: string; branch: string; base: string; head: string }[];
}

const ORDINALS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
];

/** `second` for 2, `11th` past the words. */
export const ordinal = (n: number): string => ORDINALS[n - 1] ?? `${n}th`;

/** The round of a gate message from its id (`gate-<work>-<gate>-<round>`), or undefined if it is not one. */
export const roundOfGate = (messageId: string): number | undefined => {
  const m = /^gate-.+-g[123]-(\d+)$/.exec(messageId);
  return m?.[1] ? Number(m[1]) : undefined;
};

/**
 * Why the earlier rounds of this gate were refused, oldest first: the reason of each No-Go, or,
 * when it gave none, what its author said to the follow-up question. Rounds refused with no
 * reason at all are absent.
 */
export function refusalReasons(derived: Derived, about: About, gate: Gate): string[] {
  const prefix = `gate-${slug(about)}-${gate.toLowerCase()}-`;
  const entries = Object.entries(derived.answers);
  const out: string[] = [];
  entries.forEach(([id, a], at) => {
    if (!id.startsWith(prefix) || a.messageKind !== "gate" || a.option !== REJECT_OPTION) return;
    const followUp = entries
      .slice(at + 1)
      .find(
        ([, f]) => f.messageKind === "no-go-follow-up" && aboutKey(f.about) === aboutKey(about),
      );
    const why = a.why?.trim() || followUp?.[1].why?.trim();
    if (why) out.push(why);
  });
  return out;
}

/** A reason as part of a sentence: cut to a length that reads, and without the full stop that would double the sentence's own. */
export function inSentence(reason: string, max = 140): string {
  const line = reason.trim().split("\n")[0]?.trim() ?? "";
  const cut = line.length > max ? `${line.slice(0, max - 1)}…` : line;
  return cut.replace(/[\s.。!?！？]+$/u, "");
}

/**
 * What a gate's message says of its being opened again: the attempt, and what the last one was
 * refused for. Only the round right before this one counts: when that was refused, the note says
 * so; when it was not (the work changed under it), it says nobody refused it.
 */
export function attemptNote(derived: Derived, about: About, gate: Gate, round: number): string {
  if (round <= 1) return "";
  const prefix = `gate-${slug(about)}-${gate.toLowerCase()}-`;
  const previous = derived.answers[`${prefix}${round - 1}`];
  const refused = previous?.messageKind === "gate" && previous.option === REJECT_OPTION;
  if (!refused)
    return ` (the ${ordinal(round)} attempt; the work changed after the last one was opened, which nobody refused)`;
  const last = refusalReasons(derived, about, gate).at(-1);
  return ` (the ${ordinal(round)} attempt; the last was refused${last ? `: "${last}"` : ""})`;
}

/** The words around what came in with a base, inside the note of the phase that sends the spec back. */
export const CAME_IN = "; what came in: ";
export const CAME_IN_END = " (end)";

/**
 * What the work said it changed since the gate was last refused: the notes of the phases recorded
 * after that refusal (the phases that answered it), for the
 * spec of a G2 or every spec of an epic for G3. Empty when the gate was never refused.
 */
export function changedSince(plain: Event[], about: About, gate: Gate): string {
  const prefix = `gate-${slug(about)}-${gate.toLowerCase()}-`;
  const refused = plain.findLastIndex(
    (e) => e.kind === "choice.made" && e.message.startsWith(prefix) && e.option === REJECT_OPTION,
  );
  // Without a refusal, what changed is what came in with the base since the gate was last opened.
  const at =
    refused >= 0
      ? refused
      : plain.findLastIndex((e) => e.kind === "message.opened" && e.id.startsWith(prefix));
  if (at < 0) return "";
  const work = about.kind === "spec" ? about.work : about.kind === "work" ? about.id : "";
  const notes: string[] = [];
  for (const e of plain.slice(at + 1)) {
    if (e.kind !== "phase.finished" || !e.note?.trim()) continue;
    if (e.phase === "base") {
      const came = e.note.split(CAME_IN)[1]?.split(CAME_IN_END)[0]?.trim();
      const same =
        about.kind === "spec"
          ? aboutKey(e.about) === aboutKey(about)
          : (e.about.kind === "spec" && e.about.work === work) ||
            (e.about.kind === "work" && e.about.id === work);
      if (came && same && !notes.includes(came)) notes.push(came);
      continue;
    }
    if (refused < 0) continue;
    // A redo's note says what was wrong (the refusal over again), a finished phase's what it did.
    if (e.outcome.kind !== "done") continue;
    const mine =
      about.kind === "spec"
        ? aboutKey(e.about) === aboutKey(about)
        : e.about.kind === "spec"
          ? e.about.work === work
          : aboutKey(e.about) === aboutKey(about);
    const note = e.note.trim().replace(/\s+/g, " ");
    if (mine && !notes.includes(note)) notes.push(note);
  }
  const joined = notes.join("; ");
  return joined.length > 600 ? `${joined.slice(0, 599)}…` : joined;
}

/**
 * Sentences of a gate's text run on in one paragraph (so that nothing dangles on a line of its
 * own); a list ("- ...") and what follows it start on new lines.
 */
function paragraphs(lines: string[]): string {
  let out = "";
  lines.forEach((line, i) => {
    const prev = lines[i - 1];
    const apart =
      line.startsWith("- ") ||
      (prev !== undefined && (prev.startsWith("- ") || prev.endsWith(":")));
    out += `${apart ? "\n" : " "}${line}`;
  });
  return out;
}

const idPart = (repo: string) => repo.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/**
 * Opens a gate: a blocking message of kind gate, and the changes that answer it (pushed
 * branches; the host reference of each is the branch itself), one per repository the gate
 * touches, all opened together so that the gate is not answered while only some exist. Each
 * branch must be pushed and have commits its base lacks; nothing is opened unless all are. A
 * gate that was answered No-Go is opened again the same way: a new round, with the earlier
 * round's changes closed so that only the new ones count.
 */
export async function openGate(
  ctx: Ctx,
  derived: Derived,
  p: {
    about: About;
    gate: Gate;
    what: string;
    targets: GateTarget[];
    details?: string[];
    /** What changed since the refusal of the round before, in plain words; shown when the gate is opened again. */
    changed?: string;
    /** The gate is opened again because the person paused the work and rethought it (not because the last round was refused). */
    rethought?: boolean;
  },
): Promise<OpenedGate> {
  if (p.targets.length === 0) throw new Error(`${p.gate} has no change to open`);
  const pushed = [];
  for (const t of p.targets) {
    const found = await pushedBranch(t.root, t.branch, t.base);
    if (!found)
      throw new Error(`${t.branch} is not on origin (${t.repo}): push it before opening ${p.gate}`);
    if (!found.ahead)
      throw new Error(
        `${t.branch} has nothing ${found.base} lacks${p.targets.length > 1 ? ` (${t.repo})` : ""}: there is nothing for ${p.gate} to accept`,
      );
    pushed.push({ target: t, found });
  }
  const earlier = Object.values(derived.changes).filter(
    (c) => aboutKey(c.about) === aboutKey(p.about) && c.gate === p.gate,
  );
  for (const c of earlier.filter((c) => c.status === "open"))
    await appendEvent(ctx, "change.closed", p.about, { change: c.change });
  // The round after the latest one: the messages of earlier rounds are open, or gone.
  const prefix = `gate-${slug(p.about)}-${p.gate.toLowerCase()}-`;
  const rounds = [...derived.open.map((m) => m.id), ...derived.closedMessages]
    .filter((m) => m.startsWith(prefix) && /^\d+$/.test(m.slice(prefix.length)))
    .map((m) => Number(m.slice(prefix.length)));
  const round = Math.max(0, earlier.length > 0 ? 1 : 0, ...rounds) + 1;
  const id = `${slug(p.about)}-${p.gate.toLowerCase()}-${round}`;
  const changed = round > 1 && p.changed?.trim() ? p.changed.trim() : undefined;
  const refusedBefore =
    derived.answers[`${prefix}${round - 1}`]?.messageKind === "gate" &&
    derived.answers[`${prefix}${round - 1}`]?.option === REJECT_OPTION;
  const lines = [
    ...(p.rethought && round > 1
      ? [`This replaces the earlier plan after your pause${changed ? `: ${changed}` : "."}`]
      : changed
        ? [
            `${refusedBefore ? "Changed since the refusal" : "Changed since you last saw it"}: ${changed}`,
          ]
        : []),
    ...(p.details ?? []),
  ];
  const merging = pushed
    .map(
      ({ target, found }) =>
        `${target.branch} into ${found.base}${pushed.length > 1 ? ` in ${target.repo}` : ""}`,
    )
    .join("; ");
  await appendEvent(ctx, "message.opened", p.about, {
    id: `gate-${id}`,
    messageKind: "gate",
    text: `${p.gate}: ${p.what}${p.rethought ? "" : attemptNote(derived, p.about, p.gate, round)}. Accept it by merging ${merging}${pushed.length > 1 ? " (all of them)" : ""}; or answer No-Go (reject) with the reason.${paragraphs(lines)}`,
    blocking: true,
    options: [{ key: "reject", label: "No-Go" }],
    gate: p.gate,
  });
  const changes = [];
  for (const { target, found } of pushed) {
    const change = `change-${id}${pushed.length > 1 ? `-${idPart(target.repo)}` : ""}`;
    await appendEvent(ctx, "change.opened", p.about, {
      change,
      repo: target.repo,
      ref: target.branch,
      gate: p.gate,
      head: found.head,
      ...(target.base ? { base: target.base } : {}),
    });
    changes.push({
      change,
      repo: target.repo,
      branch: target.branch,
      base: found.base,
      head: found.head,
    });
  }
  const first = changes[0];
  if (!first) throw new Error("unreachable: a gate has a change");
  return {
    message: `gate-${id}`,
    change: first.change,
    branch: first.branch,
    head: first.head,
    round,
    changes,
  };
}
