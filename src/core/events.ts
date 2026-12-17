import { z } from "zod";
/**
 * The method: the one integer every Cupola document records. Work in flight keeps its method
 * until done; nothing needs migrating until a second method exists.
 */
export const METHOD = 1;

/**
 * The events of the log (docs/model.md, "Events"). An event is a fact, never
 * rewritten; everything else (open messages, whose turn, states) is derived
 * from them in commit order. The envelope is the same for all kinds; the rest
 * is the kind's own payload.
 *
 * Where the model says an event "refers to" another (an answer to the message
 * it answers, a release to its request), the writer gives the thing an `id`
 * when it creates it, and the later event carries that id.
 */

const id = z.string().min(1);
const text = z.string();

export const ABOUT_KINDS = ["project", "case", "work", "spec"] as const;

/** What an event is about: the project, a case, a work, or one spec of an epic. */
export const About = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("project") }),
  z.strictObject({ kind: z.literal("case"), id }),
  z.strictObject({ kind: z.literal("work"), id }),
  z.strictObject({ kind: z.literal("spec"), work: id, spec: id }),
]);
export type About = z.infer<typeof About>;

/** Who wrote the event: a person, or an AI session and the CLI version it ran. */
export const By = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("person"),
    id,
    /** What the host says the person is to the repository (`OWNER`, `MEMBER`, ...), when an adapter read it. */
    association: z.string().optional(),
  }),
  z.strictObject({ kind: z.literal("ai"), session: id, cli: id }),
]);
export type By = z.infer<typeof By>;

/** Where it came through: a session, or an adapter with the host's own ID of the input. */
export const Via = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("session"), session: id }),
  z.strictObject({ kind: z.literal("adapter"), adapter: id, hostId: id }),
]);
export type Via = z.infer<typeof Via>;

const envelope = {
  at: z.iso.datetime({ offset: true }),
  by: By,
  via: Via,
  about: About,
  method: z.number().int().positive(),
};

function event<K extends string, P extends z.ZodRawShape>(kind: K, payload: P) {
  return z.strictObject({ ...envelope, kind: z.literal(kind), ...payload });
}

/** The gates of the method, by their ids. */
export const Gate = z.enum(["G1", "G2", "G3"]);
export type Gate = z.infer<typeof Gate>;

export const WORK_KINDS = ["epic", "catalog", "operation"] as const;
export const WorkKind = z.enum(WORK_KINDS);
export type WorkKind = z.infer<typeof WorkKind>;

/** How a phase ended. */
export const Outcome = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("done") }),
  z.strictObject({ kind: z.literal("redo"), from: id }),
  z.strictObject({ kind: z.literal("blocked") }),
  z.strictObject({ kind: z.literal("needs-resource"), resources: z.array(id).min(1) }),
  z.strictObject({ kind: z.literal("skipped"), phases: z.array(id).min(1) }),
]);
export type Outcome = z.infer<typeof Outcome>;

/** What a message is for (docs/model.md, `message.opened`). */
export const MESSAGE_KINDS = [
  "gate",
  "question",
  "blocked",
  "hold-question",
  "confirmation",
  "no-go-follow-up",
  "reply",
] as const;
export const MessageKind = z.enum(MESSAGE_KINDS);
export type MessageKind = z.infer<typeof MessageKind>;

/** The options of the hold question, by key. Stopping and rethinking are only ever these answers. */
export const HOLD_OPTIONS = { goOn: "go-on", rethink: "rethink", stop: "stop" } as const;
/** The options of the question about a stale holder, by key. */
export const STALE_OPTIONS = { release: "release", wait: "wait" } as const;
/** The options of a confirmation, by key. */
export const CONFIRM_OPTIONS = { confirm: "confirm", cancel: "cancel" } as const;
/** The answer to a gate that is not the merge: No-Go. */
export const REJECT_OPTION = "reject";

/**
 * What a confirmation asks the person to confirm: an answer to another
 * message, or a hold. Only confirming it moves anything, so a misreading of
 * free text never can.
 */
export const Proposal = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("answer"), message: id, option: id, why: text.optional() }),
  z.strictObject({ kind: z.literal("hold") }),
]);
export type Proposal = z.infer<typeof Proposal>;

export const Reading = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reply") }),
  z.strictObject({ kind: z.literal("answer"), message: id, option: id }),
  z.strictObject({ kind: z.literal("hold") }),
  /** Several readings are possible: the confirmation offers each as an option. */
  z.strictObject({ kind: z.literal("alternatives") }),
]);
export type Reading = z.infer<typeof Reading>;

const Option = z.strictObject({ key: id, label: text.optional() });

/**
 * A case candidate a catalog lists for a person (docs/model.md, "catalog"): behavior it recorded as
 * the code does it, which may not be what was meant. Cupola never files it; a person may.
 */
export const Candidate = z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "kebab-case"),
  /** `structure`: code too tangled to check from outside, which no user sees. */
  kind: z.enum(["behavior", "structure"]).optional(),
  title: text,
  /** What the code does today, as recorded. */
  observed: text,
  /** Why it may not be what was meant: the evidence (docs, a skipped test, a comment, plain reasoning). */
  why: text,
  /** What it may be instead. */
  expected: text,
  /** The catalog entries that record it as it is. */
  entries: z.array(id).optional(),
});
export type Candidate = z.infer<typeof Candidate>;

export const EventSchema = z.discriminatedUnion("kind", [
  // Things and links
  event("case.opened", {
    /** Where the case's text lives: an adapter's tracker and its reference. */
    tracker: z.strictObject({ adapter: id, ref: id }),
    from: text,
  }),
  // about = the case
  /** A person decided the case is to be worked on (on GitHub, the `ready` label), or took it back. */
  event("case.readied", {}),
  event("case.unreadied", {}),
  event("case.linked", { work: id }),
  event("case.unlinked", { work: id }),
  event("case.resolved", { outcome: z.enum(["met", "not-met", "withdrawn"]), reason: text }),
  event("work.created", {
    work: id,
    workKind: WorkKind,
    component: id,
    from: text,
    cases: z.array(id),
    /** For an operation: its released runbook and the parameters it is given. */
    runbook: id.optional(),
    params: z.record(z.string(), z.string()).optional(),
    /** For a catalog: what was decided beforehand (the decisions file as written), which its run never asks about. */
    decisions: z.string().optional(),
  }),
  event("spec.mode-raised", { reason: text }),
  /** A rethink ended the spec: what it did is not wanted, and the revised epic no longer lists it. */
  event("spec.dropped", { reason: text }),
  // Progress
  /** `head`: the commit the phase's worktree stood at, when it has one (where its work starts and ends). */
  event("phase.started", { phase: id, session: id, head: id.optional() }),
  event("phase.finished", {
    phase: id,
    outcome: Outcome,
    note: text.optional(),
    /** A catalog's phase: the case candidates it found. */
    candidates: z.array(Candidate).optional(),
    head: id.optional(),
  }),
  event("outside.created", { id, what: text, cleanup: text.optional() }),
  event("outside.cleaned", { outside: id }),
  event("step.recorded", {
    step: id,
    result: z.enum(["ok", "failed", "stopped", "undone"]),
    checks: z.array(text).optional(),
    /** A departure from the runbook, with its reason. */
    departure: text.optional(),
    /** The runbook's last step: the operation ends when it is recorded. */
    last: z.boolean().optional(),
  }),
  // Talk
  event("words.received", { id, text }),
  event("words.interpreted", { words: id, reading: Reading }),
  event("message.opened", {
    id,
    messageKind: MessageKind,
    text,
    blocking: z.boolean(),
    /** A person; anyone trusted when absent. */
    addressee: id.optional(),
    options: z.array(Option),
    recommendation: id.optional(),
    /** For a confirmation: what confirming it does. */
    proposal: Proposal.optional(),
    /** For a confirmation of several possible readings: what each option other than `confirm` does. */
    proposals: z.record(id, Proposal).optional(),
    /** For a follow-up to a No-Go that gave no reason: the gate message that was answered. */
    follows: id.optional(),
    /** For a gate: which one, so that its merge or No-Go closes it. */
    gate: Gate.optional(),
    /** For a question about a stale holder: the request that choosing `release` frees. */
    releases: id.optional(),
  }),
  event("choice.made", { message: id, option: id, why: text.optional() }),
  // Host facts
  event("change.opened", {
    change: id,
    repo: id,
    ref: id,
    gate: Gate,
    /**
     * The commit the change was at when it was opened. Merges are read from git, and a branch
     * that was deleted after its merge can no longer be asked where it was.
     */
    head: id.optional(),
    /**
     * The branch the change is made against, when it is not the repository's default branch: a
     * spec of an epic with several specs merges into the epic's branch.
     */
    base: id.optional(),
  }),
  event("change.merged", { change: id }),
  event("change.closed", { change: id }),
  /** A person held a work with a fixed act on the host (on GitHub, the `hold` label): no reading to confirm. */
  event("work.held", {}),
  // Exclusive use
  event("lock.requested", {
    id,
    resource: id,
    /**
     * Where the requester runs, for telling a holder that is gone from one that is only quiet:
     * the machine, and the long-lived process that owns its session. Both are optional, and a
     * request without them is never proven gone.
     */
    host: id.optional(),
    process: z.strictObject({ pid: z.number().int().positive() }).optional(),
  }),
  event("lock.released", { request: id, reason: text.optional() }),
]);

export type Event = z.infer<typeof EventSchema>;
export type EventKind = Event["kind"];
export type EventOf<K extends EventKind> = Extract<Event, { kind: K }>;

export const EVENT_KINDS = EventSchema.options.map((o) => o.shape.kind.value) as EventKind[];

/** An event as the log returns it: with the commit that carries it, whose order is the order. */
export interface LoggedEvent {
  commit: string;
  event: Event;
}

/** The kinds whose payload carries an `id` the writer chooses (others refer to it). */
export const KINDS_WITH_ID: EventKind[] = [
  "words.received",
  "message.opened",
  "lock.requested",
  "outside.created",
];

export function parseEvent(value: unknown): Event {
  return EventSchema.parse(value);
}

export function aboutKey(about: About): string {
  switch (about.kind) {
    case "project":
      return "project";
    case "case":
      return `case:${about.id}`;
    case "work":
      return `work:${about.id}`;
    case "spec":
      return `spec:${about.work}/${about.spec}`;
  }
}

/** The `about` of an `aboutKey`; undefined when the text is not one. */
export function parseAboutKey(key: string): About | undefined {
  if (key === "project") return { kind: "project" };
  const [kind, rest] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
  if (rest === "" || key.indexOf(":") < 0) return undefined;
  if (kind === "case") return { kind: "case", id: rest };
  if (kind === "work") return { kind: "work", id: rest };
  if (kind === "spec") {
    const [work, spec, extra] = rest.split("/");
    if (work && spec && extra === undefined) return { kind: "spec", work, spec };
  }
  return undefined;
}

/** What a new event is given when its writer leaves it out. */
export interface Defaults {
  at: string;
  by: By;
  via: Via;
}
