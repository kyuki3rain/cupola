import type { OpenMessage } from "../core/derive.js";

/**
 * What the GitHub adapter writes, and how it reads what people write back. The conventions
 * (documented in each comment itself, so a person never needs this file):
 *
 * - a comment of Cupola's carries a hidden marker with its message's id, at its end (some views
 *   of GitHub show the start of a comment as it is): that is how it finds its comments again (it keeps no list), and how it tells them from everyone's;
 * - `confirm` is a 👍 on the comment and `cancel` a 👎;
 * - every option is also a comment starting with `/cupola <option> [reason]`, and when several
 *   messages are open on the pull request, `/cupola <message> <option> [reason]`;
 * - any other comment is words, which the AI reads.
 */

/** Every comment of Cupola's has this in it; nobody else's does. */
export const OWN = "<!-- cupola:";
const MESSAGE = (id: string) => `<!-- cupola:message ${id} -->`;
const CLOSED = "<!-- cupola:closed -->";
const TEXT_START = "<!-- cupola:text -->";
const TEXT_END = "<!-- /cupola:text -->";

export const THUMBS_UP = "+1";
export const THUMBS_DOWN = "-1";

export const isOwn = (body: string): boolean => body.includes(OWN);

/** The message a comment of Cupola's presents. */
export function messageOf(body: string): string | undefined {
  return /<!-- cupola:message (\S+) -->/.exec(body)?.[1];
}

/** The comment that says an epic is released (once, on the change whose merge released it). */
const RELEASED = (epic: string) => `<!-- cupola:released ${epic} -->`;

export const isReleaseNote = (body: string, epic: string): boolean => body.includes(RELEASED(epic));

/** What a person sees on the change whose merge released an epic, and what happens next. */
export function renderReleased(epic: string, gate: string, operations: string[]): string {
  return [
    `**Released.** Epic \`${epic}\` is released: merging this pull request answered its last gate (${gate}).`,
    "",
    operations.length > 0
      ? `Next: its operations are ready to be started, in this order: ${operations.map((o) => `\`${o}\``).join(", ")}. Each is followed by a person (\`cupola status\` shows where they stand).`
      : "Next: no operations are ready; the epic had none to follow, or `cupola status` will show them once they exist.",
    "",
    RELEASED(epic),
  ].join("\n");
}

export const isClosed = (body: string): boolean => body.includes(CLOSED);

const LABELS: Record<OpenMessage["messageKind"], string> = {
  gate: "Gate",
  question: "Question",
  blocked: "Blocked",
  "hold-question": "Hold",
  confirmation: "Please confirm",
  "no-go-follow-up": "What was wrong",
  reply: "Note",
};

/** Where a message is about, in words. */
function aboutText(m: OpenMessage): string {
  switch (m.about.kind) {
    case "spec":
      return `${m.about.work}/${m.about.spec}`;
    case "work":
      return m.about.id;
    case "case":
      return `case ${m.about.id}`;
    case "project":
      return "the project";
  }
}

function optionLine(m: OpenMessage, key: string, label: string | undefined): string {
  const name = `\`${key}\`${label ? ` (${label})` : ""}${key === m.recommendation ? ", recommended" : ""}`;
  if (key === "confirm") return `- ${name}: react with 👍 to this comment`;
  if (key === "cancel") return `- ${name}: react with 👎 to this comment`;
  return `- ${name}: comment \`/cupola ${key}\``;
}

/** A message as a comment: what it asks, who is asked, and how to answer it. Deterministic, so that it can be compared. */
export function renderMessage(m: OpenMessage): string {
  const lines = [
    `**${LABELS[m.messageKind]}** about ${aboutText(m)}${m.addressee ? ` (asked of @${m.addressee})` : ""}. ${
      m.blocking
        ? "The work waits for an answer."
        : "The work does not wait; if nobody answers, the recommendation is taken."
    }`,
    "",
    TEXT_START,
    m.text,
    TEXT_END,
  ];
  if (m.options.length > 0) {
    lines.push("", "Options:", ...m.options.map((o) => optionLine(m, o.key, o.label)));
    lines.push(
      "",
      "Add a reason after the option (`/cupola <option> <reason>`). Choosing anything but the recommendation, or stopping, needs one.",
    );
  }
  if (m.messageKind === "gate")
    lines.push("", "To accept, merge the pull request. Approving it is not an answer.");
  lines.push("", "Any other comment is read by the AI.", "", MESSAGE(m.id));
  return lines.join("\n");
}

/** The same comment once its message is not open: what answered it, and what it asked. */
export function renderClosed(
  id: string,
  previous: string,
  answer?: { option: string; by: string },
): string {
  const text = new RegExp(`${TEXT_START}\\n([\\s\\S]*?)\\n${TEXT_END}`).exec(previous)?.[1];
  return [
    answer
      ? `**Closed.** Answered \`${answer.option}\` by @${answer.by}.`
      : "**Closed.** It is no longer open.",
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
