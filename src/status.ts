import type { Change, Reach } from "./host/host.js";
import type { Pending } from "./reaction.js";
import { type Card, endingCard, pendingNoGos, type Record } from "./record.js";

/**
 * The derived status of a work item: a fix, fix spec, catalog spec, spec,
 * epic, case, or execution. It is never stored: it comes from the change, the
 * progress record, the cards, and the documents.
 */
export type SpecStatus =
  | "accepting"
  | "awaiting-release"
  | "waiting"
  | "open"
  | "awaiting-resolution"
  | "resolved"
  | "draft"
  | "awaiting-start"
  | "in-progress"
  | "aborted"
  | "ai-working"
  | "blocked"
  | "awaiting-decision"
  | "awaiting-acceptance"
  | "operating"
  | "done"
  | "dropped";

export interface Next {
  /** gate: a human judges; run: give this instruction; nothing: nothing to push. */
  kind: "gate" | "run" | "nothing";
  text: string;
  command?: string;
}

export interface StatusResult {
  /** `epic`: for a spec or fix spec of an epic, the epic whose run runs it. */
  work: { kind: string; id: string; component: string; epic?: string };
  status: SpecStatus;
  turn: "ai" | "human" | "none";
  gate: "start" | "acceptance" | "release" | "resolution" | null;
  /** The phase in progress or next, and who runs it now, while it is the AI's turn. */
  run: {
    phase: string | null;
    active: { id: string; who: string; session: string; since: string } | null;
  } | null;
  change: Change | null;
  cards: number[];
  /** Who should answer each card in `cards` whose `ask:` names someone. */
  ask?: { card: number; ask: string[] }[];
  /**
   * An agreed epic's cards that were never answered (merged with cards open):
   * information only. The runs take each as settled on its recommendation.
   */
  unanswered?: { card: number; recommended: string | null; ask: string[] }[];
  next: Next;
  /** For a blocked run: what stopped it and when, from its latest `blocked` event. */
  blocked?: Blocked;
  /** At a gate (start, acceptance, release): the reactions given there that no gate has processed yet, oldest first. */
  reactions?: Pending[];
  /** At a gate: the tries `cupola-try` built for it (`cupola-try/<work>/<n>`), until the gate is passed. */
  tries?: number[];
  /** At a gate: why the reactions on its change could not be read; none given there is processed. */
  unread?: string;
  /** For an epic with one spec that exists: the spec whose statuses the epic takes. */
  spec?: string;
  /** For an epic with two or more specs: each spec and its status. */
  specs?: {
    id: string;
    status: SpecStatus | "not-created";
    gate: StatusResult["gate"];
    /** A run another session holds, with the marker to take it over by. */
    active: { id: string; session: string } | null;
    /** Whether the epic's run can start a runner for it now. */
    movable: boolean;
    /**
     * What the epic's run does first to take an agreed revision in: `close` the change of a
     * spec the revision dropped, or `draft` the change of a spec it redesigns that was at acceptance.
     * Such a spec is not movable until that is done.
     */
    takeIn?: "close" | "draft";
    /** For a blocked spec: what stopped its run, and when. */
    blocked?: Blocked;
  }[];
  /**
   * For an epic with two or more specs: the session of its run, seen through the runners it
   * has running now (named `<session>-<component>`). An epic's run keeps no marker of its own.
   */
  running?: { session: string; specs: string[] };
  /** For an execution: its runbook, what it is for, and how far it got. */
  execution?: {
    runbook: string;
    for: string;
    params: { [name: string]: string | number | boolean };
    result: "finished" | "given-up" | null;
    /** The steps it carries out, in order, as arranged. */
    steps: string[];
    done: string[];
    stopped?: string;
    next?: string;
  };
  /**
   * For an epic: an execution per runbook of its procedures, in their order (none
   * yet: `id` null, `not-created`). For a case: the executions for it.
   */
  executions?: { id: string | null; runbook: string; status: SpecStatus | "not-created" }[];
  /**
   * For a case: its epics, agreed or under agreement, and their statuses; `judged` when resolution
   * found them not enough; `pending`, the runbooks of a released epic whose executions are
   * not created yet (`cupola-complete` creates them).
   */
  epics?: { id: string; status: SpecStatus; judged: boolean; pending?: string[] }[];
  /** An epic's release changes across repositories, in merge order. */
  releases?: { repo: string; order: number; of: number; change: Change | null }[];
}

export interface StatusInput {
  /** `epic`: for a spec or fix spec of an epic, the epic whose run runs it. */
  work: { kind: string; id: string; component: string; epic?: string };
  change: Change | undefined;
  /** How a person reaches the change, as its host says; its page when not given. */
  reach?: Reach;
  record: Record | undefined;
  cards: Card[];
  /** The branch ends with a finish commit: the record is gone, but the change may not be ready yet. */
  finished?: boolean;
  /** At acceptance: the reactions not processed yet, the tries made, and why reactions could not be read. */
  gate?: GateReactions;
  /**
   * A spec of this epic whose change was closed by hand, with nothing recorded why: not
   * dropped, but the human's to settle.
   */
  closedByHand?: string;
  /** Merged, and its worktree is still here: `cupola-complete` has not tidied up after it. */
  untidy?: boolean;
  /**
   * A spec of an epic whose design waits for other specs' designs:
   * those specs, and the instruction that runs the epic once they are done.
   */
  waiting?: { for: string[]; resume: string };
  /** Its next phase needs a shared e2e environment another work holds: it waits. */
  environment?: string;
  /**
   * A revision of its epic under agreement plans to change this spec: it waits until a human
   * agrees the revision at its start gate by merging the epic's change.
   */
  revision?: { text: string; epic: string; url?: string | undefined };
  /** Why a spec of a running epic no longer runs: dropped by a revision, or its epic aborted. */
  dropped?: string;
  /**
   * An agreed revision redesigns a spec at acceptance that has not taken it in: the
   * epic's run sends its change back.
   */
  retake?: { text: string; command: string };
  /** The time now, for how long ago a running phase started; the clock when not given. */
  now?: Date;
}

/** How long ago `since` was, in words: "3 minutes ago"; undefined when it is not a time. */
export function ago(since: string, now: Date = new Date()): string | undefined {
  const at = Date.parse(since);
  if (Number.isNaN(at)) return undefined;
  const minutes = Math.max(0, Math.floor((now.getTime() - at) / 60_000));
  const [n, unit] =
    minutes < 1
      ? [0, ""]
      : minutes < 60
        ? [minutes, "minute"]
        : minutes < 48 * 60
          ? [Math.floor(minutes / 60), "hour"]
          : [Math.floor(minutes / (24 * 60)), "day"];
  return n === 0 ? "less than a minute ago" : `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

/** What a person does at acceptance, by how its host lets them reach the change. */
function acceptanceText(id: string, reach: Reach): string {
  const where = reach.reactions
    ? `on the change (a review that requests changes is a No-Go) or with \`cupola-decide ${id}\``
    : `with \`cupola-decide ${id}\``;
  return `Read "Needs confirmation" in ${reach.read}, ${reach.merge}, then run the command; or comment, ask for a try, or give a No-Go ${where}.`;
}

/** What a gate's status shows of its reactions. */
export interface GateReactions {
  reactions?: Pending[];
  tries?: number[];
  unread?: string;
}

/**
 * A status at a gate (start, acceptance, release) with its reactions: those not processed yet
 * come first — the AI's to process, by a session waiting at the gate or by
 * the command — while the status keeps its name and gate. Tries made, and
 * reactions that could not be read, are told in the text.
 */
export function withReactions(r: StatusResult, id: string, g: GateReactions = {}): StatusResult {
  const pending = g.reactions ?? [];
  const tries = g.tries ?? [];
  const out: StatusResult = {
    ...r,
    ...(pending.length > 0 ? { reactions: pending } : {}),
    ...(tries.length > 0 ? { tries } : {}),
    ...(g.unread ? { unread: g.unread } : {}),
  };
  const told = [
    ...(tries.length > 0
      ? [
          `Tries built: ${tries.map((n) => `try-${n}`).join(", ")} (compared in the replies; a No-Go naming one takes it in).`,
        ]
      : []),
    ...(g.unread
      ? [
          `Reactions on the change could not be read (${g.unread}), so none given there is processed: give them with \`cupola-decide ${id}\`.`,
        ]
      : []),
  ];
  if (pending.length > 0) {
    const listed = pending.map((p) => `${p.kind} ${p.id} by ${p.who}`).join(", ");
    return {
      ...out,
      turn: "ai",
      next: {
        kind: "run",
        text: [
          `${pending.length} reaction${pending.length === 1 ? "" : "s"} not processed yet (${listed}): a session waiting at this gate processes them; with none waiting, run the command.`,
          ...told,
        ].join(" "),
        command: `cupola-respond ${id}`,
      },
    };
  }
  return told.length > 0
    ? { ...out, next: { ...r.next, text: [r.next.text, ...told].join(" ") } }
    : out;
}

/** The `ask` of a status listing these open cards: only cards that name someone, and only when any does. */
export function askOf(cards: Card[], open: number[]): Pick<StatusResult, "ask"> {
  const ask = cards
    .filter((c) => open.includes(c.card) && (c.ask?.length ?? 0) > 0)
    .map((c) => ({ card: c.card, ask: c.ask ?? [] }));
  return ask.length > 0 ? { ask } : {};
}

/**
 * Why a run stopped on something outside the AI's control, while nothing has
 * happened since: the record is not held, its latest event is `blocked`, and
 * the phase it stopped at has not started again (a start, or any outcome
 * after it, clears it). Undefined when it is not blocked.
 */
export function blockedBy(record: Record | undefined): Blocked | undefined {
  if (!record || record.active) return undefined;
  const last = record.events.at(-1);
  if (last?.what !== "blocked") return undefined;
  const at = record.phases.find((p) => p.name === last.phase);
  if (at?.state !== "pending" || at.started) return undefined;
  if (record.phases.some((p) => p.finished !== undefined && p.finished > last.at)) return undefined;
  return { blocker: last.note?.replace(/\.\s*$/, "") || "no reason was given", at: last.at };
}

/** What stopped a blocked run, and when it stopped (unknown for a change closed by hand). */
export interface Blocked {
  blocker: string;
  at?: string;
}

export function deriveStatus({
  work,
  change,
  reach,
  record,
  cards,
  finished,
  gate,
  closedByHand,
  untidy,
  waiting,
  revision,
  dropped,
  retake,
  environment,
  now,
}: StatusInput): StatusResult {
  const base = { work, change: change ?? null, cards: [] as number[], run: null };
  const id = work.id;
  const resume = `cupola-spec-run ${id}`;

  if (change?.state === "merged") {
    const complete = `cupola-complete ${id}`;
    return {
      ...base,
      status: "done",
      turn: untidy ? "human" : "none",
      gate: null,
      next: untidy
        ? {
            kind: "run",
            text: `Merged: \`${complete}\` tidies up and moves on.`,
            command: complete,
          }
        : { kind: "nothing", text: "Done." },
    };
  }
  if (change?.state === "closed" && closedByHand && !dropped) {
    // Closing is no reaction: nothing says whether the spec is to go, or the epic.
    const epic = closedByHand;
    const blocker = `its change was closed by hand, with nothing recorded (${change.url})`;
    return {
      ...base,
      status: "blocked",
      turn: "human",
      gate: null,
      blocked: { blocker },
      next: {
        kind: "gate",
        text: `Its change was closed by hand, and nothing records what is to happen. Stop the epic with \`cupola-abort ${epic}\`, drop this spec with a revision (\`cupola-epic-revise ${epic}\`, then its start gate), or reopen the change if closing it was a mistake.`,
      },
    };
  }
  if (change?.state === "closed") {
    return {
      ...base,
      status: "dropped",
      turn: "none",
      gate: null,
      next: { kind: "nothing", text: "Dropped." },
    };
  }

  // Dropped by its epic before anything else: its cards no longer ask anything.
  if (dropped) {
    return {
      ...base,
      status: "dropped",
      turn: "none",
      gate: null,
      next: { kind: "nothing", text: `Dropped: ${dropped}.` },
    };
  }
  const unanswered = cards.filter((c) => !c.answered).map((c) => c.card);
  if (unanswered.length > 0) {
    return {
      ...base,
      status: "awaiting-decision",
      turn: "human",
      gate: null,
      cards: unanswered,
      ...askOf(cards, unanswered),
      next: {
        kind: "gate",
        text: `Answer cards ${unanswered.join(", ")}; the run resumes when the answers are recorded.`,
        command: `cupola-decide ${id}`,
      },
    };
  }

  const aiWorking = (run: StatusResult["run"], next: Next): StatusResult => ({
    ...base,
    status: "ai-working",
    turn: "ai",
    gate: null,
    run,
    next,
  });

  // A No-Go processed at acceptance is a card written before the change goes back to draft; the run
  // resumes from it. The run removes its directory, cards included, before acceptance, so a
  // card found without a record is a No-Go written after that.
  const noGos = pendingNoGos(record, cards);
  if (noGos.length > 0) {
    return aiWorking(
      { phase: null, active: null },
      {
        kind: "run",
        text: `No-Go (card ${noGos.map((c) => c.card).join(", ")}): the run goes back to ${noGos.map((c) => c.redo).join(", ")}; resume it.`,
        command: resume,
      },
    );
  }

  // An answer that ends the run is carried out by the dialogue that recorded it.
  const ending = endingCard(record, cards);
  if (ending) {
    return aiWorking(
      { phase: null, active: null },
      {
        kind: "run",
        text: `Card ${ending.card} chose ${ending.effect}, which is not carried out yet.`,
        command: `cupola-decide ${id}`,
      },
    );
  }

  // A revision under agreement plans to change it: it waits, even at acceptance, for a human to agree
  // the revision (its start gate) by merging the epic's change.
  if (revision && !record?.active) {
    const where = revision.url ? ` (${revision.url})` : "";
    return {
      ...base,
      status: "waiting",
      turn: "human",
      gate: null,
      run: null,
      next: {
        kind: "gate",
        text: `${revision.text}. Read the revision of ${revision.epic} and merge its change to agree${where}; the epic's run then takes it in.`,
        command: `cupola-epic-run ${revision.epic}`,
      },
    };
  }
  if (retake) {
    return {
      ...base,
      status: "ai-working",
      turn: "ai",
      gate: null,
      next: { kind: "run", text: retake.text, command: retake.command },
    };
  }
  if (change?.state === "open" && !change.draft && !record) {
    return withReactions(
      {
        ...base,
        status: "awaiting-acceptance",
        turn: "human",
        gate: "acceptance",
        next: {
          kind: "gate",
          text: acceptanceText(
            id,
            reach ?? { read: change.url, merge: "merge it", reactions: true },
          ),
          command: `cupola-complete ${id}`,
        },
      },
      id,
      gate,
    );
  }

  const phase =
    record?.phases.find((p) => p.state === "running")?.name ??
    record?.phases.find((p) => p.state === "pending" || p.state === "redo")?.name ??
    null;
  const active = record?.active
    ? {
        id: record.active.id,
        who: record.active.who,
        session: record.active.session,
        since: record.active.since,
      }
    : null;
  const run = { phase, active };

  if (active) {
    const started = ago(active.since, now);
    // A work its epic runs is taken over through the epic's run, by the session that held it.
    const takeOver = work.epic
      ? `cupola-epic-run ${work.epic} --take-over ${active.session}`
      : `${resume} --take-over ${active.id}`;
    return aiWorking(run, {
      kind: "nothing",
      text:
        `Running ${phase ?? "its last steps"}: ${active.who} started it in session ${active.session}` +
        `${started ? `, ${started}` : ""} (${active.since}). ` +
        `If that session is gone, take the run over with \`${takeOver}\`.`,
      command: takeOver,
    });
  }
  if (!record && finished) {
    return aiWorking(run, {
      kind: "run",
      text: "The finish was interrupted; run again to finish.",
      command: resume,
    });
  }
  const blocked = blockedBy(record);
  if (blocked) {
    return {
      ...base,
      status: "blocked",
      turn: "human",
      gate: null,
      run,
      blocked,
      next: {
        kind: "run",
        text: `Blocked at ${phase ?? "its last steps"}: ${blocked.blocker}. Fix that, then resume the run.`,
        command: resume,
      },
    };
  }
  if (environment) {
    return {
      ...base,
      status: "waiting",
      turn: "ai",
      gate: null,
      run,
      next: {
        kind: "nothing",
        text: `It waits: ${environment}. Run it again once that is released.`,
        command: resume,
      },
    };
  }
  if (phase === "design" && waiting && waiting.for.length > 0) {
    return {
      ...base,
      status: "waiting",
      turn: "ai",
      gate: null,
      run,
      next: {
        kind: "nothing",
        text: `Its design waits for the design of ${waiting.for.join(", ")}; the epic's run starts it then.`,
        command: waiting.resume,
      },
    };
  }
  if (!record) return aiWorking(run, { kind: "run", text: "Start the run.", command: resume });
  if (!phase) {
    return aiWorking(run, {
      kind: "run",
      text: "Every phase is done; the run finishes the work (looks back, removes the record, marks the change ready).",
      command: resume,
    });
  }
  return aiWorking(run, { kind: "run", text: `Resume the run at ${phase}.`, command: resume });
}
