import { stringify } from "yaml";
import { parseFrontMatter } from "../frontmatter.js";

/** A case as the tracker lists it. */
export interface CaseSummary {
  id: string;
  title: string;
  /** Where a human opens it: an issue URL, or `<branch>:<path>` for the files tracker. */
  url: string;
  open: boolean;
}

/** A case with its document: front matter and body, as `templates/method-1/case.md` writes it. */
export interface CaseDoc extends CaseSummary {
  text: string;
}

/** The tracker adapter. Skills reach the tracker only through the CLI. */
export interface Tracker {
  /** Every case, open and closed. */
  list(): Promise<CaseSummary[]>;
  show(id: string): Promise<CaseDoc | undefined>;
  /** Files a finished case document. Refuses an id already used. */
  file(text: string): Promise<CaseSummary>;
  /** Appends one line to a case's Log (a comment on an issue). */
  log(id: string, line: string): Promise<void>;
  /**
   * Resolves a case at resolution: appends the line to its Log and closes it (`closed`).
   * A case already closed is left as it is, and the answer is false.
   */
  close(id: string, line: string, day: string): Promise<boolean>;
}

export class CaseError extends Error {}

/** Kebab-case with at least one letter, so that an id is never taken for an issue number. */
const CASE_ID = /^(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface ParsedCase {
  id: string;
  title: string;
  data: Record<string, unknown>;
  body: string;
}

/** A finished case document: checked before it reaches the tracker. */
export function parseCase(text: string): ParsedCase {
  const { data, body } = parseFrontMatter(text);
  const problems: string[] = [];
  if (data.kind !== "case") problems.push("front matter kind must be case");
  if (typeof data.method !== "number") problems.push("front matter method must be a number");
  const id = typeof data.id === "string" ? data.id : "";
  if (!CASE_ID.test(id)) problems.push(`id ${id || "(missing)"} is not a kebab-case name`);
  const title = typeof data.title === "string" ? data.title.trim() : "";
  if (title === "") problems.push("title is missing");
  if (data.draft !== undefined) problems.push("`draft` is left in the front matter");
  if (text.includes("{{")) problems.push("template placeholders are left ({{…}})");
  const has = (section: string) => body.split(/\r?\n/).some((l) => l.trim() === section);
  // The new method's case (templates/core/case.md) says "Need" where the old one says "Problem".
  if (!has("## Problem") && !has("## Need")) problems.push(`no "## Problem" section`);
  if (!has("## Solved when")) problems.push(`no "## Solved when" section`);
  if (problems.length > 0) throw new CaseError(`not a case to file: ${problems.join("; ")}`);
  return { id, title, data, body };
}

/**
 * A case draft from a run, made into the case to file: `draft` and
 * `duplicates-checked` are dropped, `filed` is set (case-draft).
 */
export function fromDraft(text: string, today: string): string {
  const { data, body } = parseFrontMatter(text);
  const { draft: _draft, "duplicates-checked": _checked, ...rest } = data;
  const ordered: Record<string, unknown> = {};
  for (const key of ["kind", "method", "id", "title"]) if (key in rest) ordered[key] = rest[key];
  ordered.filed = today;
  for (const [key, value] of Object.entries(rest)) if (!(key in ordered)) ordered[key] = value;
  return `---\n${stringify(ordered).trimEnd()}\n---\n${body.startsWith("\n") ? "" : "\n"}${body}`;
}

/** The case document with `closed` set to the day, the rest left as it is. */
export function closeCase(text: string, day: string): string {
  const end = text.indexOf("\n---", 4);
  if (!text.startsWith("---\n") || end < 0) throw new CaseError("the case has no front matter");
  const front = text.slice(0, end);
  const rest = text.slice(end);
  const closed = `closed: ${day}`;
  return /^closed:.*$/m.test(front)
    ? front.replace(/^closed:.*$/m, closed) + rest
    : `${front}\n${closed}${rest}`;
}

/** The body with one line appended to its Log section, which is the last one. */
export function appendLog(body: string, line: string): string {
  const lines = body.replace(/\s+$/, "").split("\n");
  if (!lines.some((l) => l.trim() === "## Log")) lines.push("", "## Log");
  lines.push(`- ${line}`);
  return `${lines.join("\n")}\n`;
}
