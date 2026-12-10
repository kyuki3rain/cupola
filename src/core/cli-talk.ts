import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Io } from "../io.js";
import { input, show, type WorkOptions } from "./cli-work.js";
import { appendEvent, type Ctx, eventOf, openCtx } from "./ctx.js";
import {
  type About,
  aboutKey,
  CONFIRM_OPTIONS,
  HOLD_OPTIONS,
  Proposal,
  parseAboutKey,
} from "./events.js";
import { LIGHT_PHASES } from "./phases.js";
import { loadState, refusal, type State } from "./state.js";

/**
 * Talk: what people say and what the AI says back (docs/model.md, "Messages").
 * `say` records words and does nothing else. `interpret` records how the AI
 * read them: a reply (no effect), or a proposal shown back as a confirmation;
 * only `choose ... confirm` carries a proposal out. `ask` opens an AI to
 * person message, and `change closed` records a change closed by hand.
 */

const id = z.string().min(1);

function parseAbout(text: string | undefined): About {
  const about = text === undefined ? undefined : parseAboutKey(text);
  if (!about)
    throw new Error(
      `${text ?? "nothing"} is not an about (project, case:<id>, work:<id>, spec:<work>/<spec>)`,
    );
  return about;
}

/** The work an about belongs to, if it belongs to one. */
function workOf(about: About): string | undefined {
  return about.kind === "work" ? about.id : about.kind === "spec" ? about.work : undefined;
}

function assertExists(st: State, about: About): void {
  const w = workOf(about);
  if (w && !st.derived.works[w]) throw new Error(`there is no work ${w}`);
  if (about.kind === "case" && !st.derived.cases[about.id])
    throw new Error(`there is no case ${about.id}`);
}

/**
 * What a person is shown to confirm a pause, in plain words: what stops, what stays, what each
 * choice does. A pause is per work, so words about one spec pause the whole epic, which is said.
 */
export function holdConfirmationText(
  w: { id: string; kind: string },
  spec: string | undefined,
  understood: string,
): string {
  const what = w.kind === "epic" ? "epic" : w.kind;
  return [
    `Pause ${what} ${w.id}?`,
    ...(spec === undefined
      ? []
      : [
          `Your words were about spec ${spec}, but a pause is per work, so the whole ${what} pauses, not only that spec.`,
        ]),
    `If you confirm, the AI starts no new step of ${w.id}; a step that is already running may finish and be recorded. Nothing already merged is undone, and the open pull requests stay as they are.`,
    `After that you are asked what to do with it: go on${w.kind === "epic" ? ", rethink it" : ""}, or stop it. Cancel: nothing changes and the work carries on.`,
    `What I understood: ${understood}`,
  ].join(" ");
}

/** The options of the hold question, each saying what it does. */
function holdOptions(kind: string) {
  return [
    { key: HOLD_OPTIONS.goOn, label: "Go on: the AI picks up where it stopped" },
    ...(kind === "epic"
      ? [
          {
            key: HOLD_OPTIONS.rethink,
            label:
              "Rethink: the plan is rewritten and you are asked to start it again (G1); anything you asked to remove is dropped and its pull request closed",
          },
        ]
      : []),
    {
      key: HOLD_OPTIONS.stop,
      label:
        "Stop for good (say why): nothing more is built; what was already merged stays in the code",
    },
  ];
}

/** The hold question in plain words: what stops, what stays, what each option does, and the AI's recommendation or that it has none. */
function holdQuestionText(
  w: { id: string; kind: string; heldBy?: string | undefined },
  options: { key: string; label: string }[],
  recommendation: string | undefined,
): string {
  const picked = options.find((o) => o.key === recommendation);
  return [
    `${w.kind === "epic" ? "Epic" : w.kind === "catalog" ? "Catalog" : "Operation"} ${w.id} is paused${w.heldBy ? ` at ${w.heldBy}'s request` : ""}. The AI starts no new step of it, and nothing already merged is undone.`,
    `What should happen? ${options.map((o) => `${o.key} - ${o.label}.`).join(" ")}`,
    picked ? `I recommend ${picked.key}.` : "I have no recommendation.",
  ].join(" ");
}

const newId = (prefix: string) => `${prefix}-${randomBytes(3).toString("hex")}`;

// --- say ----------------------------------------------------------------------

/**
 * `say`: a person's words, as written. They have no effect on anything: the
 * AI reads them next (`cupola-talk`). `--source <adapter>:<host id>` records
 * input from a host, once: the same host ID is never recorded twice.
 */
export async function say(
  io: Io,
  aboutText: string | undefined,
  opts: WorkOptions,
): Promise<number> {
  if (!aboutText || !opts.by)
    throw new Error("say takes <about> --by <person> [--text <text> | the text on stdin]");
  const about = parseAbout(aboutText);
  const text = (opts.text ?? (await input(io, opts.file))).trim();
  if (text === "") throw new Error("there are no words to record");
  const ctx = await openCtx(io, opts.session);
  const st = await loadState(ctx, { ingest: false });
  assertExists(st, about);
  const colon = opts.source?.indexOf(":") ?? -1;
  if (opts.source !== undefined && (colon < 1 || colon === opts.source.length - 1))
    throw new Error("--source is <adapter>:<host id>");
  const via =
    opts.source === undefined
      ? undefined
      : {
          kind: "adapter" as const,
          adapter: opts.source.slice(0, colon),
          hostId: opts.source.slice(colon + 1),
        };
  if (via) {
    const seen = st.plain.find(
      (e) =>
        e.kind === "words.received" &&
        e.via.kind === "adapter" &&
        e.via.adapter === via.adapter &&
        e.via.hostId === via.hostId,
    );
    if (seen?.kind === "words.received") {
      show(io, opts, { id: seen.id, duplicate: true }, `already recorded as ${seen.id}`);
      return 0;
    }
  }
  const words = newId("words");
  const own = { ...ctx, by: { kind: "person" as const, id: opts.by } };
  await appendEvent(own, "words.received", about, { id: words, text }, via);
  const trusted = ctx.trusted(opts.by);
  show(
    io,
    opts,
    { id: words, about: aboutKey(about), by: opts.by, trusted },
    `recorded words ${words}${trusted ? "; the AI reads them next (cupola-talk)" : "; the author is not trusted: kept as information, never acted on"}`,
  );
  return 0;
}

// --- interpret ------------------------------------------------------------------

const Alternative = z.strictObject({ key: id, label: z.string().optional(), proposal: Proposal });

const Interpretation = z.discriminatedUnion("reading", [
  /** No effect: answered, and recorded at once. */
  z.strictObject({ reading: z.literal("reply"), text: z.string().min(1) }),
  /** The words answer an open message; shown back, and recorded once the person confirms. */
  z.strictObject({
    reading: z.literal("answer"),
    text: z.string().min(1),
    message: id,
    option: id,
    why: z.string().optional(),
  }),
  /** The words say "wait": a hold, shown back. `work` when the words are not about one. */
  z.strictObject({ reading: z.literal("hold"), text: z.string().min(1), work: id.optional() }),
  /** Several readings are possible: each is an option. */
  z.strictObject({
    reading: z.literal("alternatives"),
    text: z.string().min(1),
    about: z.string().optional(),
    alternatives: z.array(Alternative).min(2),
  }),
]);

/** A proposal that confirming could not carry out is never shown: it is checked as the person's own choice. */
function checkProposal(st: State, ctx: Ctx, person: string, p: Proposal, work: string | undefined) {
  const own = { ...ctx, by: { kind: "person" as const, id: person } };
  if (p.kind === "hold") {
    const w = work === undefined ? undefined : st.derived.works[work];
    if (!w) throw new Error("a hold is about a work: say which one (work)");
    if (w.state !== "running" && w.state !== "before-g1")
      throw new Error(`${w.id} is ${w.state}: it cannot be held now`);
    return;
  }
  const target = st.derived.open.find((m) => m.id === p.message);
  if (!target) throw new Error(`${p.message} is not open`);
  const bad = refusal(
    st,
    ctx,
    eventOf(own, "choice.made", target.about, {
      message: p.message,
      option: p.option,
      ...(p.why ? { why: p.why } : {}),
    }),
  );
  if (bad) throw new Error(`${person} could not answer ${p.message} with ${p.option}: ${bad}`);
}

/**
 * `interpret <words>`: how the AI read someone's words, as JSON. A reply is
 * recorded at once. Anything that would answer a message or hold a work is
 * shown back as a confirmation addressed to the person who spoke; it moves
 * nothing until they choose `confirm`.
 */
export async function interpret(
  io: Io,
  wordsId: string | undefined,
  opts: WorkOptions,
): Promise<number> {
  if (!wordsId) throw new Error("interpret takes <words id> and the reading as JSON on stdin");
  let raw: unknown;
  try {
    raw = JSON.parse(await input(io, opts.file));
  } catch (error) {
    throw new Error(`the reading is not JSON: ${(error as Error).message}`);
  }
  const parsed = Interpretation.safeParse(raw);
  if (!parsed.success) throw new Error(`not a reading:\n${z.prettifyError(parsed.error)}`);
  const reading = parsed.data;
  const ctx = await openCtx(io, opts.session);
  const st = await loadState(ctx);
  const words = st.derived.uninterpreted.find((w) => w.id === wordsId);
  if (!words)
    throw new Error(
      `${wordsId} is not waiting to be read (no such words, already read, or the author is not trusted)`,
    );
  const person = words.by.kind === "person" ? words.by.id : "";
  const wordsWork = workOf(words.about);

  if (reading.reading === "reply") {
    await appendEvent(ctx, "words.interpreted", words.about, {
      words: wordsId,
      reading: { kind: "reply" },
    });
    const reply = `reply-${wordsId}`;
    await appendEvent(ctx, "message.opened", words.about, {
      id: reply,
      messageKind: "reply",
      text: reading.text,
      blocking: false,
      options: [],
    });
    show(
      io,
      opts,
      { words: wordsId, reading: "reply", message: reply },
      `recorded the reply ${reply}`,
    );
    return 0;
  }

  // Everything else is a proposal: what it would do, checked now as the person's own choice.
  let about: About;
  let options: { key: string; label?: string }[];
  let extra: Record<string, unknown>;
  let held: { id: string; kind: string } | undefined;
  let heldSpec: string | undefined;
  let recorded:
    | { kind: "answer"; message: string; option: string }
    | { kind: "hold" }
    | { kind: "alternatives" };
  if (reading.reading === "answer") {
    const proposal = {
      kind: "answer" as const,
      message: reading.message,
      option: reading.option,
      ...(reading.why ? { why: reading.why } : {}),
    };
    const target = st.derived.open.find((m) => m.id === reading.message);
    if (!target) throw new Error(`${reading.message} is not open`);
    checkProposal(st, ctx, person, proposal, wordsWork);
    about = target.about;
    options = [{ key: CONFIRM_OPTIONS.confirm }, { key: CONFIRM_OPTIONS.cancel }];
    extra = { proposal };
    recorded = { kind: "answer", message: reading.message, option: reading.option };
  } else if (reading.reading === "hold") {
    const work = reading.work ?? wordsWork;
    checkProposal(st, ctx, person, { kind: "hold" }, work);
    about = { kind: "work", id: work ?? "" };
    held = work === undefined ? undefined : st.derived.works[work];
    heldSpec =
      reading.work === undefined && words.about.kind === "spec" ? words.about.spec : undefined;
    options = [{ key: CONFIRM_OPTIONS.confirm }, { key: CONFIRM_OPTIONS.cancel }];
    extra = { proposal: { kind: "hold" } };
    recorded = { kind: "hold" };
  } else {
    about = reading.about === undefined ? words.about : parseAbout(reading.about);
    const keys = reading.alternatives.map((a) => a.key);
    if (new Set(keys).size !== keys.length || keys.some((k) => k === CONFIRM_OPTIONS.cancel))
      throw new Error(`the alternatives' keys are unique, and none is ${CONFIRM_OPTIONS.cancel}`);
    for (const a of reading.alternatives) checkProposal(st, ctx, person, a.proposal, workOf(about));
    options = [
      ...reading.alternatives.map((a) => ({ key: a.key, ...(a.label ? { label: a.label } : {}) })),
      { key: CONFIRM_OPTIONS.cancel },
    ];
    extra = { proposals: Object.fromEntries(reading.alternatives.map((a) => [a.key, a.proposal])) };
    recorded = { kind: "alternatives" };
  }
  await appendEvent(ctx, "words.interpreted", words.about, { words: wordsId, reading: recorded });
  const message = `confirm-${wordsId}`;
  await appendEvent(ctx, "message.opened", about, {
    id: message,
    messageKind: "confirmation",
    text: held ? holdConfirmationText(held, heldSpec, reading.text) : reading.text,
    blocking: true,
    addressee: person,
    options,
    ...extra,
  });
  show(
    io,
    opts,
    { words: wordsId, reading: recorded.kind, message, to: person },
    `shown back to ${person} as ${message}; it moves nothing until they choose confirm`,
  );
  return 0;
}

// --- ask ------------------------------------------------------------------------

const Asked = z.strictObject({
  text: z.string().min(1).optional(),
  blocking: z.boolean().optional(),
  to: id.optional(),
  options: z.array(z.strictObject({ key: id, label: z.string().optional() })).optional(),
  recommendation: id.optional(),
  /** For a follow-up to a No-Go: the gate message that was answered. */
  follows: id.optional(),
});

const ASKABLE = ["question", "hold-question", "no-go-follow-up"] as const;

/**
 * `ask <about> --kind <kind>`: an AI to person message, its details as JSON.
 * A question does not block unless it says so (the AI takes its recommendation
 * and goes on). The hold question and the No-Go follow-up have fixed shapes:
 * the CLI fills them in, so that they cannot be asked wrongly.
 */
export async function ask(
  io: Io,
  aboutText: string | undefined,
  opts: WorkOptions,
): Promise<number> {
  const kind = opts.kind ?? "question";
  if (!aboutText || !(ASKABLE as readonly string[]).includes(kind))
    throw new Error(
      `ask takes <about> [--kind ${ASKABLE.join("|")}] and the details as JSON on stdin`,
    );
  let raw: unknown = {};
  try {
    const text = (await input(io, opts.file)).trim();
    if (text !== "") raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`the details are not JSON: ${(error as Error).message}`);
  }
  const parsed = Asked.safeParse(raw);
  if (!parsed.success) throw new Error(`not a message:\n${z.prettifyError(parsed.error)}`);
  const given = parsed.data;
  let about = parseAbout(aboutText);
  const ctx = await openCtx(io, opts.session);
  const st = await loadState(ctx);
  assertExists(st, about);
  const work = workOf(about);
  const w = work === undefined ? undefined : st.derived.works[work];

  let message: Record<string, unknown>;
  const messageId = newId(kind === "question" ? "q" : kind === "hold-question" ? "hold" : "nogo");
  if (kind === "hold-question") {
    if (!w) throw new Error("the hold question is about a work");
    if (w.state !== "held") throw new Error(`${w.id} is ${w.state}: only a held work is asked`);
    if (st.derived.open.some((m) => m.messageKind === "hold-question" && workOf(m.about) === w.id))
      throw new Error(`the hold question of ${w.id} is already open`);
    const options = holdOptions(w.kind);
    if (given.recommendation && !options.some((o) => o.key === given.recommendation))
      throw new Error(
        `${given.recommendation} is not one of ${options.map((o) => o.key).join(", ")}`,
      );
    about = { kind: "work", id: w.id };
    message = {
      text: given.text ?? holdQuestionText(w, options, given.recommendation),
      blocking: true,
      // Asked of the person who held it, whoever else is trusted.
      ...(w.heldBy ? { addressee: w.heldBy } : {}),
      options,
      ...(given.recommendation ? { recommendation: given.recommendation } : {}),
    };
  } else if (kind === "no-go-follow-up") {
    const u = st.derived.unexplained.find((x) => x.message === given.follows);
    if (!u)
      throw new Error("follows takes the gate message that was answered No-Go with no reason");
    if (aboutKey(u.about) !== aboutKey(about))
      throw new Error(`that No-Go is about ${aboutKey(u.about)}`);
    // Where to restart: a spec goes back to a phase; an epic is simply rewritten.
    const options =
      given.options ??
      (u.about.kind === "spec"
        ? LIGHT_PHASES.map((key) => ({ key }))
        : [{ key: "rewrite", label: "Rewrite the epic" }]);
    message = {
      text: given.text ?? "What was wrong, and where should it restart?",
      blocking: true,
      addressee: u.by,
      options,
      follows: u.message,
      ...(given.recommendation ? { recommendation: given.recommendation } : {}),
    };
  } else {
    if (!given.text || !given.options || given.options.length === 0)
      throw new Error("a question takes text and options");
    if (given.recommendation && !given.options.some((o) => o.key === given.recommendation))
      throw new Error(`the recommendation ${given.recommendation} is not one of its options`);
    message = {
      text: given.text,
      blocking: given.blocking ?? false,
      ...(given.to ? { addressee: given.to } : {}),
      options: given.options,
      ...(given.recommendation ? { recommendation: given.recommendation } : {}),
    };
  }
  await appendEvent(ctx, "message.opened", about, {
    id: messageId,
    messageKind: kind,
    ...message,
  });
  show(
    io,
    opts,
    { message: messageId, kind, blocking: message.blocking, to: message.addressee ?? null },
    `opened ${messageId} (${kind}${message.blocking ? ", blocking" : ""}${message.addressee ? `, to ${message.addressee}` : ""})`,
  );
  return 0;
}

// --- change closed ----------------------------------------------------------------

/**
 * `change closed <change> --by <person>`: a change closed by hand, as a fact.
 * It is taken as a hold by the person who closed it (derived: the work is held,
 * and the hold question is theirs). Nothing here detects a closing: whoever
 * learns of it (a person, an adapter) records it.
 */
export async function changeClosed(
  io: Io,
  change: string | undefined,
  opts: WorkOptions,
): Promise<number> {
  if (!change || !opts.by) throw new Error("change closed takes <change> --by <person>");
  const ctx = await openCtx(io, opts.session);
  const st = await loadState(ctx);
  const known = st.derived.changes[change];
  if (!known) throw new Error(`there is no change ${change}`);
  if (known.status !== "open") throw new Error(`${change} is ${known.status}, not open`);
  const own = { ...ctx, by: { kind: "person" as const, id: opts.by } };
  const event = eventOf(own, "change.closed", known.about, { change });
  const bad = refusal(st, ctx, event);
  if (bad) throw new Error(bad);
  await appendEvent(own, "change.closed", known.about, { change });
  const after = await loadState(ctx, { ingest: false });
  const w = after.derived.works[workOf(known.about) ?? ""];
  show(
    io,
    opts,
    { change, by: opts.by, work: w?.id ?? null, state: w?.state ?? null },
    `${change} closed by ${opts.by}${w?.state === "held" ? `; ${w.id} is held, and the hold question is theirs` : ""}`,
  );
  return 0;
}
