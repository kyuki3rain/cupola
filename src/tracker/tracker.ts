import { parseFrontMatter } from "../frontmatter.js";

/** A case as the tracker lists it. */
export interface CaseSummary {
  id: string;
  title: string;
  /** Where a human opens it: an issue URL, or `<branch>:<path>` for the files tracker. */
  url: string;
  open: boolean;
}

/** A case with its document: front matter and body, as `templates/case.md` writes it. */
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
  /**
   * Shows whether a person made the case ready (on GitHub, the `ready` label), so that the tracker
   * agrees with the log. Optional: a tracker with no such mark shows it nowhere.
   */
  mark?(id: string, ready: boolean): Promise<void>;
  /**
   * Of the cases given with whether the log says they are ready, those a person marked otherwise on
   * the tracker since: who did it, and the tracker's ID of the act (it is read once).
   */
  readiness?(cases: { id: string; ready: boolean }[]): Promise<Readiness[]>;
}

/** A person's mark on a case in the tracker: ready or not. */
export interface Readiness {
  id: string;
  ready: boolean;
  by: string;
  /** What the tracker says the person is to the repository (see `trust.associations`). */
  association?: string;
  hostId: string;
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
  if (!has("## Need")) problems.push(`no "## Need" section`);
  if (!has("## Solved when")) problems.push(`no "## Solved when" section`);
  if (problems.length > 0) throw new CaseError(`not a case to file: ${problems.join("; ")}`);
  return { id, title, data, body };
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
