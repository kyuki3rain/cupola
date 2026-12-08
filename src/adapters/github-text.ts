import type { OpenMessage } from "../core/derive.js";
import type { Gate } from "../core/events.js";

/**
 * What the GitHub adapter writes, and how it reads what people write back. The conventions
 * (documented in each comment itself, so a person never needs this file):
 *
 * - a comment of Cupola's carries a hidden marker with its message's id, at its end (some views
 *   of GitHub show the start of a comment as it is): that is how it finds its comments again (it keeps no list), and how it tells them from everyone's;
 * - `confirm` is a 👍 on the comment and `cancel` a 👎;
 * - every option is also a comment starting with `/cupola <option> [reason]`, and when several
 *   messages are open on the pull request, `/cupola <message> <option> [reason]`;
 * - any other comment is words, which the AI reads; one the adapter has read gets a 👀.
 *
 * Everything a person reads is in `Texts`, in the configured language (English when the
 * language is not one of those below).
 */

/** Every comment of Cupola's has this in it; nobody else's does. */
export const OWN = "<!-- cupola:";
const MESSAGE = (id: string) => `<!-- cupola:message ${id} -->`;
const CLOSED = "<!-- cupola:closed -->";
const TEXT_START = "<!-- cupola:text -->";
const TEXT_END = "<!-- /cupola:text -->";

export const THUMBS_UP = "+1";
export const THUMBS_DOWN = "-1";
/** GitHub's name for 👀: what a person sees on a comment that was read. */
export const EYES = "eyes";

export const isOwn = (body: string): boolean => body.includes(OWN);

/** The message a comment of Cupola's presents. */
export function messageOf(body: string): string | undefined {
  return /<!-- cupola:message (\S+) -->/.exec(body)?.[1];
}

export type Language = "en" | "ja";

/** The language of a configured language code; English for anything not provided. */
export function languageOf(code: string | undefined): Language {
  return code?.toLowerCase().startsWith("ja") ? "ja" : "en";
}

type Kind = OpenMessage["messageKind"];

/** What the adapter says, in one language. */
export interface Texts {
  labels: Record<Kind, string>;
  project: string;
  caseOf(id: string): string;
  /** A message's first line, after its label and what it is about. */
  line(label: string, about: string, addressee: string | undefined, wait: Wait): string;
  options: string;
  recommended: string;
  reactUp: string;
  reactDown: string;
  commentOption(key: string): string;
  /** What choosing each option of the hold question does to the pull request and the work. */
  holdHints: Record<string, string>;
  reasonFooter: string;
  confirmFooter: string;
  gateFooter: string;
  otherComments: string;
  answered(option: string, by: string): string;
  notOpen: string;
  theAi: string;
  /** Pull request description. */
  prLead(gate: Gate, name: string, label: string, base: string): string;
  prMerging: string;
  prReject: string;
  prDraft: string;
  prOther: string;
  /** What each gate is for, then what the words mean, then what to do about conflicts. */
  prGlossary(gate: Gate): string[];
  prConflict: string;
  gateNames: Record<Gate, string>;
  attempt(ordinal: string): string;
  /** Comments that say the work moved. */
  held: string;
  resumed: string;
  accepted(n: number): string;
  refused(reason: string): string;
  released(epic: string, title: string | undefined, gate: string, specs: string[]): string;
  releasedNext(operations: string[]): string;
  /** Warnings for people who run Cupola. */
  noPullRequest(change: string, branch: string): string;
}

export type Wait = "waits" | "waits-for-you" | "does-not-wait";

const code = (s: string) => `\`${s}\``;

const EN: Texts = {
  labels: {
    gate: "Gate",
    question: "Question",
    blocked: "Blocked",
    "hold-question": "Hold",
    confirmation: "Please confirm",
    "no-go-follow-up": "What was wrong",
    reply: "Note",
  },
  project: "the project",
  caseOf: (id) => `case ${id}`,
  line: (label, about, addressee, wait) =>
    `**${label}** about ${about}${addressee ? ` (asked of @${addressee})` : ""}. ${
      wait === "waits"
        ? "The work waits for an answer."
        : wait === "waits-for-you"
          ? "Cupola is waiting for your answer."
          : "The work does not wait; if nobody answers, the recommendation is taken."
    }`,
  options: "Options:",
  recommended: "recommended",
  reactUp: "react with 👍 to this comment",
  reactDown: "react with 👎 to this comment",
  commentOption: (key) => `comment ${code(`/cupola ${key}`)}`,
  holdHints: {
    "go-on": "the pull request is ready again and the work continues",
    rethink: "the plan is revised and goes back through the start gate (G1), then work continues",
    stop: "the work ends for good (a reason is needed)",
  },
  reasonFooter:
    "Add a reason after the option (`/cupola <option> <reason>`). Choosing anything but the recommendation, or stopping, needs one.",
  confirmFooter: "👍 to confirm, 👎 to cancel, or just write what you meant.",
  gateFooter: "To accept, merge the pull request. Approving it is not an answer.",
  otherComments: "Any other comment is read by the AI.",
  answered: (option, by) => `**Closed.** Answered ${code(option)} by @${by}.`,
  notOpen: "**Closed.** It is no longer open.",
  theAi: "the AI",
  prLead: (gate, name, label, base) =>
    `**${gate} (${name})** of ${code(label)}: merge this pull request into ${code(base)} to accept it.`,
  prMerging: "- Merging answers the gate. Approving the pull request does not.",
  prReject: "- To answer No-Go, comment `/cupola reject <what was wrong, and where to restart>`.",
  prDraft:
    "- It is a draft because Cupola waits for a person about something else (see the comments); it is made ready once that is answered.",
  prOther: "- Any other comment is read by the AI.",
  prGlossary: (gate) => [
    "In plain words:",
    `- ${gate}: ${{ G1: "do we start this?", G2: "is this piece good?", G3: "release everything" }[gate]}`,
    "- No-Go = refuse; light/full = how much ceremony.",
  ],
  prConflict:
    "- If GitHub says this cannot be merged because of conflicts, say so in a comment: the AI will update the branch.",
  gateNames: { G1: "start", G2: "acceptance", G3: "release" },
  attempt: (ordinal) => ` (${ordinal} attempt)`,
  held: "Paused at your request; the pull request is a draft until you answer below.",
  resumed: "Resumed: this pull request is open for you to review and merge.",
  accepted: (n) =>
    `${n === 2 ? "Both specs are" : `All ${n} specs are`} accepted. Next the AI checks the epic as a whole and then opens the release pull request (G3). Nothing for you to do yet.`,
  refused: (reason) =>
    `Refused: ${reason}. The AI will redo it and this pull request will be ready again.`,
  released: (epic, title, gate, specs) =>
    `**Released.** ${title ? `${title} (epic ${code(epic)})` : `Epic ${code(epic)}`} is released: merging this pull request answered its last gate (${gate}).${
      specs.length > 0 ? `\n\nIt covers: ${specs.map(code).join(", ")}.` : ""
    }`,
  releasedNext: (operations) =>
    operations.length > 0
      ? `Next: its operations are ready to be started, in this order: ${operations.map(code).join(", ")}. Each is followed by a person (${code("cupola status")} shows where they stand).`
      : "No further steps.",
  noPullRequest: (change, branch) =>
    `${change}: there is no pull request for branch ${branch} on GitHub, so nobody can see this change there`,
};

const JA: Texts = {
  labels: {
    gate: "ゲート",
    question: "質問",
    blocked: "止まっています",
    "hold-question": "保留",
    confirmation: "確認してください",
    "no-go-follow-up": "何が問題だったか",
    reply: "お知らせ",
  },
  project: "プロジェクト",
  caseOf: (id) => `ケース ${id}`,
  line: (label, about, addressee, wait) =>
    `**${label}**（対象: ${about}${addressee ? `、宛先: @${addressee}` : ""}）。${
      wait === "waits"
        ? "答えが出るまで作業は待ちます。"
        : wait === "waits-for-you"
          ? "Cupola はあなたの答えを待っています。"
          : "作業は待ちません。誰も答えなければ推奨が採用されます。"
    }`,
  options: "選択肢:",
  recommended: "推奨",
  reactUp: "このコメントに 👍 でリアクション",
  reactDown: "このコメントに 👎 でリアクション",
  commentOption: (key) => `${code(`/cupola ${key}`)} とコメント`,
  holdHints: {
    "go-on": "プルリクエストは再び ready になり、作業は続きます",
    rethink: "計画を見直し、開始ゲート（G1）を通し直してから作業を続けます",
    stop: "作業を完全に終えます（理由が必要です）",
  },
  reasonFooter:
    "選択肢の後に理由を添えられます（`/cupola <選択肢> <理由>`）。推奨以外を選ぶとき、または中止するときは理由が必要です。",
  confirmFooter: "👍 で確認、👎 で取り消し。意図が違えば、そのまま書いてください。",
  gateFooter:
    "受け入れるには、プルリクエストをマージしてください。承認（Approve）は答えになりません。",
  otherComments: "それ以外のコメントは AI が読みます。",
  answered: (option, by) => `**クローズ。** @${by} が ${code(option)} と答えました。`,
  notOpen: "**クローズ。** もう開いていません。",
  theAi: "AI",
  prLead: (gate, name, label, base) =>
    `${code(label)} の **${gate}（${name}）**: 受け入れるには、このプルリクエストを ${code(base)} にマージしてください。`,
  prMerging: "- マージがゲートへの答えです。承認（Approve）は答えになりません。",
  prReject:
    "- No-Go と答えるには、`/cupola reject <何が問題か、どこからやり直すか>` とコメントしてください。",
  prDraft:
    "- 別の件で Cupola が人を待っているため、ドラフトです（コメントを参照）。答えが出ると ready に戻ります。",
  prOther: "- それ以外のコメントは AI が読みます。",
  prGlossary: (gate) => [
    "やさしい説明:",
    `- ${gate}: ${{ G1: "これを始めてよいか？", G2: "この部分は出来がよいか？", G3: "すべてをリリースしてよいか？" }[gate]}`,
    "- No-Go = 却下。light/full = 手続きをどこまで丁寧にするか。",
  ],
  prConflict:
    "- GitHub が「コンフリクトのためマージできない」と表示したら、コメントでそう伝えてください。AI がブランチを更新します。",
  gateNames: { G1: "開始", G2: "受け入れ", G3: "リリース" },
  attempt: (ordinal) => `（${ordinal}回目）`,
  held: "ご依頼により一時停止しました。下の質問に答えるまで、このプルリクエストはドラフトです。",
  resumed: "再開しました。このプルリクエストはレビューとマージができる状態です。",
  accepted: (n) =>
    `${n === 2 ? "2つの" : `${n}つの`}スペックがすべて受け入れられました。次に AI がエピック全体を確認し、リリースのプルリクエスト（G3）を開きます。今は何もする必要はありません。`,
  refused: (reason) =>
    `却下されました: ${reason}。AI がやり直し、このプルリクエストは再び ready になります。`,
  released: (epic, title, gate, specs) =>
    `**リリースされました。** ${title ? `${title}（エピック ${code(epic)}）` : `エピック ${code(epic)}`} がリリースされました。このプルリクエストのマージが最後のゲート（${gate}）への答えでした。${
      specs.length > 0 ? `\n\n対象: ${specs.map(code).join("、")}。` : ""
    }`,
  releasedNext: (operations) =>
    operations.length > 0
      ? `次: オペレーションを始められます。順番は ${operations.map(code).join("、")}。それぞれ人が見届けます（${code("cupola status")} で状況が分かります）。`
      : "これ以上のステップはありません。",
  noPullRequest: (change, branch) =>
    `${change}: ブランチ ${branch} のプルリクエストが GitHub に無いため、この変更は GitHub では見えません`,
};

export const textsOf = (language: Language | string | undefined): Texts =>
  languageOf(language) === "ja" ? JA : EN;

/** The notice comments: said once each, found again by this marker. */
const NOTICE = (key: string) => `<!-- cupola:notice ${key} -->`;

export const isNotice = (body: string, key: string): boolean => body.includes(NOTICE(key));

/** A short comment that says the work moved. */
export const renderNotice = (key: string, text: string): string => `${text}\n\n${NOTICE(key)}`;

/** The comment that says an epic is released (once, on the change whose merge released it). */
const RELEASED = (epic: string) => `<!-- cupola:released ${epic} -->`;

export const isReleaseNote = (body: string, epic: string): boolean => body.includes(RELEASED(epic));

/** What a person sees on the change whose merge released an epic, and what happens next. */
export function renderReleased(
  epic: string,
  gate: string,
  operations: string[],
  opts: { title?: string | undefined; specs?: string[]; texts?: Texts } = {},
): string {
  const t = opts.texts ?? EN;
  return [
    t.released(epic, opts.title, gate, opts.specs ?? []),
    "",
    t.releasedNext(operations),
    "",
    RELEASED(epic),
  ].join("\n");
}

export const isClosed = (body: string): boolean => body.includes(CLOSED);

/** Where a message is about, in words. */
function aboutText(m: OpenMessage, t: Texts): string {
  switch (m.about.kind) {
    case "spec":
      return `${m.about.work}/${m.about.spec}`;
    case "work":
      return m.about.id;
    case "case":
      return t.caseOf(m.about.id);
    case "project":
      return t.project;
  }
}

function optionLine(m: OpenMessage, key: string, label: string | undefined, t: Texts): string {
  const tags = [...(key === m.recommendation ? [t.recommended] : [])];
  const name = `${code(key)}${label ? ` (${label})` : ""}${tags.length > 0 ? `, ${tags.join(", ")}` : ""}`;
  const hint = m.messageKind === "hold-question" ? t.holdHints[key] : undefined;
  const how = key === "confirm" ? t.reactUp : key === "cancel" ? t.reactDown : t.commentOption(key);
  return `- ${name}: ${how}${hint ? `; ${hint}` : ""}`;
}

/**
 * A message as a comment: what it asks, who is asked, and how to answer it. Deterministic, so
 * that it can be compared. The reason line only appears where a reason can be needed (a
 * recommendation to depart from, or a stop); a confirmation says only how to answer it.
 */
export function renderMessage(m: OpenMessage, t: Texts = EN): string {
  // A confirmation or the hold question is what a person set going by their own words.
  const raisedByPerson = m.messageKind === "confirmation" || m.messageKind === "hold-question";
  const wait: Wait = !m.blocking ? "does-not-wait" : raisedByPerson ? "waits-for-you" : "waits";
  const lines = [
    t.line(t.labels[m.messageKind], aboutText(m, t), m.addressee, wait),
    "",
    TEXT_START,
    m.text,
    TEXT_END,
  ];
  if (m.options.length > 0) {
    lines.push("", t.options, ...m.options.map((o) => optionLine(m, o.key, o.label, t)));
    if (
      m.messageKind !== "confirmation" &&
      (m.recommendation !== undefined || m.options.some((o) => o.key === "stop"))
    )
      lines.push("", t.reasonFooter);
  }
  if (m.messageKind === "gate") lines.push("", t.gateFooter);
  lines.push(
    "",
    m.messageKind === "confirmation" ? t.confirmFooter : t.otherComments,
    "",
    MESSAGE(m.id),
  );
  return lines.join("\n");
}

/** The same comment once its message is not open: what answered it, and what it asked. */
export function renderClosed(
  id: string,
  previous: string,
  answer?: { option: string; by: string },
  t: Texts = EN,
): string {
  const text = new RegExp(`${TEXT_START}\\n([\\s\\S]*?)\\n${TEXT_END}`).exec(previous)?.[1];
  return [
    answer ? t.answered(answer.option, answer.by) : t.notOpen,
    ...(text === undefined ? [] : ["", `> ${text.split("\n").join("\n> ")}`]),
    "",
    MESSAGE(id),
    CLOSED,
  ].join("\n");
}

/** What a comment says as a command: `/cupola [<message>] <option> [reason]`. */
export interface Command {
  /** The first words after `/cupola` (at most two on the first line). */
  head: string[];
  /** Whatever follows them, as the reason. */
  rest: string;
}

export function parseCommand(body: string): Command | undefined {
  const m = /^\s*\/cupola[ \t]+(\S+)(?:[ \t]+(\S+))?([\s\S]*)$/.exec(body);
  if (!m?.[1]) return undefined;
  return { head: [m[1], ...(m[2] ? [m[2]] : [])], rest: (m[3] ?? "").trim() };
}
