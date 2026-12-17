import type { OpenMessage } from "../core/derive.js";
import type { Gate } from "../core/events.js";

export { sectionOf } from "../core/sections.js";

/**
 * What the GitHub adapter writes, and how it reads what people write back. The conventions
 * (documented in each comment itself, so a person never needs this file):
 *
 * - a comment of Cupola's carries a hidden marker with its message's id, at its end (some views
 *   of GitHub show the start of a comment as it is): that is how it finds its comments again (it keeps no list), and how it tells them from everyone's;
 * - people's comments and reactions are never read: a person acts on GitHub with the merge, a
 *   review that requests changes (No-Go), the `hold` label, and closing; anything else, answering
 *   a question with options included, is said in a session.
 *
 * Everything a person reads is in `Texts`, in the configured language (English when the
 * language is not one of those below).
 */

/** The label a person puts on a pull request to hold its work; taking it off answers the hold question with go on. */
export const HOLD_LABEL = "hold";

/** Every comment of Cupola's has this in it; nobody else's does. */
export const OWN = "<!-- cupola:";
const MESSAGE = (id: string) => `<!-- cupola:message ${id} -->`;
const CLOSED = "<!-- cupola:closed -->";
const TEXT_START = "<!-- cupola:text -->";
const TEXT_END = "<!-- /cupola:text -->";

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
  /** A message's first line: its label, what it is about, whom it asks (when that is worth saying), and what is waited for. */
  line(label: string, about: string, addressee: string | undefined, waiting: string): string;
  /** What is waited for from a person, by kind of message ("Waiting for you: ..."). */
  waiting: Record<Kind, string>;
  /** What a message that does not block says about itself. */
  noWait: string;
  /** The short comment under a gate whose pull request description carries the whole text. */
  gateWaiting(gate: Gate): string;
  options: string;
  recommended: string;
  /** What choosing each option of the hold question does to the pull request and the work. */
  holdHints: Record<string, string>;
  /** How to answer a message in a session, said once; with the reason clause where a reason can be needed. */
  answerHow(id: string, withReason: boolean): string;
  /** Under the hold question: taking the label off is go on. */
  holdLabel: string;
  /** The reason a go on read from the label carries, when one is needed. */
  holdLabelRemoved: string;
  /** A line under the kind of message: what it is waiting for, as a quotation. */
  recommendedTag: string;
  confirmFooter: string;
  gateFooter: string;
  otherComments: string;
  answered(option: string, by: string): string;
  notOpen: string;
  /** A pull request's gate was answered by merging it into `base`. */
  mergedInto(base: string): string;
  theAi: string;
  /** Pull request description. */
  howToTry: string;
  seeFile: string;
  fullNote(path: string, url: string | undefined): string;
  /** The heading over what the notes say for the person judging. */
  judgeHeading: string;
  /** The first line of a gate that judges a spec: what the person decides. */
  judgeLead(gate: Gate): string;
  /** The summary of the folded steps, when the note has a part for the person judging. */
  stepsSummary: string;
  /** Where a spec's merge goes when it is not yet the release. */
  intoEpic(base: string): string;
  /** The start gate's pull request: the heading above the epic's own words, and the link to the whole document. */
  epicHeading: string;
  fullEpic(path: string, url: string | undefined): string;
  /** What "quick path" and "full design path" mean, said once, in the start gate's description. */
  pathsDefined: string;
  prSpecsPending: string;
  /** The first sentence of every gate's description: what merging does, in the work's own words (no branch, no id). */
  prLead(gate: Gate, subject: string): string;
  /** The heading above what the person judges at the acceptance and release gates. */
  deliversSpec: string;
  deliversRelease: string;
  /** The start gate's choices the AI already made: the lead line, and one line for each. */
  choicesHeading: string;
  choicesLead: string;
  wentWith(choice: string): string;
  /** The start gate's section on how each spec is built: its heading and lead, then one line for each. */
  plannedHeading: string;
  plannedLead: string;
  /** What each spec is planned as, in goals, one line each: `items` are `[goal, "quick" | "full"]`. */
  plannedAs(items: [string, "quick" | "full"][]): string[];
  /** Where "How to try" is when the pull request cannot show it. */
  followNote(path: string): string;
  /** The block of how to answer, and its first lines. */
  howToAnswer: string;
  /** The title and first sentence of a pull request that is the whole epic's release. */
  releaseTitle: string;
  prReleaseLead(epic: string, base: string): string;
  /** Where to try what the steps describe. */
  tryBranch(branch: string): string;
  prMerging: string;
  /** Merging this puts the work on the default branch: what runs for users. */
  prDeployed(base: string): string;
  /** There is no server: Cupola answers when the AI next runs. */
  prSync: string;
  /** How to refuse, and that a refusal is also how to ask for a change; `noun` names the gate (start, acceptance, release). */
  prReject(noun?: string): string;
  prDraft: string;
  prOther: string;
  /** What each gate is for, and what No-Go means; then what to do about conflicts. */
  /** A word for what G1 is, only at the start gate; the others are explained by the lead and the bullets. */
  prGlossary(gate: Gate): string[];
  /** The small footer for those who want the internals: the summary line, and what it says. */
  detailsSummary: string;
  prDetails(gate: Gate, name: string, label: string, base: string): string;
  prConflict: string;
  gateNames: Record<Gate, string>;
  attempt(ordinal: string): string;
  /** Comments that say the work moved. */
  held: string;
  resumed: string;
  accepted(n: number): string;
  /** A spec was accepted and others are still to go. */
  acceptedOf(n: number, of: number): string;
  /** The release pull request is open: every spec is accepted. */
  acceptedForRelease: string;
  /** The start gate was merged; `attempt` says which one when it was not the first. */
  started(attempt: number | undefined): string;
  conflict: string;
  draftBecause(question: string, how: string): string;
  /** How to answer a message, in a sentence: in a session; a hold question, also by the label. */
  answerWith(id: string, hold: boolean): string;
  /** What a notice says of itself once its reason is over; `release` is where the release pull request is. */
  noticeClosed(
    reason:
      | "pause"
      | "accepted"
      | "released"
      | "conflict"
      | "question"
      | "updated"
      | "superseded"
      | "refused"
      | "done",
    release?: string,
  ): string;
  /** The work is being redone (the base moved, or it was sent back): the pull request is a draft meanwhile. */
  updating: string;
  /** A spec was dropped by a rethink: its pull request is closed with this. */
  dropped: string;
  /** A pull request is closed because the work behind it was replaced (a rethought plan); `startAt` points to the new start request, if there is one. */
  replaced(startAt: string | undefined): string;
  /** The same, for the release pull request of a spec that is redone. */
  replacedRelease: string;
  /** The title a closed pull request gets: the old title, marked. */
  closedTitle(title: string): string;
  /** Another pull request of a paused work: where the question is. */
  heldElsewhere(where: string): string;
  /** A work is paused and the question about it is not asked yet. */
  heldPending: string;
  /** The label that starts every comment of Cupola's: the account is a person's, so the comment says who speaks. */
  byAi: string;
  releasedWith(epic: string, title: string | undefined, release?: string): string;
  releasedBranches(patterns: string[]): string;
  /** A No-Go was read: one short line, never the reason (the new attempt and the closed gate show it). */
  refused: string;
  released(epic: string, title: string | undefined, specs: string[], dropped: string[]): string;
  releasedNext(operations: string[]): string;
  /** Warnings for people who run Cupola. */
  noPullRequest(change: string, branch: string): string;
}

const code = (s: string) => `\`${s}\``;

const EN: Texts = {
  labels: {
    gate: "Your decision",
    question: "Question",
    blocked: "Stuck",
    "hold-question": "Paused",
    confirmation: "Please confirm",
    "no-go-follow-up": "What was wrong?",
    reply: "Note",
  },
  project: "the project",
  caseOf: (id) => `case ${id}`,
  line: (label, about, addressee, waiting) =>
    `**${label}** · about ${about}${addressee ? ` · asked of @${addressee}` : ""}\n\n> ${waiting}`,
  waiting: {
    gate: "Waiting for you: merge the pull request to answer.",
    question: "Waiting for you: your answer, before the work goes on.",
    blocked: "Waiting for you: the work is stuck until you answer.",
    "hold-question": "Waiting for you: say how to go on; the work is paused until then.",
    confirmation: "Waiting for you: confirm or cancel.",
    "no-go-follow-up": "Waiting for you: say what was wrong, so the AI knows what to redo.",
    reply: "Waiting for you: your answer.",
  },
  noWait: "Nothing is waiting for this. If nobody answers, the recommendation is taken.",
  gateWaiting: (gate) =>
    `Waiting for you: merge this pull request to ${{ G1: "start", G2: "accept", G3: "release" }[gate]}, or request changes in a review, saying what to change.`,
  options: "**Options**",
  recommended: "recommended",
  recommendedTag: "✅",
  holdHints: {
    "go-on": "the pull request is ready again and the work continues",
    rethink:
      "the plan is rewritten and you are asked to start it again; anything you asked to remove is dropped and its pull request closed",
    stop: "the work ends for good (a reason is needed)",
  },
  answerHow: (id, withReason) =>
    `**To answer:** tell the AI in a session which option you take${withReason ? ", with a reason (needed to choose anything but the recommendation, or to stop)" : ""}, or run ${code(`cupola choose ${id} <option> --by <you>${withReason ? ' --why "<reason>"' : ""}`)}. Comments here are not read.`,
  holdLabel: `Or take the ${code(HOLD_LABEL)} label off this pull request to go on.`,
  holdLabelRemoved: "took the hold label off",
  confirmFooter: "Confirm or cancel in your session with the AI. Comments here are not read.",
  gateFooter: "To accept, merge the pull request. Approving it is not an answer.",
  otherComments: `Comments here are not read: to pause the work, add the label ${code(HOLD_LABEL)}; to say anything else, talk to the AI in a session.`,
  answered: (option, by) => `**Resolved.** Answered ${code(option)} by @${by}.`,
  notOpen: "**Resolved.** Done.",
  mergedInto: (base) => `**Resolved.** Accepted: merged into ${code(base)}.`,
  theAi: "the AI",
  howToTry: "How to try",
  seeFile: "…see the file",
  fullNote: (path, url) =>
    url ? `Full note: [read it in full](${url})` : `Full note: ${code(path)}`,
  judgeHeading: "What to look at",
  judgeLead: (gate) =>
    gate === "G3"
      ? "**What you decide:** whether all of this goes to users now."
      : "**What you decide:** whether this is right, as the people who use it will see it.",
  stepsSummary: "Every step to try it (the AI has run each one)",
  intoEpic: (base) =>
    `Merging puts it into ${code(base)}; nothing reaches users yet (once every spec is accepted, the release is a separate pull request).`,
  epicHeading: "What you are judging",
  fullEpic: (path, url) =>
    url ? `Full document: [read it in full](${url})` : `Full document: ${code(path)}`,
  pathsDefined:
    "Quick path = a short check by the AI before you see it; full design path = requirements, design and tests first, then build.",
  prSpecsPending:
    "- If another part of this epic is merged first, this pull request may show a conflict; the AI resolves it, you do not need to.",
  prLead: (gate, subject) =>
    `**Merge this to ${{ G1: "start", G2: "accept", G3: "release" }[gate]}:** ${subject}`,
  deliversSpec: "This spec delivers",
  deliversRelease: "This release delivers",
  choicesHeading: "Choices already made",
  choicesLead: "Nothing to decide unless you disagree with these:",
  wentWith: (choice) => `We went with: ${choice}. Say so if you disagree.`,
  plannedHeading: "How each part is built (the AI chose this)",
  plannedLead: "If a part needs the other way, request changes in a review and say so.",
  plannedAs: (items) =>
    items.map(
      ([goal, path]) => `- ${path === "full" ? "Full design path" : "Quick path"}: ${goal}`,
    ),
  followNote: (path) =>
    `To judge it, follow "How to try" in ${code(path)} (on this pull request's branch).`,
  howToAnswer: "How to answer",
  releaseTitle: "Release",
  prReleaseLead: (epic, base) =>
    `**Merging this releases ${epic} to ${code(base)} (what runs for users).**`,
  tryBranch: (branch) =>
    `To try it, use the branch ${code(branch)} (check it out, or ask the AI to set it up).`,
  prMerging: "- Merge = yes. Approving the pull request is not an answer.",
  prDeployed: (base) => `- ${code(base)} is what runs for users: merging this puts the work there.`,
  prSync:
    "- Cupola reacts here the next time the AI runs (usually within minutes of your action; you can ask the AI to sync).",
  prReject: () =>
    "- Request changes in a review, saying what to change = no, or change this first. It is not a hard stop: the AI revises and asks again.",
  prDraft:
    "- It is a draft because Cupola waits for a person about something else (see the comments); it is made ready once that is answered.",
  prOther: `- Comments are not read. To pause the work, add the label ${code(HOLD_LABEL)}; to say anything else, talk to the AI in a session.`,
  prGlossary: (gate) => (gate === "G1" ? ["G1 = the start request."] : []),
  detailsSummary: "Details",
  prDetails: (gate, name, label, base) =>
    `${gate} (${name}) of ${code(label)}; merging puts it into ${code(base)}.`,
  prConflict:
    "- If GitHub says this cannot be merged because of conflicts, nothing is needed from you: the AI updates the branch the next time it runs.",
  gateNames: { G1: "start", G2: "acceptance", G3: "release" },
  attempt: (ordinal) => ` (${ordinal} attempt)`,
  held: "Paused at your request; the pull request is a draft until you answer below.",
  heldElsewhere: (where) =>
    `Paused at your request: the question is on ${where}. This pull request is a draft until it is answered.`,
  heldPending:
    "Paused at your request; the AI will ask what to do next. This pull request is a draft until that is answered.",
  byAi: "**Cupola (the AI) says:**",
  resumed: "Resumed: this pull request is open for you to review and merge.",
  accepted: (n) =>
    `${n === 2 ? "Both specs are" : `All ${n} specs are`} accepted. Next the AI checks the epic as a whole and then opens the release pull request. Nothing for you to do yet.`,
  acceptedOf: (n, of) =>
    `**Accepted.** Merging answered the acceptance gate: this part is good. ${n} of ${of} specs accepted so far.`,
  acceptedForRelease:
    "Every spec of this epic is accepted and the AI has checked the epic as a whole. Merging this pull request releases it.",
  started: (attempt) =>
    `**Started${attempt ? ` (plan, attempt ${attempt})` : ""}.** Merging answered the start gate: go. Next the AI plans and builds the specs.`,
  conflict:
    "This pull request now conflicts with the branch it merges into: the base moved, for example because another part of this epic was merged first. Nothing for you to do: the AI takes the base in the next time it runs, and then it can be merged again.",
  draftBecause: (question, how) =>
    `This pull request is a draft for now: the AI is waiting for your answer to ${question ? `“${question}”` : "a question on this work (see the comments)"}. ${how} It is ready again once that is answered.`,
  answerWith: (id, hold) =>
    `Answer it in a session with the AI (or ${code(`cupola choose ${id} <option> --by <you>`)})${hold ? `, or take the ${code(HOLD_LABEL)} label off to go on` : ""}.`,
  updating:
    "The AI is updating this (the base moved / the work was sent back); it becomes ready again with a new note when it is ready for you. Nothing to do now.",
  dropped:
    "**Dropped.** The epic was rethought and this spec is no longer part of it, so it is not part of the release and this pull request is closed. Ask for it as a new request when you want it. Nothing to do here.",
  replaced: (startAt) =>
    `**Replaced.** The plan was rethought, so this pull request is closed. ${startAt ? `Wait for the new start request (${startAt}); a new pull request will be opened here when it is ready.` : "A new pull request will be opened when it is ready."} Nothing to do here.`,
  replacedRelease:
    "**Replaced.** The work behind this pull request is being redone, so it is closed. A new pull request will be opened when it is ready. Nothing to do here.",
  closedTitle: (title) => `Closed: ${title}`,
  noticeClosed: (reason, release) =>
    ({
      done: "**Done.**",
      updated:
        "**No longer needed:** the AI has finished updating this; it is ready for you again.",
      superseded: "**No longer needed:** this pull request is no longer being updated.",
      pause: "**No longer needed:** the pause is over.",
      accepted: `**No longer needed:** the release step has begun${release ? `; the release pull request is ${release}` : "; see the release pull request"}.`,
      released: "**No longer needed:** the epic has been released.",
      conflict: "**No longer needed:** the conflict is gone.",
      question: "**No longer needed:** that question was answered.",
      refused:
        "**No longer needed:** the AI has answered the refusal: the new attempt is on this pull request.",
    })[reason],
  releasedWith: (epic, title, release) =>
    `**Released** with epic ${title ? `${title} (${code(epic)})` : code(epic)}${release ? `, in ${release}` : ""}.`,
  releasedBranches: (patterns) =>
    `The ${patterns.length === 1 ? "branch" : "branches"} ${patterns.map(code).join(" and ")} can be deleted on the host.`,
  refused: "Refused. The AI will redo it and this pull request will be ready again.",
  released: (epic, title, specs, dropped) =>
    `**Released.** ${title ? `${title} (epic ${code(epic)})` : `Epic ${code(epic)}`} is released: merging this pull request was the last step.${
      specs.length > 0 ? `\n\nIt covers:\n${specs.map((x) => `- ${x}`).join("\n")}` : ""
    }${dropped.length > 0 ? `\n\nLeft out at your request: ${dropped.map(code).join(", ")}. Ask for ${dropped.length === 1 ? "it" : "them"} as a new request when you want ${dropped.length === 1 ? "it" : "them"}.` : ""}`,
  releasedNext: (operations) =>
    operations.length > 0
      ? `Next: its operations are ready to be started, in this order: ${operations.map(code).join(", ")}. Each is followed by a person (${code("cupola status")} shows where they stand).`
      : "No further steps.",
  noPullRequest: (change, branch) =>
    `${change}: there is no pull request for branch ${branch} on GitHub, so nobody can see this change there`,
};

const JA: Texts = {
  labels: {
    gate: "ご判断ください",
    question: "質問",
    blocked: "止まっています",
    "hold-question": "一時停止中",
    confirmation: "確認してください",
    "no-go-follow-up": "何が問題でしたか？",
    reply: "お知らせ",
  },
  project: "プロジェクト",
  caseOf: (id) => `ケース ${id}`,
  line: (label, about, addressee, waiting) =>
    `**${label}** · 対象: ${about}${addressee ? ` · 宛先: @${addressee}` : ""}\n\n> ${waiting}`,
  waiting: {
    gate: "あなたを待っています: プルリクエストをマージして答えてください。",
    question: "あなたを待っています: 答えが出るまで作業は進みません。",
    blocked: "あなたを待っています: 答えが出るまで作業は止まったままです。",
    "hold-question":
      "あなたを待っています: どう進めるか答えてください。それまで作業は一時停止です。",
    confirmation: "あなたを待っています: 確認または取り消しをしてください。",
    "no-go-follow-up":
      "あなたを待っています: 何が問題だったかを教えてください。AI がやり直す箇所を知るためです。",
    reply: "あなたを待っています: 答えてください。",
  },
  noWait: "待っている作業はありません。誰も答えなければ、推奨が採用されます。",
  gateWaiting: (gate) =>
    `あなたを待っています: このプルリクエストをマージして${{ G1: "開始", G2: "受け入れ", G3: "リリース" }[gate]}するか、レビューで変更を求め（Request changes）、何を変えてほしいかを書いてください。`,
  options: "**選択肢**",
  recommended: "推奨",
  recommendedTag: "✅",
  holdHints: {
    "go-on": "プルリクエストは再び ready になり、作業は続きます",
    rethink:
      "計画を書き直し、もう一度開始の承認をお願いします。外してほしいとお伝えのものは取りやめ、そのプルリクエストは閉じます",
    stop: "作業を完全に終えます（理由が必要です）",
  },
  answerHow: (id, withReason) =>
    `**答え方:** セッションで AI に、どの選択肢にするかを伝えます${withReason ? "。理由も添えます（推奨以外を選ぶとき、または中止するときは必要です）" : ""}。${code(`cupola choose ${id} <選択肢> --by <あなた>${withReason ? ' --why "<理由>"' : ""}`)} でも答えられます。ここのコメントは読みません。`,
  holdLabel: `このプルリクエストから ${code(HOLD_LABEL)} ラベルを外しても、続けることになります。`,
  holdLabelRemoved: "hold ラベルを外した",
  confirmFooter:
    "AI とのセッションで、確認か取り消しを伝えてください。ここのコメントは読みません。",
  gateFooter:
    "受け入れるには、プルリクエストをマージしてください。承認（Approve）は答えになりません。",
  otherComments: `ここのコメントは読みません。作業を止めるにはラベル ${code(HOLD_LABEL)} を付け、それ以外はセッションで AI に話してください。`,
  answered: (option, by) => `**解決済み。** @${by} が ${code(option)} と答えました。`,
  notOpen: "**解決済み。** 完了しました。",
  mergedInto: (base) => `**解決済み。** 受け入れました: ${code(base)} にマージされました。`,
  theAi: "AI",
  howToTry: "試し方",
  seeFile: "…続きはファイルを見てください",
  fullNote: (path, url) => (url ? `ノート全文: [全文を読む](${url})` : `ノート全文: ${code(path)}`),
  judgeHeading: "見ていただくこと",
  judgeLead: (gate) =>
    gate === "G3"
      ? "**判断すること：** これをまとめて、いま利用者に届けてよいか。"
      : "**判断すること：** 使う人から見て、これでよいか。",
  stepsSummary: "試すための全手順（AI はすべて実行済み）",
  intoEpic: (base) =>
    `マージすると ${code(base)} に入ります。まだ利用者には届きません（すべてのスペックを受け入れたあと、別のプルリクエストでリリースします）。`,
  epicHeading: "判断していただく内容",
  fullEpic: (path, url) =>
    url ? `ドキュメント全文: [全文を読む](${url})` : `ドキュメント全文: ${code(path)}`,
  pathsDefined:
    "クイックパス = 見ていただく前に AI が行う短い確認。フルデザインパス = 要件・設計・テストを先に作り、そのあとで実装します。",
  prSpecsPending:
    "- このエピックの別の部分が先にマージされると、このプルリクエストにコンフリクトが表示されることがあります。AI が解消するので、あなたは何もしなくて大丈夫です。",
  prLead: (gate, subject) =>
    `**マージで${{ G1: "開始", G2: "受け入れ", G3: "リリース" }[gate]}：** ${subject}`,
  deliversSpec: "このスペックで得られるもの",
  deliversRelease: "このリリースで得られるもの",
  choicesHeading: "すでに決めたこと",
  choicesLead: "次の点は、ご異論がなければ決めていただくことはありません。",
  wentWith: (choice) => `こう進めます: ${choice}。ご異論があればお知らせください。`,
  plannedHeading: "進め方（AI が決めました）",
  plannedLead: "別の進め方がよい部分があれば、レビューで変更を求めて、そう書いてください。",
  plannedAs: (items) =>
    items.map(
      ([goal, path]) => `- ${path === "full" ? "フルデザインパス" : "クイックパス"}: ${goal}`,
    ),
  followNote: (path) =>
    `確認するには、このプルリクエストのブランチにある ${code(path)} の「試し方」に従ってください。`,
  howToAnswer: "答え方",
  releaseTitle: "リリース",
  prReleaseLead: (epic, base) =>
    `**マージすると、${epic}が ${code(base)}（ユーザーに届くブランチ）にリリースされます。**`,
  tryBranch: (branch) =>
    `試すには、ブランチ ${code(branch)} を使ってください（チェックアウトするか、AI に用意を頼んでください）。`,
  prMerging: "- マージ = はい。承認（Approve）は答えになりません。",
  prDeployed: (base) =>
    `- ${code(base)} がユーザーに届く（動いている）ブランチです。これをマージすると、作業がそこに入ります。`,
  prSync:
    "- Cupola がここで反応するのは、次に AI が動くときです（操作から通常は数分以内。AI に同期を頼むこともできます）。",
  prReject: () =>
    "- レビューで変更を求め（Request changes）、何を変えてほしいかを書く = いいえ、または先に変更してほしい。完全な停止ではありません。AI が直して、あらためて確認を求めます。",
  prDraft:
    "- 別の件で Cupola が人を待っているため、ドラフトです（コメントを参照）。答えが出ると ready に戻ります。",
  prOther: `- コメントは読みません。作業を止めるにはラベル ${code(HOLD_LABEL)} を付け、それ以外はセッションで AI に話してください。`,
  prGlossary: (gate) => (gate === "G1" ? ["G1 = 開始の依頼。"] : []),
  detailsSummary: "詳細",
  prDetails: (gate, name, label, base) =>
    `${code(label)} の ${gate}（${name}）。マージすると ${code(base)} に入ります。`,
  prConflict:
    "- GitHub が「コンフリクトのためマージできない」と表示しても、あなたがすることはありません。AI が次に動くときにブランチを更新します。",
  gateNames: { G1: "開始", G2: "受け入れ", G3: "リリース" },
  attempt: (ordinal) => `（${ordinal}回目）`,
  held: "ご依頼により一時停止しました。下の質問に答えるまで、このプルリクエストはドラフトです。",
  heldElsewhere: (where) =>
    `ご依頼により一時停止しました。質問は ${where} にあります。答えが出るまで、このプルリクエストはドラフトです。`,
  heldPending:
    "ご依頼により一時停止しました。この後どうするかを AI が尋ねます。答えが出るまで、このプルリクエストはドラフトです。",
  byAi: "**Cupola（AI）より：**",
  resumed: "再開しました。このプルリクエストはレビューとマージができる状態です。",
  accepted: (n) =>
    `${n === 2 ? "2つの" : `${n}つの`}スペックがすべて受け入れられました。次に AI がエピック全体を確認し、リリースのプルリクエストを開きます。今は何もする必要はありません。`,
  acceptedOf: (n, of) =>
    `**受け入れました。** マージが受け入れゲートへの答えでした: この部分は良し。ここまでに ${of} 件中 ${n} 件のスペックが受け入れられています。`,
  acceptedForRelease:
    "このエピックのスペックはすべて受け入れられ、AI がエピック全体も確認しました。このプルリクエストをマージするとリリースされます。",
  started: (attempt) =>
    `**開始しました${attempt ? `（計画、${attempt}回目）` : ""}。** マージが開始ゲートへの答えでした: 進めてよい。次に AI がスペックを計画して作ります。`,
  conflict:
    "このプルリクエストは、マージ先のブランチとコンフリクトしています。マージ先が進んだためです（たとえば、このエピックの別の部分が先にマージされたなど）。あなたがすることはありません。AI が次に動くときにマージ先を取り込み、再びマージできる状態になります。",
  draftBecause: (question, how) =>
    `このプルリクエストはいまドラフトです: AI が${question ? `「${question}」` : "この作業への質問（コメントを見てください）"}への答えを待っています。${how} 答えが出ると ready に戻ります。`,
  answerWith: (id, hold) =>
    `AI とのセッションで答えてください（${code(`cupola choose ${id} <選択肢> --by <あなた>`)} でも答えられます）${hold ? `。${code(HOLD_LABEL)} ラベルを外すと、続けることになります` : ""}。`,
  updating:
    "AI がこれを更新しています（マージ先が動いた／作業が差し戻された）。準備ができたら新しいメモとともに再び ready になります。今は何もする必要はありません。",
  dropped:
    "**外しました。** エピックの考え直しで、このスペックは対象から外れました。リリースには含まれず、このプルリクエストは閉じます。必要になったら新しい依頼として頼んでください。ここですることはありません。",
  replaced: (startAt) =>
    `**差し替えました。** 計画を考え直したので、このプルリクエストは閉じます。${startAt ? `新しい開始の依頼（${startAt}）をお待ちください。準備ができたら新しいプルリクエストを開きます。` : "準備ができたら新しいプルリクエストを開きます。"}ここですることはありません。`,
  replacedRelease:
    "**差し替えました。** このプルリクエストの元の作業をやり直すので、閉じます。準備ができたら新しいプルリクエストを開きます。ここですることはありません。",
  closedTitle: (title) => `クローズ: ${title}`,
  noticeClosed: (reason, release) =>
    ({
      done: "**完了。**",
      updated: "**もう不要です:** AI の更新が終わりました。再びあなたの番です。",
      superseded: "**もう不要です:** このプルリクエストは、もう更新されません。",
      pause: "**もう不要です:** 一時停止は終わりました。",
      accepted: `**もう不要です:** リリースの段階に進みました。${release ? `リリースのプルリクエストは ${release} です。` : "リリースのプルリクエストを見てください。"}`,
      released: "**もう不要です:** エピックはリリースされました。",
      conflict: "**もう不要です:** コンフリクトは解消されました。",
      question: "**もう不要です:** その質問には答えが出ました。",
      refused: "**もう不要です:** AI が却下に答えました。新しい版がこのプルリクエストにあります。",
    })[reason],
  releasedWith: (epic, title, release) =>
    `エピック ${title ? `${title}（${code(epic)}）` : code(epic)} と一緒に**リリースされました**${release ? `（${release}）` : ""}。`,
  releasedBranches: (patterns) =>
    `ブランチ ${patterns.map(code).join(" と ")} はホスト上で削除できます。`,
  refused: "却下されました。AI がやり直し、このプルリクエストは再び ready になります。",
  released: (epic, title, specs, dropped) =>
    `**リリースされました。** ${title ? `${title}（エピック ${code(epic)}）` : `エピック ${code(epic)}`} がリリースされました。このプルリクエストのマージが最後のステップでした。${
      specs.length > 0 ? `\n\n対象:\n${specs.map((x) => `- ${x}`).join("\n")}` : ""
    }${dropped.length > 0 ? `\n\nご依頼により外したもの: ${dropped.map(code).join("、")}。必要になったら、新しい依頼として頼んでください。` : ""}`,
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

/** Whether a comment is the notice Cupola leaves when it closes a pull request for good (replaced or dropped). */
export const isRetiredNotice = (body: string): boolean =>
  body.includes("<!-- cupola:notice replaced:") || body.includes("<!-- cupola:notice dropped:");

/** A short comment that says the work moved. */
export const renderNotice = (key: string, text: string, t: Texts = EN): string =>
  `${t.byAi}\n\n${text}\n\n${NOTICE(key)}`;

/** The key of a notice comment, if it is one. */
export const noticeKeyOf = (body: string): string | undefined =>
  /<!-- cupola:notice (\S+) -->/.exec(body)?.[1];

/** The first sentence of a text, or its first 160 characters: what a closed comment keeps to say what it asked. */
function leadOf(text: string): string {
  const flat = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim()
    .replace(/\s+/g, " ");
  const end = /[.!?。！？](?=\s|$)/u.exec(flat);
  const sentence = end ? flat.slice(0, end.index + 1) : flat;
  return sentence.length <= 160 ? sentence : `${sentence.slice(0, 159).trimEnd()}…`;
}

/** A notice whose reason is over: what it says now (one line; what it said is no longer true). */
export function renderNoticeClosed(key: string, why: string, t: Texts = EN, date?: string): string {
  // One short line: what a closed notice said is no longer true, so it is not repeated.
  return [t.byAi, "", date ? `${why} (${date})` : why, "", NOTICE(key), CLOSED].join("\n");
}

/**
 * What a person judges at the start gate, taken from the epic's document: everything before the
 * `precise layer` marker, without the front matter and the comments (those are for the AI).
 */
export function humanLayerOf(markdown: string): string {
  const text = markdown.replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---\n/, "");
  const marker = /^[ \t]*<!--\s*precise layer\s*-->[ \t]*$/im.exec(text);
  const human = marker ? text.slice(0, marker.index) : text;
  return human
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A section cut to at most `max` characters at a line, saying so when it was cut. */
export function capped(text: string, max: number, cutNote: string): string {
  if (text.length <= max) return text;
  const lines = text.slice(0, max).split("\n");
  lines.pop();
  let kept = lines.join("\n").trimEnd();
  // Never leave a code fence open.
  if ((kept.match(/^\s*(```|~~~)/gm) ?? []).length % 2 === 1) kept += "\n```";
  return `${kept}\n\n${cutNote}`;
}

/** The comment that says an epic is released (once, on the change whose merge released it). */
const RELEASED = (epic: string) => `<!-- cupola:released ${epic} -->`;

export const isReleaseNote = (body: string, epic: string): boolean => body.includes(RELEASED(epic));

/** What a person sees on the change whose merge released an epic, and what happens next. */
export function renderReleased(
  epic: string,
  operations: string[],
  opts: {
    title?: string | undefined;
    specs?: string[];
    /** The specs the person asked to leave out. */
    dropped?: string[];
    /** The branches (patterns) that still exist on the host and can be deleted. */
    branches?: string[];
    texts?: Texts;
  } = {},
): string {
  const t = opts.texts ?? EN;
  return [
    t.byAi,
    "",
    t.released(epic, opts.title, opts.specs ?? [], opts.dropped ?? []),
    "",
    t.releasedNext(operations),
    ...(opts.branches && opts.branches.length > 0 ? ["", t.releasedBranches(opts.branches)] : []),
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

/**
 * One option: its key, whether it is the recommended one, and what choosing it means. How to answer is
 * said once under the list.
 */
function optionLine(m: OpenMessage, key: string, label: string | undefined, t: Texts): string {
  const hint = m.messageKind === "hold-question" ? t.holdHints[key] : undefined;
  const means = [label, hint].filter((x) => x !== undefined && x !== "").join("; ");
  const mark = key === m.recommendation ? ` ${t.recommendedTag} ${t.recommended}` : "";
  return `- ${code(key)}${mark}${means ? ` — ${means}` : ""}`;
}

/**
 * A message as a comment: what it asks, who is asked, and how to answer it. Deterministic, so
 * that it can be compared. The reason line only appears where a reason can be needed (a
 * recommendation to depart from, or a stop); a confirmation says only how to answer it.
 */
export function renderMessage(
  m: OpenMessage,
  t: Texts = EN,
  opts: {
    /** Whom it asks is not worth saying (the only person who can answer, or the author of the pull request). */
    plain?: boolean;
    /** The gate of the pull request it is shown on, whose description already carries the whole text. */
    ownGate?: boolean;
  } = {},
): string {
  if (m.messageKind === "gate" && opts.ownGate && m.gate)
    return [t.byAi, "", t.gateWaiting(m.gate), "", MESSAGE(m.id)].join("\n");
  const lines = [
    t.byAi,
    "",
    t.line(
      t.labels[m.messageKind],
      aboutText(m, t),
      opts.plain ? undefined : m.addressee,
      m.blocking ? t.waiting[m.messageKind] : t.noWait,
    ),
    "",
    TEXT_START,
    m.text,
    TEXT_END,
  ];
  if (m.options.length > 0) {
    lines.push("", t.options, "", ...m.options.map((o) => optionLine(m, o.key, o.label, t)));
  }
  if (m.messageKind === "gate") lines.push("", t.gateFooter);
  const withReason =
    m.messageKind !== "confirmation" &&
    m.options.length > 0 &&
    (m.recommendation !== undefined || m.options.some((o) => o.key === "stop"));
  lines.push(
    "",
    m.messageKind === "confirmation"
      ? t.confirmFooter
      : m.options.length > 0 && m.messageKind !== "gate"
        ? [
            t.answerHow(m.id, withReason),
            ...(m.messageKind === "hold-question" ? [t.holdLabel] : []),
          ].join(" ")
        : t.otherComments,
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
  mergedInto?: string,
): string {
  const text = new RegExp(`${TEXT_START}\\n([\\s\\S]*?)\\n${TEXT_END}`).exec(previous)?.[1];
  return [
    t.byAi,
    "",
    answer
      ? t.answered(answer.option, answer.by)
      : mergedInto
        ? t.mergedInto(mergedInto)
        : t.notOpen,
    ...(text === undefined ? [] : ["", `> ${leadOf(text)}`]),
    "",
    MESSAGE(id),
    CLOSED,
  ].join("\n");
}
