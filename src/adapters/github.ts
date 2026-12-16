import { type ChangeState, liveSpecs, type OpenMessage } from "../core/derive.js";
import { type About, aboutKey, type Gate, REJECT_OPTION } from "../core/events.js";
import { ordinal, roundOfGate } from "../core/gates.js";
import { epicBranch, specBranch } from "../core/names.js";
import type { Adapter, Inbound, View, WorkView } from "../core/sync.js";
import type { Change, CodeHost, ListedChange } from "../host/host.js";
import type { Forum, HostComment } from "./github-forum.js";
import {
  capped,
  EYES,
  humanLayerOf,
  isClosed,
  isNotice,
  isOwn,
  isReleaseNote,
  isRetiredNotice,
  messageOf,
  noticeKeyOf,
  parseCommand,
  renderClosed,
  renderMessage,
  renderNotice,
  renderNoticeClosed,
  renderReleased,
  sectionOf,
  type Texts,
  THUMBS_DOWN,
  THUMBS_UP,
  textsOf,
} from "./github-text.js";

/**
 * The GitHub adapter (docs/model.md, "Adapters"). It shows the derived state on pull requests
 * and takes people's input back:
 *
 * - each open change has a pull request, a draft exactly while a person is wanted for something
 *   other than the change's own gate (a blocking message about its work);
 * - each open message is a comment on the pull request of the change it is about, listing its
 *   options; a 👍 on it is `confirm`, a 👎 `cancel`, a `/cupola <option>` comment any option;
 * - other comments are words; a pull request closed without a merge is a closed change.
 *
 * - what a person did is acknowledged with a 👀 on the comment, and a short comment says when the
 *   work moved on its own account (paused, resumed, both specs accepted, refused), so that a
 *   person who sees only the pull request is never left guessing.
 *
 * It keeps nothing: every run reads GitHub and the derived state and makes the first match the
 * second, so a missed or repeated run corrects itself. Its objects are found by looking (the
 * pull request of a branch, the comment carrying a message's marker).
 */

export const GITHUB = "github";

/** How many calls to the host run at once: enough to be quick, few enough not to trip its rate limits. */
const CONCURRENCY = 6;

/** A limit on calls running at once, shared by everything one adapter does. */
function pool(size: number): <T>(f: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  const release = () => {
    running -= 1;
    waiting.shift()?.();
  };
  return async (f) => {
    if (running >= size) await new Promise<void>((go) => waiting.push(go));
    running += 1;
    try {
      return await f();
    } finally {
      release();
    }
  };
}

/** The host of one repository, and where its changes go. */
export interface GithubRepo {
  host: CodeHost;
  forum: Forum;
  /** The branch a change is merged into. */
  base(change: ChangeState, view: View): Promise<string> | string;
}

export interface GithubOptions {
  /** The repository a change names, or undefined when it is not on GitHub (no adapter there). */
  repo(slug: string): GithubRepo | undefined;
  /** The language of what people read (the project's configured language); English when absent or not provided. */
  language?: string;
  /**
   * The title of an epic, when the epic's document is at hand (the log has none: titles live in
   * documents). A failure or no answer is not an error: the release note names the id alone.
   */
  epicTitle?(work: string): Promise<string | undefined> | string | undefined;
  /** The specs the epic's document has, when it can be read: the log only knows the ones that started. */
  /** Where the epic's document is in its repository (relative to the root), to show its human layer at the start gate. */
  epicPath?(work: string): Promise<string | undefined> | string | undefined;
  /** Tells people which long wait is on (a progress line on the error stream): opening a pull request takes seconds. */
  say?(line: string): void;
  /** The epic's specs in the document's order, each with the goal it states (when it does). */
  epicGoals?(
    work: string,
  ):
    | Promise<{ id: string; goal?: string }[] | undefined>
    | { id: string; goal?: string }[]
    | undefined;
  epicSpecs?(work: string): Promise<string[] | undefined> | string[] | undefined;
}

const workOfAbout = (about: About): string =>
  about.kind === "spec" ? about.work : about.kind === "work" ? about.id : "";

const workOf = (c: ChangeState): string => workOfAbout(c.about);

const label = (c: ChangeState): string =>
  c.about.kind === "spec" ? `${c.about.work}/${c.about.spec}` : workOf(c);

/** The message that is this change's own gate: it waits for the merge, so it does not make the change a draft. */
const ownGate = (c: ChangeState, m: OpenMessage) =>
  m.messageKind === "gate" && m.gate === c.gate && aboutKey(m.about) === aboutKey(c.about);

/**
 * Whether the pull request is a draft: a blocking message that is not a gate's is open for the
 * change's work (a question, a confirmation, a hold, a No-Go follow-up), whose answer comes
 * before anyone should merge. Another spec's own gate, and another spec's question, do not
 * hold this change.
 */
export function wantDraft(work: WorkView | undefined, c: ChangeState): boolean {
  return (
    work?.state === "held" ||
    (work?.open.some(
      (m) =>
        m.blocking &&
        m.messageKind !== "gate" &&
        (m.about.kind === "work" || aboutKey(m.about) === aboutKey(c.about)),
    ) ??
      false) ||
    beingUpdated(work, c)
  );
}

/**
 * Whether the AI is redoing the work behind an open change: its own gate's message is closed (the
 * base moved, or a No-Go sent it back) and no new one is open yet. The pull request is a draft
 * meanwhile, and ready again when the gate opens again.
 */
export function beingUpdated(work: WorkView | undefined, c: ChangeState): boolean {
  return (
    c.status === "open" &&
    (work?.state === "running" || work?.state === "before-g1") &&
    !work.open.some((m) => ownGate(c, m))
  );
}

/** Whether merging the change puts the work on the default branch: the release of a spec alone, or of the epic. */
/** Merging puts work where users run it: a release, or a single spec's acceptance (never a catalog's). */
const releases = (c: ChangeState): boolean =>
  c.gate === "G3" || (c.gate === "G2" && c.about.kind === "spec" && !c.base);

/** The notes a gate's text points to (its spec's note, or each spec's on the epic branch). */
const NOTE_PATH = /(?:[\w.@-]+\/)+(?:note\.md|notes\/impl\.md)/g;

const code = (s: string) => `\`${s}\``;

/** The spec a note belongs to, as a person names it (the folder next to the note), not its path. */
const specOfNote = (path: string): string =>
  /([^/]+)\/(?:note\.md|notes\/impl\.md)$/.exec(path)?.[1] ?? path;

/** The sentences of a gate's text that send a person to a file (G2 and G3): the logged text keeps them. */
const G2_POINTER =
  / To judge it, follow "How to try" in (\S+) \(on the branch [^)]*\)(?:\. (Other specs[^\n]*))?/;
const G3_POINTER = / How to try it: (\S+) \(on [^)]*\)/g;

/** The gate's text as a person reads it on the pull request: no pointer to a file whose "How to try" is shown there. */
export function visibleGateText(gateText: string, shown: string): string {
  if (shown === "") return gateText;
  return gateText
    .replace(G2_POINTER, (whole, path: string, rest?: string) =>
      shown.includes(path) ? (rest ? ` ${rest}` : "") : whole,
    )
    .replace(/\.\.(?=\s)/g, ".")
    .replace(G3_POINTER, (whole, path: string) => (shown.includes(path) ? "" : whole));
}

/**
 * The "How to try" sections of the notes a gate's text points to, read from the change's branch
 * as the host has it, each cut to a sensible length and followed by a link to the whole file.
 * A missing file or section, or a host that cannot say, adds nothing.
 */
export async function howToTryOf(
  host: CodeHost,
  branch: string,
  gateText: string | undefined,
  t: Texts,
): Promise<string[]> {
  if (!gateText || !host.readFile) return [];
  const paths = [...new Set(gateText.match(NOTE_PATH) ?? [])];
  // A release gate lists "- <spec> (<component>): <goal>. How to try it: <path> (...)": the goal names the section.
  const goalOf = new Map<string, string>();
  for (const m of gateText.matchAll(/^- \S+ \([^)]*\): (.*?)\. How to try it: (\S+)/gm))
    if (m[1] && m[2]) goalOf.set(m[2], m[1]);
  const perFile = paths.length <= 1 ? 2000 : Math.max(500, Math.floor(6000 / paths.length));
  const parts: string[] = [];
  for (const path of paths) {
    const text = await host.readFile(branch, path).catch(() => undefined);
    const section = text === undefined ? undefined : sectionOf(text, "How to try");
    if (!section) continue;
    const url = await (async () => host.fileUrl?.(branch, path))().catch(() => undefined);
    parts.push(
      ...(paths.length > 1 ? [`**${goalOf.get(path) ?? specOfNote(path)}**`, ""] : []),
      capped(section, perFile, t.seeFile),
      "",
      t.fullNote(path, url),
      "",
    );
  }
  return parts.length === 0 ? [] : [`## ${t.howToTry}`, "", ...parts];
}

/**
 * The epic's "To judge" section as a person reads it: each point the AI settled ("<point> — adopted:
 * <what>") says what was gone with, and that a person can say otherwise. Anything else is left as written.
 */
export function choicesOf(layer: string, t: Texts): string {
  const out: string[] = [];
  let inSection = false;
  let led = false;
  for (const line of layer.split("\n")) {
    const heading = /^(#{2,6})\s+(.*?)\s*$/.exec(line);
    if (heading) {
      inSection = /^To judge(?: at (?:G1|the start))?$/i.test(heading[2] ?? "");
      led = false;
      out.push(inSection ? `${heading[1]} ${t.choicesHeading}` : line);
      continue;
    }
    const point = inSection
      ? /^([-*]) (.*?) [\u2014\u2013] (?!decided by)(?:adopted:?\s*)?(.+)$/.exec(line)
      : null;
    if (point) {
      if (!led) {
        out.push(t.choicesLead, "");
        led = true;
      }
      const choice = (point[3] ?? "").trim().replace(/[\s.\u3002]+$/u, "");
      out.push(`${point[1]} ${point[2]} \u2014 ${t.wentWith(choice)}`);
      continue;
    }
    out.push(line);
  }
  return out.join("\n").trim();
}

/** How much of the epic's own words the start gate's description carries before it points to the file. */
const EPIC_LAYER_MAX = 3500;

/**
 * What the person who starts an epic judges: the human layer of the epic's document, read from
 * the epic's branch as the host has it, cut to a sensible length with a link to the whole file.
 * No path, no file or a host that cannot say adds nothing.
 */
export async function epicLayerOf(
  host: CodeHost,
  branch: string,
  path: string | undefined,
  t: Texts,
): Promise<string[]> {
  if (!path || !host.readFile) return [];
  const text = await host.readFile(branch, path).catch(() => undefined);
  const layer = text === undefined ? "" : choicesOf(humanLayerOf(text), t);
  if (layer === "") return [];
  const url = await (async () => host.fileUrl?.(branch, path))().catch(() => undefined);
  return [
    `## ${t.epicHeading}`,
    "",
    capped(layer, EPIC_LAYER_MAX, t.seeFile),
    "",
    t.fullEpic(path, url),
    "",
  ];
}

/**
 * The epic's title as G1's message says it ("G1: accept epic <id>: <title>", before the attempt
 * note), so that the pull request's title follows a revision of the epic's title or goal.
 */
export function epicTitleOfGate(gateText: string | undefined): string | undefined {
  const m =
    /^G1: accept epic [^:\n]+: (.+?)(?: \(the \w+ attempt;[^\n]*?\))?\. Accept it by merging/s.exec(
      gateText ?? "",
    );
  return m?.[1]?.trim() || undefined;
}

/** What a gate's text says, in the pieces a person reads (the text itself is for the log and the AI). */
export interface GateParts {
  /** What merging starts, accepts or releases, as a person names it. */
  subject?: string | undefined;
  /** What changed since the last attempt, or the note of a rethink. */
  changed: string;
  /** The goals this gate delivers (one at the acceptance of a spec, one for each spec at the release). */
  delivers: string[];
  /** Merging this spec is the whole epic's release. */
  whole: boolean;
  /** The epic's title, where the gate says it. */
  epic?: string | undefined;
  /** How each spec is planned (start gate), by goal. */
  plannedAs: [string, "quick" | "full"][];
}

/** The sentence every gate's text starts with: its pull-request-specific part is the branch to merge. */
const GATE_HEAD = /^[\s\S]*?; or answer No-Go \(reject\) with the reason\.\s*/;

export function partsOfGate(gate: Gate, text: string | undefined): GateParts {
  const parts: GateParts = { changed: "", delivers: [], whole: false, plannedAs: [] };
  if (!text) return parts;
  const headed = GATE_HEAD.test(text);
  let rest = text.replace(GATE_HEAD, "").trim();
  if (gate === "G1") {
    parts.subject = epicTitleOfGate(text);
    const planned = /\s*Planned as: (.*)$/s.exec(rest);
    if (planned) {
      for (const m of (planned[1] ?? "").matchAll(
        /(.*?): (quick|full design) path(?:; |\.?\s*$)/gs,
      ))
        if (m[1]) parts.plannedAs.push([m[1].trim(), m[2] === "quick" ? "quick" : "full"]);
      rest = rest.slice(0, planned.index);
    }
    rest = rest.replace(/(?:^|\s)Plan: .*$/s, "");
    parts.changed = rest.trim();
  } else if (gate === "G2") {
    const epic = /of epic "(.+?)"\. This spec delivers/s.exec(text)?.[1];
    const goal = /This spec delivers: (.+?)\.(?= It is the whole epic| To judge it)/s.exec(
      text,
    )?.[1];
    const catalog = /^G2: accept catalog \S+: (.*?) \(merging it records it\)/s.exec(text)?.[1];
    parts.subject = goal ?? catalog ?? epic;
    parts.epic = epic;
    if (goal) parts.delivers.push(goal);
    parts.whole = text.includes("It is the whole epic");
    parts.changed = headed ? rest : "";
  } else {
    parts.subject =
      /^G3: release epic [^:\n]+: (.+?)(?: \(the \w+ attempt;[^\n]*?\))?\. Accept it by merging/s.exec(
        text,
      )?.[1];
    const at = rest.indexOf("This releases epic");
    parts.changed = (at < 0 ? rest : rest.slice(0, at)).trim();
    for (const m of rest.matchAll(/^- \S+ \([^)]*\): (.*?)\. How to try it: /gm))
      if (m[1]) parts.delivers.push(m[1]);
  }
  return parts;
}

/** Title and description of a pull request, made from the gate and the work, never from a template. */
export function describeChange(
  c: ChangeState,
  base: string,
  gate: OpenMessage | undefined,
  draft = false,
  t: Texts = textsOf("en"),
  extras: {
    howToTry?: string[];
    /** The epic's own words (start gate only), from `epicLayerOf`. */
    epicLayer?: string[];
    otherSpecsPending?: boolean;
    releases?: boolean;
  } = {},
) {
  const round = gate ? roundOfGate(gate.id) : undefined;
  const again = round !== undefined && round > 1 ? t.attempt(ordinal(round)) : "";
  const gateText = gate?.text;
  const epicTitle = c.gate === "G1" ? epicTitleOfGate(gateText) : undefined;
  const parts = partsOfGate(c.gate, gateText);
  const wholeEpic = c.gate === "G2" && parts.whole;
  const title = wholeEpic
    ? `${t.releaseTitle}: ${parts.epic ?? label(c)}${again}`
    : `${c.gate} ${t.gateNames[c.gate]}: ${label(c)}${epicTitle ? ` (${epicTitle})` : ""}${again}`;
  const shown = extras.howToTry ?? [];
  const paths = [...new Set(gateText?.match(NOTE_PATH) ?? [])];
  const judged: string[] = [];
  if (c.gate === "G1") {
    if (extras.epicLayer && extras.epicLayer.length > 0) judged.push("", ...extras.epicLayer);
    if (parts.plannedAs.length > 0)
      judged.push("", t.pathsDefined, "", t.plannedAs(parts.plannedAs));
  } else {
    if (parts.delivers.length > 0)
      judged.push(
        "",
        `## ${c.gate === "G3" ? t.deliversRelease : t.deliversSpec}`,
        "",
        ...(parts.delivers.length === 1
          ? [`${parts.delivers[0]}`]
          : parts.delivers.map((d) => `- ${d}`)),
      );
    if (shown.length > 0) judged.push("", ...shown);
    else if (paths.length > 0 && c.gate === "G2") judged.push("", t.followNote(paths[0] ?? ""));
    judged.push("", t.tryBranch(c.ref));
  }
  // The release of a single spec says the little a person needs; how Cupola reacts goes to the footer.
  const process = wholeEpic || (c.gate === "G2" && extras.releases === true);
  const processLines = [t.prSync, extras.otherSpecsPending ? t.prSpecsPending : t.prConflict];
  const body = [
    wholeEpic
      ? t.prReleaseLead(parts.epic ?? label(c), base)
      : t.prLead(c.gate, parts.subject ?? label(c)),
    ...(parts.changed ? ["", parts.changed] : []),
    ...(gateText && parts.subject === undefined && c.gate !== "G1" && parts.delivers.length === 0
      ? ["", visibleGateText(gateText, shown.join("\n"))]
      : []),
    ...judged,
    "",
    `## ${t.howToAnswer}`,
    "",
    t.prMerging,
    ...(extras.releases ? [t.prDeployed(base)] : []),
    t.prReject(),
    t.prOther,
    ...(draft ? [t.prDraft] : []),
    ...(process ? [] : processLines),
    "",
    "<details>",
    `<summary>${t.detailsSummary}</summary>`,
    "",
    t.prDetails(c.gate, t.gateNames[c.gate], label(c), base),
    ...(process ? processLines.map((l) => `\n${l}`) : []),
    ...t.prGlossary(c.gate).map((g) => `\n${g}`),
    "",
    "</details>",
  ].join("\n");
  return { title, body };
}

/**
 * What a merged change released, if it did: the epic that is done because this change was merged
 * as the last of its gates (G3, or the only spec's G2). A person who merged it sees nothing else
 * of that on GitHub. The first of the gate's changes carries the note.
 */
export function releasedBy(
  view: View,
  c: ChangeState,
): { epic: string; operations: string[]; specs: string[]; dropped: string[] } | undefined {
  const w = view.derived.works[workOf(c)];
  if (c.status !== "merged" || w?.kind !== "epic" || w.state !== "done") return undefined;
  const merged = Object.values(view.derived.changes).filter(
    (x) => workOf(x) === w.id && x.status === "merged",
  );
  const last = merged.some((x) => x.gate === "G3") ? "G3" : "G2";
  if (c.gate !== last || merged.find((x) => x.gate === last)?.change !== c.change) return undefined;
  const operations = Object.values(view.derived.works)
    .filter((o) => o.kind === "operation" && o.from !== undefined && epicOf(o.from) === w.id)
    .map((o) => o.id);
  return {
    epic: w.id,
    operations,
    specs: liveSpecs(w).map((x) => x.id),
    dropped: Object.values(w.specs)
      .filter((x) => x.dropped)
      .map((x) => x.id),
  };
}

/** The reasons of the refusals (No-Go) of a gate, by round: the reason given, or what its author said to the follow-up. */
function refusalsOf(view: View, c: ChangeState): { id: string; round: number; reason: string }[] {
  const slug = c.about.kind === "spec" ? `${c.about.work}-${c.about.spec}` : workOf(c);
  const prefix = `gate-${slug}-${c.gate.toLowerCase()}-`;
  const entries = Object.entries(view.derived.answers);
  const out: { id: string; round: number; reason: string }[] = [];
  entries.forEach(([id, a], at) => {
    if (!id.startsWith(prefix) || a.messageKind !== "gate" || a.option !== REJECT_OPTION) return;
    const followUp = entries
      .slice(at + 1)
      .find(
        ([, f]) => f.messageKind === "no-go-follow-up" && aboutKey(f.about) === aboutKey(c.about),
      );
    const reason = a.why?.trim() || followUp?.[1].why?.trim();
    const round = roundOfGate(id);
    if (reason && round !== undefined) out.push({ id, round, reason });
  });
  return out;
}

/** The notices whose reason can end later, so that the change is looked at again. */
const MAY_END = /^(held|pause|draft|conflict|accepted|updating|refused):/;

/** Whether two descriptions are the same text, whatever line endings and trailing space the host keeps. */
const sameText = (a: string, b: string): boolean =>
  a.replace(/\r\n/g, "\n").trimEnd() === b.replace(/\r\n/g, "\n").trimEnd();

/**
 * The first complete sentence of a text, to quote it: never cut in the middle. Empty when even
 * that is too long to quote (the caller then does not quote).
 */
export const firstSentence = (text: string, max = 160): string => {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  const end = /[.!?。！？](?=\s|$)/u.exec(line);
  const sentence = (end ? line.slice(0, end.index + 1) : line).replace(/[\s.。]+$/u, "");
  return sentence.length <= max ? sentence : "";
};

/** A short comment that says the work moved, said once (its key is its marker). */
interface Notice {
  key: string;
  text: string;
}

/**
 * The last spec of an epic with several specs was accepted: the change merged last says so,
 * until the release gate opens (then it is the AI's turn and a gate shows).
 */
function acceptedNotice(
  view: View,
  c: ChangeState,
  t: Texts,
  documented?: string[],
): Notice | undefined {
  const w = view.derived.works[workOf(c)];
  if (c.status !== "merged" || c.gate !== "G2" || c.about.kind !== "spec" || w?.kind !== "epic")
    return undefined;
  if (w.state === "done" || w.state === "stopped") return undefined;
  const specs = documented && documented.length > 0 ? documented : liveSpecs(w).map((x) => x.id);
  if (specs.length < 2) return undefined;
  const changes = Object.values(view.derived.changes).filter((x) => workOf(x) === w.id);
  if (changes.some((x) => x.gate === "G3")) return undefined;
  const open = view.works.find((x) => x.work === w.id)?.open ?? [];
  if (open.some((m) => m.messageKind === "gate" && m.gate === "G3")) return undefined;
  const accepted = changes.filter(
    (x) => x.gate === "G2" && x.status === "merged" && x.about.kind === "spec",
  );
  const acceptedSpecs = new Set(accepted.map((x) => (x.about.kind === "spec" ? x.about.spec : "")));
  if (!specs.every((sp) => acceptedSpecs.has(sp))) return undefined;
  // The one merged last (when it was merged, then when it was opened) carries the note.
  const order = new Map(changes.map((x, i) => [x.change, i]));
  const latest = accepted.reduce((a, b) => {
    const [ma, mb] = [a.mergedAt ?? "", b.mergedAt ?? ""];
    return mb > ma || (mb === ma && (order.get(b.change) ?? 0) > (order.get(a.change) ?? 0))
      ? b
      : a;
  });
  if (latest.change !== c.change) return undefined;
  return { key: `accepted:${w.id}`, text: t.accepted(specs.length) };
}

/** Which attempt of its gate a change answers (`change-<work>-g1-<round>`), when it is not the first. */
const roundOfChange = (change: string): number | undefined => {
  const n = Number(/^change-.+-g[123]-(\d+)(?:-.+)?$/.exec(change)?.[1]);
  return n > 1 ? n : undefined;
};

/** The epic an operation's creation names: "the release of epic <id> (spec ...)" or "... of epic <id>". */
const epicOf = (from: string): string | undefined => /\bepic (\S+?)(?: \(|$)/.exec(from)?.[1];

/** How a person is pointed to a pull request: `#12` within a repository, the address across repositories. */
const linkTo = (pr: Change, repoOfPr: string, from: string): string =>
  repoOfPr === from ? `#${pr.number}` : pr.url;

/** A title without the mark a closed pull request's title carries. */
const unclosed = (title: string, t: Texts): string => {
  const mark = t.closedTitle("");
  return title.startsWith(mark) ? title.slice(mark.length) : title;
};

/** A change, its repository and its pull request (when it has one) for the length of one run. */
interface Seen {
  change: ChangeState;
  repo: GithubRepo;
  pr?: Change;
  /** `<repo>#<number>`: what host IDs are made from. */
  key?: string;
  /** Its comments, when the host listed them with it. */
  listed?: HostComment[];
}

/** A change of the log and the changes of the host that carry its branch, newest first, and which of them is its own. */
const byNumberDesc = (a: Change, b: Change) => b.number - a.number;

/** Whether the host said what it says of something that is not there (a comment someone deleted, a pull request just replaced). */
const isGone = (error: unknown): boolean => /not found|\b404\b/i.test((error as Error).message);

/**
 * Two processes may work on the same pull request at once, so a comment or pull request that was
 * read a moment ago can be gone when it is written to. Editing or reacting to a comment that is
 * gone changes nothing that matters: nothing is said, and the next run looks again. A post is tried
 * once more (a pull request just made may not be visible yet), and then dropped the same way.
 */
export function vanishing(
  forum: Forum,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Forum {
  return new Proxy(forum, {
    get(from, key, receiver) {
      const v = Reflect.get(from, key, receiver);
      if (typeof v !== "function") return v;
      if (key === "edit" || key === "addReaction")
        return async (...a: unknown[]) => {
          try {
            return await v.apply(from, a);
          } catch (error) {
            if (!isGone(error)) throw error;
          }
        };
      if (key === "post")
        return async (...a: unknown[]) => {
          try {
            return await v.apply(from, a);
          } catch (error) {
            if (!isGone(error)) throw error;
          }
          await wait(500);
          try {
            return await v.apply(from, a);
          } catch (error) {
            if (!isGone(error)) throw error;
            return "";
          }
        };
      return v.bind(from);
    },
  });
}

export function githubAdapter(rawOpts: GithubOptions): Adapter {
  /** What was done on the host since the last report, one line each (reads are not counted). */
  const did: string[] = [];
  /** An object whose calls of the named methods are noted in `did`, once they succeed. */
  const noting = <T extends object>(target: T, says: Record<string, string>, slug: string): T =>
    new Proxy(target, {
      get(from, key, receiver) {
        const v = Reflect.get(from, key, receiver);
        if (typeof v !== "function") return v;
        const say = typeof key === "string" ? says[key] : undefined;
        return say
          ? async (...a: unknown[]) => {
              const out = await v.apply(from, a);
              did.push(`${say} on ${slug}`);
              return out;
            }
          : v.bind(from);
      },
    });
  /** What was listed of each repository's changes, kept for the length of one command (see `snapshotOf`). */
  const snapshots = new Map<
    string,
    Promise<{ changes: ListedChange[]; complete: boolean } | undefined>
  >();
  /** Anything written to a host makes what was read of it stale. */
  const written = <T extends object>(target: T, methods: string[], slug: string): T =>
    new Proxy(target, {
      get(from, key, receiver) {
        const v = Reflect.get(from, key, receiver);
        if (typeof v !== "function") return v;
        return typeof key === "string" && methods.includes(key)
          ? async (...a: unknown[]) => {
              snapshots.delete(slug);
              return v.apply(from, a);
            }
          : v.bind(from);
      },
    });
  const wrapped = new Map<string, GithubRepo | undefined>();
  const opts: GithubOptions = {
    ...rawOpts,
    repo(slug) {
      if (wrapped.has(slug)) return wrapped.get(slug);
      const r = rawOpts.repo(slug);
      const out = r && {
        ...r,
        host: written(
          noting(
            r.host,
            {
              openChange: "opened a pull request",
              updateChange: "refreshed the description of a pull request",
              closeChange: "closed a pull request",
              markDraft: "made a pull request a draft",
              markReady: "made a pull request ready",
            },
            slug,
          ),
          ["openChange", "updateChange", "closeChange", "markDraft", "markReady", "retargetChange"],
          slug,
        ),
        forum: written(
          vanishing(noting(r.forum, { post: "posted a comment", edit: "updated a comment" }, slug)),
          ["post", "edit", "addReaction"],
          slug,
        ),
      };
      wrapped.set(slug, out);
      return out;
    },
  };
  const t = textsOf(opts.language);
  const limited = pool(CONCURRENCY);
  /**
   * Finished changes whose pull requests carried nothing left to close: not looked at again by
   * this process. Only a saving; a new process looks once more, and finds nothing to do.
   */
  const settled = new Set<string>();
  /** Comments already marked as read by this process (`<repo>#<number>/<comment>`): only a saving, the host is the truth. */
  const acked = new Set<string>();
  const accounts = new Map<GithubRepo, Promise<string | undefined>>();
  const accountOf = (repo: GithubRepo) => {
    let a = accounts.get(repo);
    if (!a) {
      a = Promise.resolve(repo.forum.account()).catch(() => undefined);
      accounts.set(repo, a);
    }
    return a;
  };

  /** Marks a comment read with a 👀, once: a failure is a warning, never more. */
  async function acknowledge(
    repo: GithubRepo,
    comment: HostComment,
    key: string,
    c: ChangeState,
    warnings: string[],
  ): Promise<void> {
    const mark = `${key}/${comment.id}`;
    if (acked.has(mark)) return;
    try {
      if ((comment.eyes ?? 0) > 0) {
        const me = await accountOf(repo);
        // Without knowing the account, a 👀 that is there is taken as ours.
        const mine =
          me === undefined ||
          (await repo.forum.reactions(comment.id)).some(
            (r) => r.content === EYES && r.author === me,
          );
        if (mine) {
          acked.add(mark);
          return;
        }
      }
      await repo.forum.addReaction(comment.id, EYES);
      acked.add(mark);
    } catch (error) {
      warnings.push(`${c.change}: could not mark a comment as read: ${(error as Error).message}`);
    }
  }

  const associations = new Map<string, Promise<string | undefined>>();
  /** What a login is to the repository, asked of the host once for the length of the process. */
  function associationOf(repo: GithubRepo, login: string): Promise<string | undefined> {
    const k = login.toLowerCase();
    let a = associations.get(k);
    if (!a) {
      a = Promise.resolve(repo.forum.association?.(login)).catch(() => undefined);
      associations.set(k, a);
    }
    return a;
  }

  /** Where a message is shown: its spec's change, or the work's latest, preferring one still open. */
  function targetOf(view: View, m: OpenMessage): ChangeState | undefined {
    const work = view.works.find((w) => w.open.some((o) => o.id === m.id));
    const changes = (work?.changes ?? []).filter(
      (c) => m.about.kind !== "spec" || aboutKey(c.about) === aboutKey(m.about),
    );
    return changes.findLast((c) => c.status === "open") ?? changes.at(-1);
  }

  const targetedChanges = (view: View): Set<string> =>
    new Set(view.works.flatMap((w) => w.open.flatMap((m) => targetOf(view, m)?.change ?? [])));

  /**
   * Everything the host lists of a repository's changes, asked once and kept until something is
   * written to the host or the command's reconcile is over: ingest and reconcile of one command
   * read the host once between them. Undefined when the host cannot list (each change is then asked for).
   */
  function snapshotOf(slug: string, repo: GithubRepo) {
    let p = snapshots.get(slug);
    if (!p) {
      p = repo.host.listChanges
        ? repo.host.listChanges().catch(() => undefined)
        : Promise.resolve(undefined);
      snapshots.set(slug, p);
    }
    return p;
  }

  /**
   * The pull request that is this change's own among the ones that carry its branch (newest
   * first). A branch is shared by the attempts and the gates of a work, so each state of change
   * has its own rule: an open change takes the newest one not merged (and not one Cupola retired:
   * a replaced one is closed for good); a merged change takes the merged one in its place among
   * the merged changes of that branch, never an open one (a later attempt shows there); a closed
   * one the newest not merged.
   */
  function ownPr(view: View, c: ChangeState, prs: ListedChange[]): ListedChange | undefined {
    if (c.status !== "merged") {
      const pr = prs.find((p) => p.state !== "merged");
      if (
        c.status === "open" &&
        pr?.state === "closed" &&
        pr.comments?.some((x) => isRetiredNotice(x.body))
      )
        return undefined;
      return pr;
    }
    const merged = prs.filter((p) => p.state === "merged");
    const siblings = Object.values(view.derived.changes)
      .map((x, order) => ({ x, order }))
      .filter(({ x }) => x.repo === c.repo && x.ref === c.ref && x.status === "merged");
    const mine = siblings.find(({ x }) => x.change === c.change);
    const later = siblings.filter(
      ({ x, order }) =>
        mine !== undefined &&
        ((x.mergedAt ?? "") > (c.mergedAt ?? "") ||
          ((x.mergedAt ?? "") === (c.mergedAt ?? "") && order > mine.order)),
    ).length;
    if (merged[later]) return merged[later];
    // Merged outside the host (a squash made by hand leaves its pull request open or closed): the
    // pull request is the newest of the branch, unless a change still open on it claims that.
    const claimed = Object.values(view.derived.changes).some(
      (x) => x.status === "open" && x.repo === c.repo && x.ref === c.ref,
    );
    return claimed ? undefined : merged.length === 0 ? prs[0] : undefined;
  }

  /** Every change that may need looking at, with its pull request found (never made). */
  async function find(view: View, warnings: string[]): Promise<Seen[]> {
    const targets = targetedChanges(view);
    const wanted: { change: ChangeState; repo: GithubRepo }[] = [];
    for (const c of Object.values(view.derived.changes)) {
      const repo = opts.repo(c.repo);
      if (!repo) continue;
      if (c.status !== "open" && !targets.has(c.change) && settled.has(c.change)) continue;
      wanted.push({ change: c, repo });
    }
    const slugs = [...new Set(wanted.map((w) => w.change.repo))];
    const lists = new Map(
      await Promise.all(
        slugs.map(async (slug) => {
          const repo = opts.repo(slug);
          return [slug, repo ? await snapshotOf(slug, repo) : undefined] as const;
        }),
      ),
    );
    const looked = await Promise.all(
      wanted.map(({ change: c, repo }) =>
        limited(async () => {
          try {
            const list = lists.get(c.repo);
            let prs: ListedChange[] = (list?.changes ?? []).filter((p) => p.branch === c.ref);
            // A host that cannot list, or one that stopped short, is asked for the branch itself.
            if (!list || (prs.length === 0 && !list.complete)) {
              const one = await repo.host.findChange(c.ref);
              prs = one ? [{ ...one, branch: c.ref }] : [];
            }
            prs = prs.sort(byNumberDesc);
            let pr = ownPr(view, c, prs);
            // A closed pull request is retired by the notice Cupola leaves on it: the comments say so.
            if (c.status === "open" && pr?.state === "closed" && !pr.comments) {
              const all = await repo.forum.comments(pr.number).catch(() => []);
              if (all.some((x) => isRetiredNotice(x.body))) pr = undefined;
            }
            return {
              seen: {
                change: c,
                repo,
                ...(pr ? { pr, key: `${c.repo}#${pr.number}` } : {}),
                ...(pr?.comments ? { listed: pr.comments } : {}),
              } as Seen,
            };
          } catch (error) {
            return { warning: `${c.change}: ${(error as Error).message}` };
          }
        }),
      ),
    );
    const out: Seen[] = [];
    for (const l of looked) {
      if (l.seen) out.push(l.seen);
      else if (l.warning) warnings.push(l.warning);
    }
    return out;
  }

  /** Starts reading the comments of each pull request at once (a few at a time); the reads are awaited where they are used. */
  function prefetchComments(list: Seen[]): Map<string, Promise<HostComment[]>> {
    const out = new Map<string, Promise<HostComment[]>>();
    for (const s of list) {
      if (!s.pr || !s.key || out.has(s.key)) continue;
      const { repo, pr } = s;
      const p = s.listed
        ? Promise.resolve(s.listed)
        : limited(() => repo.forum.comments(pr.number));
      // A failure is reported where the comments are used, never as an unhandled rejection.
      p.catch(() => undefined);
      out.set(s.key, p);
    }
    return out;
  }

  const open = (view: View, c: ChangeState) =>
    view.works.find((w) => w.work === workOf(c))?.open ?? [];

  /** Whether another spec of the epic is yet to be merged, so that this one's base may move under it. */
  /** The epic's own words for the description of its start gate; nothing for any other gate. */
  async function epicLayerFor(repo: GithubRepo, c: ChangeState): Promise<string[]> {
    if (c.gate !== "G1" || c.about.kind !== "work" || !opts.epicPath) return [];
    const path = await Promise.resolve(opts.epicPath(c.about.id)).catch(() => undefined);
    return epicLayerOf(repo.host, c.ref, path, t);
  }

  async function othersPending(view: View, c: ChangeState): Promise<boolean> {
    if (c.gate !== "G2" || c.about.kind !== "spec") return false;
    const w = view.derived.works[c.about.work];
    if (w?.kind !== "epic") return false;
    const documented = await (async () => opts.epicSpecs?.(w.id))().catch(() => undefined);
    const specs = documented && documented.length > 0 ? documented : liveSpecs(w).map((x) => x.id);
    const merged = new Set(
      Object.values(view.derived.changes)
        .filter((x) => workOf(x) === w.id && x.gate === "G2" && x.status === "merged")
        .map((x) => (x.about.kind === "spec" ? x.about.spec : "")),
    );
    const own = c.about.spec;
    return specs.some((sp) => sp !== own && !merged.has(sp));
  }

  /** Whether whom a message asks is not worth saying: the author of the pull request, or the only person who has taken part. */
  function isPlain(view: View, m: OpenMessage, pr: Change): boolean {
    if (!m.addressee) return false;
    if (pr.author !== undefined && pr.author === m.addressee) return true;
    const people = new Set<string>();
    for (const x of view.derived.words)
      if (x.trusted && x.by.kind === "person") people.add(x.by.id);
    for (const a of Object.values(view.derived.answers))
      if (a.by.kind === "person") people.add(a.by.id);
    return people.size === 1 && people.has(m.addressee);
  }

  /** What a merge answered, said once on the merged pull request (the release is said by its own note). */
  function mergeNotices(
    view: View,
    c: ChangeState,
    ctx: {
      documented?: string[] | undefined;
      title?: string | undefined;
      where?: ((c: ChangeState) => string | undefined) | undefined;
    },
  ): Notice[] {
    const w = view.derived.works[workOf(c)];
    if (c.status !== "merged" || !w) return [];
    if (c.gate === "G1" && c.about.kind === "work")
      return w.state === "done" || w.state === "stopped"
        ? []
        : [{ key: `merged:${c.change}`, text: t.started(roundOfChange(c.change)) }];
    if (c.gate !== "G2" || c.about.kind !== "spec" || w.kind !== "epic") return [];
    if (w.state === "done")
      return releasedBy(view, c)
        ? []
        : [
            {
              key: `released-with:${w.id}`,
              text: t.releasedWith(
                w.id,
                ctx.title,
                (() => {
                  const releasing = Object.values(view.derived.changes).find(
                    (x) => workOf(x) === w.id && releasedBy(view, x),
                  );
                  return releasing ? ctx.where?.(releasing) : undefined;
                })(),
              ),
            },
          ];
    if (w.state === "stopped") return [];
    const specs =
      ctx.documented && ctx.documented.length > 0 ? ctx.documented : liveSpecs(w).map((x) => x.id);
    if (specs.length < 2) return [];
    const done = new Set(
      Object.values(view.derived.changes)
        .filter(
          (x) =>
            workOf(x) === w.id &&
            x.gate === "G2" &&
            x.status === "merged" &&
            x.about.kind === "spec" &&
            specs.includes(x.about.spec),
        )
        .map((x) => (x.about.kind === "spec" ? x.about.spec : "")),
    );
    return done.size < specs.length
      ? [{ key: `merged:${c.change}`, text: t.acceptedOf(done.size, specs.length) }]
      : [];
  }

  /** Why a notice is over, when it is: what it said no longer holds. */
  function overReason(
    view: View,
    c: ChangeState,
    pr: Change,
    key: string,
  ): Parameters<Texts["noticeClosed"]>[0] | undefined {
    const at = key.indexOf(":");
    const kind = key.slice(0, at);
    const id = key.slice(at + 1);
    switch (kind) {
      case "merged":
      case "released-with":
        // A merge notice belongs to the merged pull request of its change, never to one of a later attempt.
        return pr.state !== "merged" ? "superseded" : undefined;
      case "pause": {
        const held = view.derived.works[id]?.state === "held";
        const asked = open(view, c).some((m) => m.messageKind === "hold-question");
        return !held || asked ? "pause" : undefined;
      }
      case "held":
        return view.derived.closedMessages.includes(id) ? "pause" : undefined;
      case "draft":
        return view.derived.closedMessages.includes(id) ? "question" : undefined;
      case "conflict":
        return c.status !== "open" || pr.state !== "open" || pr.conflicting === false
          ? "conflict"
          : undefined;
      case "updating": {
        // Ready again once a change of the same gate shows its gate (this one, or the round that replaced it).
        const of = view.derived.changes[id];
        if (!of || pr.state !== "open") return "superseded";
        const shown = Object.values(view.derived.changes).some(
          (x) =>
            x.status === "open" &&
            x.gate === of.gate &&
            aboutKey(x.about) === aboutKey(of.about) &&
            open(view, x).some((m) => ownGate(x, m)),
        );
        return shown ? "updated" : of.status === "open" ? undefined : "superseded";
      }
      case "refused": {
        // Over once a later round of the gate is shown (the notice's key is the refused round's message).
        const round = roundOfGate(id);
        const prefix = id.slice(0, id.length - String(round).length);
        const shown = open(view, c).some(
          (m) =>
            ownGate(c, m) && m.id.startsWith(prefix) && (roundOfGate(m.id) ?? 0) > (round ?? 0),
        );
        return round !== undefined && shown ? "refused" : undefined;
      }
      case "accepted":
        if (view.derived.works[id]?.state === "done") return "released";
        return Object.values(view.derived.changes).some((x) => workOf(x) === id && x.gate === "G3")
          ? "accepted"
          : undefined;
      default:
        return undefined;
    }
  }

  /** The notices an open change's pull request should carry, from the derived state alone. */
  function noticesOf(
    view: View,
    c: ChangeState,
    s: { flipped: boolean; has(key: string): boolean },
    pr: Change,
    ctx: {
      documented?: string[] | undefined;
      title?: string | undefined;
      /** Where a person finds the pull request of another change (a link), when it has one. */
      where?: ((c: ChangeState) => string | undefined) | undefined;
    } = {},
  ): Notice[] {
    const out: Notice[] = [];
    const documented = ctx.documented;
    const accepted = acceptedNotice(view, c, t, documented);
    if (accepted) out.push(accepted);
    out.push(...mergeNotices(view, c, ctx));
    if (c.status !== "open") return out;
    // (e) A pull request made a draft for a question says which, and how to answer it.
    const wk = view.works.find((x) => x.work === workOf(c));
    if (wantDraft(wk, c))
      for (const m of wk?.open ?? [])
        if (
          m.blocking &&
          m.messageKind !== "gate" &&
          m.messageKind !== "hold-question" &&
          (m.about.kind === "work" || aboutKey(m.about) === aboutKey(c.about))
        )
          out.push({
            key: `draft:${m.id}`,
            text: t.draftBecause(
              firstSentence(m.text),
              t.answerWith(
                m.options.map((o) => o.key),
                m.messageKind === "confirmation",
              ),
            ),
          });
    // (e2) The work behind the pull request is being redone: the pull request is a draft meanwhile.
    if (pr.state === "open" && beingUpdated(wk, c))
      out.push({ key: `updating:${c.change}`, text: t.updating });
    // (f) The base moved under a gate's pull request.
    if ((c.gate === "G2" || c.gate === "G3") && pr.state === "open" && pr.conflicting === true)
      out.push({ key: `conflict:${pr.head ?? "base"}`, text: t.conflict });
    // (g) The release gate opened: every spec was accepted, said where the person will look.
    if (c.gate === "G3" && view.derived.works[workOf(c)]?.kind === "epic" && pr.state === "open")
      out.push({ key: `accepted-g3:${workOf(c)}`, text: t.acceptedForRelease });
    // (a) A hold took effect: every pull request of the work says so, and where the question is.
    const holds = (wk?.open ?? []).filter((m) => m.messageKind === "hold-question");
    for (const m of holds) {
      const there = targetOf(view, m);
      out.push({
        key: `held:${m.id}`,
        text:
          !there || there.change === c.change
            ? t.held
            : t.heldElsewhere(ctx.where?.(there) ?? label(there)),
      });
    }
    if (holds.length === 0 && wk?.state === "held")
      out.push({ key: `pause:${wk.work}`, text: t.heldPending });
    // (b) A hold was answered "go on" and the pull request is ready again.
    const w = view.derived.works[workOf(c)];
    if (
      w &&
      w.state !== "held" &&
      !wantDraft(
        view.works.find((x) => x.work === w.id),
        c,
      )
    )
      for (const [id, a] of Object.entries(view.derived.answers))
        if (
          a.messageKind === "hold-question" &&
          a.option === "go-on" &&
          workOfAbout(a.about) === w.id &&
          (s.flipped || s.has(`held:${id}`))
        )
          out.push({ key: `resumed:${id}`, text: t.resumed });
    // (d) A No-Go was read; until the new attempt is shown, say so in one line (never the reason:
    // the new attempt and the closed gate comment show it).
    const last = refusalsOf(view, c).at(-1);
    if (last) {
      const next = open(view, c).find(
        (m) => ownGate(c, m) && (roundOfGate(m.id) ?? 0) > last.round,
      );
      if (!next) out.push({ key: `refused:${last.id}`, text: t.refused });
    }
    return out;
  }

  return {
    name: GITHUB,

    declares: () => ({ choices: true, closes: true }),

    async ingest(view) {
      const warnings: string[] = [];
      const inbound: Inbound[] = [];
      const targeted = targetedChanges(view);
      const found = await find(view, warnings);
      const fetched = prefetchComments(
        found.filter((s) => s.change.status === "open" || targeted.has(s.change.change)),
      );
      for (const s of found) {
        const { change: c, repo, pr, key } = s;
        if (!pr || !key) continue;
        if (c.status !== "open" && !targeted.has(c.change)) continue;
        try {
          // A pull request closed without a merge. A merge is git's to tell (the CLI reads it).
          if (c.status === "open" && pr.state === "closed") {
            const by = await repo.forum.closedBy(pr.number);
            if (by) {
              const association = await associationOf(repo, by);
              inbound.push({
                kind: "closed",
                change: c.change,
                by,
                ...(association ? { association } : {}),
                hostId: `${key}/closed`,
              });
            }
          }
          const comments = await (fetched.get(key) ?? repo.forum.comments(pr.number));
          // The messages whose comments are on this pull request, which commands may answer.
          const here = open(view, c).filter((m) => {
            const t = targetOf(view, m);
            return t?.change === c.change;
          });
          for (const comment of comments) {
            if (isOwn(comment.body)) {
              const id = messageOf(comment.body);
              const m = here.find((x) => x.id === id);
              if (m && !isClosed(comment.body)) {
                // A 👍 or 👎 is read: the comment it is on says so with a 👀.
                const before = inbound.length;
                await reactionsOn(repo, comment, m, key, inbound, associationOf);
                if (inbound.length > before) await acknowledge(repo, comment, key, c, warnings);
              }
              continue;
            }
            if (comment.bot) continue;
            const input = commentInput(comment, c, here, key);
            inbound.push(input);
            // A command that did not count says why, once, when it is first read (a comment
            // that already has our 👀 was read before, when its message may have been open).
            const reply = comment.eyes === 0 ? replyTo(comment, input, here, t) : undefined;
            if (reply && !comments.some((x) => isNotice(x.body, `reply:${comment.id}`)))
              await repo.forum.post(pr.number, renderNotice(`reply:${comment.id}`, reply, t));
            await acknowledge(repo, comment, key, c, warnings);
          }
        } catch (error) {
          warnings.push(`${c.change}: ${(error as Error).message}`);
        }
      }
      return { inbound, warnings };
    },

    async reconcile(view) {
      const warnings: string[] = [];
      const seen = await find(view, warnings);
      /** Pull requests closed by this run (`<repo>#<number>`), once each. */
      const droppedClosed = new Set<string>();
      /** Changes whose pull request was made ready again by this run. */
      const flipped = new Set<string>();
      /** Open changes that already have a warning of their own. */
      const warned = new Set<string>(
        warnings.map((w) => w.split(":")[0] ?? "").filter((x) => x !== ""),
      );
      for (const s of seen) {
        const { change: c, repo } = s;
        const work = view.works.find((w) => w.work === workOf(c));
        try {
          // 1. Every open change has a pull request, a draft exactly while a person is wanted.
          if (c.status === "open") {
            const draft = wantDraft(work, c);
            let created = false;
            if (!s.pr) {
              created = true;
              const base = await repo.base(c, view);
              const gate = open(view, c).find((m) => ownGate(c, m));
              const howToTry =
                c.gate === "G1" ? [] : await howToTryOf(repo.host, c.ref, gate?.text, t);
              const epicLayer = await epicLayerFor(repo, c);
              const otherSpecsPending = await othersPending(view, c);
              const { title, body } = describeChange(c, base, gate, draft, t, {
                howToTry,
                epicLayer,
                otherSpecsPending,
                releases: releases(c),
              });
              try {
                opts.say?.("opening the pull request…");
                s.pr = await repo.host.openChange({ branch: c.ref, base, title, body, draft });
              } catch (error) {
                // One already exists for the branch (made by someone, or by an earlier run that
                // did not finish): that is what was wanted.
                if (!/already exists/i.test((error as Error).message)) throw error;
                const existing = await repo.host.findChange(c.ref);
                if (existing?.state !== "open") throw error;
                s.pr = existing;
              }
              s.key = `${c.repo}#${s.pr.number}`;
            }
            if (s.pr.state === "open" && s.pr.draft !== draft) {
              await (draft ? repo.host.markDraft(s.pr.number) : repo.host.markReady(s.pr.number));
              if (s.pr.draft && !draft) flipped.add(c.change);
              s.pr = { ...s.pr, draft };
            }
            // A pull request reused for a later round may still point at the branch of an earlier one:
            // merging it would go to the wrong place, so it is moved to where the change goes.
            if (!created && s.pr.state === "open" && repo.host.retargetChange) {
              const want = await repo.base(c, view);
              if (s.pr.base !== undefined && s.pr.base !== want) {
                await repo.host.retargetChange(s.pr.number, want);
                did.push(`moved a pull request's target to ${want} on ${c.repo}`);
                s.pr = { ...s.pr, base: want };
              }
            }
            // The description follows the gate: a new round, or a note that changed, says so on the same pull request.
            const gate = open(view, c).find((m) => ownGate(c, m));
            if (!created && s.pr.state === "open" && s.pr.body !== undefined && gate) {
              const base = await repo.base(c, view);
              const howToTry =
                c.gate === "G1" ? [] : await howToTryOf(repo.host, c.ref, gate.text, t);
              const epicLayer = await epicLayerFor(repo, c);
              const otherSpecsPending = await othersPending(view, c);
              const want = describeChange(c, base, gate, draft, t, {
                howToTry,
                epicLayer,
                otherSpecsPending,
                releases: releases(c),
              });
              if (
                !sameText(s.pr.body, want.body) ||
                (s.pr.title !== undefined && s.pr.title !== want.title)
              ) {
                await repo.host.updateChange(s.pr.number, want);
                s.pr = { ...s.pr, title: want.title, body: want.body };
              }
            }
          }
        } catch (error) {
          warned.add(c.change);
          warnings.push(
            `${c.change}: could not open or update the pull request of ${c.ref}: ${(error as Error).message}`,
          );
        }
      }
      // An open change that still has no pull request is never silent.
      for (const c of Object.values(view.derived.changes)) {
        if (c.status !== "open" || !opts.repo(c.repo) || warned.has(c.change)) continue;
        if (!seen.some((s) => s.change.change === c.change && s.pr))
          warnings.push(t.noPullRequest(c.change, c.ref));
      }
      // 2. Every open message is shown on its change; what is no longer open says so.
      const targeted = new Map<string, OpenMessage[]>();
      for (const w of view.works)
        for (const m of w.open) {
          const target = targetOf(view, m);
          if (target) targeted.set(target.change, [...(targeted.get(target.change) ?? []), m]);
        }
      const fetched = prefetchComments(
        seen.filter(
          (s) =>
            s.change.status === "open" ||
            (targeted.get(s.change.change) ?? []).length > 0 ||
            !settled.has(s.change.change),
        ),
      );
      for (const s of seen) {
        const { change: c, repo, pr } = s;
        if (!pr) continue;
        const showing = targeted.get(c.change) ?? [];
        if (c.status !== "open" && showing.length === 0 && settled.has(c.change)) continue;
        try {
          const comments =
            (await (s.key ? fetched.get(s.key) : undefined)) ??
            (await repo.forum.comments(pr.number));
          const ours = new Map<string, HostComment>();
          for (const comment of comments) {
            const id = isOwn(comment.body) ? messageOf(comment.body) : undefined;
            if (id && !ours.has(id)) ours.set(id, comment);
          }
          let waitingToEnd = false;
          // 1b. The pull request of a change the AI closed (a spec a rethink dropped, a plan rethought,
          // a spec redone) is closed too, with a plain note, and a one-line title and description in
          // place of the old gate text. A change closed by a person is theirs; a pull request an open
          // change of the log still uses (a later round on the same branch) stays.
          if (
            c.status === "closed" &&
            c.byHand === undefined &&
            pr.state === "open" &&
            s.key &&
            !droppedClosed.has(s.key) &&
            !Object.values(view.derived.changes).some(
              (x) => x.status === "open" && x.repo === c.repo && x.ref === c.ref,
            )
          ) {
            droppedClosed.add(s.key);
            const dropped =
              c.about.kind === "spec" &&
              view.derived.works[workOf(c)]?.specs[c.about.spec]?.dropped === true;
            const key =
              dropped && c.about.kind === "spec"
                ? `dropped:${c.about.spec}`
                : `replaced:${c.change}`;
            const startAt = seen.find(
              (x) =>
                x.change.status === "open" &&
                x.change.gate === "G1" &&
                workOf(x.change) === workOf(c) &&
                x.pr,
            );
            const text = dropped
              ? t.dropped
              : c.gate === "G3"
                ? t.replacedRelease
                : t.replaced(
                    startAt?.pr ? linkTo(startAt.pr, startAt.change.repo, c.repo) : undefined,
                  );
            if (!comments.some((x) => isNotice(x.body, key)))
              await repo.forum.post(pr.number, renderNotice(key, text, t));
            await repo.host.updateChange(pr.number, {
              title: t.closedTitle(unclosed(pr.title ?? label(c), t)),
              body: text,
            });
            await repo.host.closeChange(pr.number);
          }
          // 2a. What happened to the work, said before the messages it leads to.
          const documented =
            c.status === "merged" && c.about.kind === "spec"
              ? await (async () => opts.epicSpecs?.(workOf(c)))().catch(() => undefined)
              : undefined;
          const title =
            c.status === "merged" &&
            c.gate === "G2" &&
            view.derived.works[workOf(c)]?.state === "done"
              ? await (async () => opts.epicTitle?.(workOf(c)))().catch(() => undefined)
              : undefined;
          for (const n of noticesOf(
            view,
            c,
            {
              flipped: flipped.has(c.change),
              has: (key) => comments.some((x) => isNotice(x.body, key)),
            },
            pr,
            {
              documented,
              title,
              where: (other) => {
                const x = seen.find((y) => y.change.change === other.change);
                return x?.pr ? linkTo(x.pr, other.repo, c.repo) : undefined;
              },
            },
          )) {
            // A pull request that was closed or merged is told nothing of what is yet to come.
            if (c.status === "open" && pr.state !== "open") continue;
            if (comments.some((x) => isNotice(x.body, n.key))) continue;
            await repo.forum.post(pr.number, renderNotice(n.key, n.text, t));
            if (MAY_END.test(n.key)) waitingToEnd = true;
          }
          // A notice whose reason is over says so; one that may still end keeps the change in view.
          for (const comment of comments) {
            const nkey = isOwn(comment.body) ? noticeKeyOf(comment.body) : undefined;
            if (!nkey || isClosed(comment.body)) continue;
            const why =
              overReason(view, c, pr, nkey) ??
              (c.status === "merged" && !/^(merged|released-with|accepted):/.test(nkey)
                ? "done"
                : undefined);
            if (why) {
              const g3 =
                why === "accepted"
                  ? seen.find(
                      (y) => y.change.gate === "G3" && workOf(y.change) === workOf(c) && y.pr,
                    )
                  : undefined;
              await repo.forum.edit(
                comment.id,
                renderNoticeClosed(
                  nkey,
                  t.noticeClosed(why, g3?.pr ? linkTo(g3.pr, g3.change.repo, c.repo) : undefined),
                  t,
                  new Date().toISOString().slice(0, 10),
                ),
              );
            } else if (MAY_END.test(nkey)) waitingToEnd = true;
          }
          for (const m of showing) {
            const body = renderMessage(m, t, {
              plain: isPlain(view, m, pr),
              ownGate: ownGate(c, m),
            });
            const there = ours.get(m.id);
            if (!there) await repo.forum.post(pr.number, body);
            else if (!isClosed(there.body) && there.body.trim() !== body.trim())
              await repo.forum.edit(there.id, body);
          }
          let left = false;
          for (const [id, comment] of ours) {
            if (isClosed(comment.body) || showing.some((m) => m.id === id)) continue;
            // Not open, and not a message of ours that is still to be shown elsewhere.
            if (!view.derived.closedMessages.includes(id)) {
              left = true;
              continue;
            }
            const a = view.derived.answers[id];
            await repo.forum.edit(
              comment.id,
              renderClosed(
                id,
                comment.body,
                a
                  ? { option: a.option, by: a.by.kind === "person" ? a.by.id : t.theAi }
                  : undefined,
                t,
                c.status === "merged" &&
                  id.startsWith("gate-") &&
                  c.change.startsWith(`change-${id.slice(5)}`)
                  ? await repo.base(c, view)
                  : undefined,
              ),
            );
          }
          // 3. The change whose merge released an epic says so, once.
          const released = releasedBy(view, c);
          if (released && !comments.some((x) => isReleaseNote(x.body, released.epic))) {
            const releasedTitle = await (async () => opts.epicTitle?.(released.epic))().catch(
              () => undefined,
            );
            // The branches are not deleted here: a person is told they may be, if they are still there.
            const names = await (async () =>
              repo.host.remoteBranches?.([
                epicBranch(released.epic),
                specBranch(released.epic, "*"),
              ]))().catch(() => undefined);
            const branches = [
              ...(names?.includes(epicBranch(released.epic)) ? [epicBranch(released.epic)] : []),
              ...(names?.some((n) => n.startsWith(`spec/${released.epic}/`))
                ? [specBranch(released.epic, "*")]
                : []),
            ];
            const documentedGoals = await (async () => opts.epicGoals?.(released.epic))().catch(
              () => undefined,
            );
            const covers = documentedGoals
              ? documentedGoals
                  .filter((x) => released.specs.includes(x.id))
                  .map((x) => x.goal ?? code(x.id))
              : released.specs.map(code);
            await repo.forum.post(
              pr.number,
              renderReleased(released.epic, released.operations, {
                title: releasedTitle,
                specs: covers,
                dropped: released.dropped,
                branches,
                texts: t,
              }),
            );
          }
          if (c.status !== "open" && showing.length === 0 && !left && !waitingToEnd)
            settled.add(c.change);
        } catch (error) {
          warnings.push(`${c.change}: ${(error as Error).message}`);
        }
      }
      // The command is over: the next one reads the host afresh.
      snapshots.clear();
      const changes = seen
        .filter((s) => s.change.status === "open" && s.pr?.url)
        .map((s) => ({ change: s.change.change, url: s.pr?.url as string }));
      const summary = new Map<string, number>();
      for (const d of did.splice(0)) summary.set(d, (summary.get(d) ?? 0) + 1);
      return {
        warnings,
        changes,
        did: [...summary].map(([d, n]) => (n > 1 ? `${d} (${n} times)` : d)),
      };
    },
  };
}

/** A person's 👍 or 👎 on a message's comment: the choice `confirm` or `cancel`, if the message has it. */
async function reactionsOn(
  repo: GithubRepo,
  comment: HostComment,
  m: OpenMessage,
  key: string,
  out: Inbound[],
  associationOf: (repo: GithubRepo, login: string) => Promise<string | undefined>,
): Promise<void> {
  for (const r of await repo.forum.reactions(comment.id)) {
    if (r.bot) continue;
    const option = r.content === THUMBS_UP ? "confirm" : r.content === THUMBS_DOWN ? "cancel" : "";
    if (option === "" || !m.options.some((o) => o.key === option)) continue;
    const association = await associationOf(repo, r.author);
    out.push({
      kind: "choice",
      message: m.id,
      option,
      author: r.author,
      ...(association ? { association } : {}),
      hostId: `${key}/comment/${comment.id}/reaction/${r.id}`,
    });
  }
}

/**
 * A comment of a person's: a command that names an option of a message shown on this pull
 * request is a choice (and, if it cannot count, still words); anything else is words.
 */
function commentInput(
  comment: HostComment,
  c: ChangeState,
  here: OpenMessage[],
  key: string,
): Inbound {
  const hostId = `${key}/comment/${comment.id}`;
  const words: Inbound = {
    kind: "words",
    about: c.about,
    author: comment.author,
    ...(comment.association ? { association: comment.association } : {}),
    text: comment.body,
    hostId,
  };
  const cmd = parseCommand(comment.body);
  if (!cmd) return words;
  const [first = "", second] = cmd.head;
  const named = here.find((m) => m.id === first);
  const option = named ? second : first;
  const reason = (named ? cmd.rest : [second, cmd.rest].filter(Boolean).join(" ")).trim();
  const message = named ?? here.find((m) => m.options.some((o) => o.key === option));
  if (!message || !option || !message.options.some((o) => o.key === option)) return words;
  return {
    kind: "choice",
    message: message.id,
    option,
    author: comment.author,
    ...(comment.association ? { association: comment.association } : {}),
    hostId,
    ...(reason ? { why: reason } : {}),
    asWords: comment.body,
  };
}

/**
 * What to tell a person whose command was read and did not count: it names nothing that can be
 * answered here (and lists what can), or it is an answer that takes a reason and has none.
 */
function replyTo(
  comment: HostComment,
  input: Inbound,
  here: OpenMessage[],
  t: Texts,
): string | undefined {
  if (!parseCommand(comment.body)) return undefined;
  const said = (comment.body.trim().split("\n")[0] ?? "").slice(0, 80);
  if (input.kind === "words") {
    const valid = here.flatMap((m) =>
      m.options.map((o) => `/cupola ${here.length > 1 ? `${m.id} ` : ""}${o.key}`),
    );
    return t.unrecognized(said, valid);
  }
  if (input.kind !== "choice") return undefined;
  const m = here.find((x) => x.id === input.message);
  const departs =
    m !== undefined &&
    m.messageKind !== "confirmation" &&
    ((m.recommendation !== undefined && input.option !== m.recommendation) ||
      (m.messageKind === "hold-question" && input.option === "stop"));
  return departs && !input.why
    ? t.needsReason(said, `/cupola ${input.option} <reason>`)
    : undefined;
}
