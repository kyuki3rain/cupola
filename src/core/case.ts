import { parseDocument, stringify } from "yaml";
import { t } from "../say.ts";

export const CASES = ".cupola/cases";
export const QUEUE = ".cupola/queue.md";

export interface Case {
  number: number;
  text: string;
}

export const casePath = (n: number) => `${CASES}/${n}.md`;

/** The next free number among the case files. */
export function nextNumber(files: string[]): number {
  const taken = files.map((f) => Number(/^(\d+)\.md$/.exec(f)?.[1] ?? 0));
  return Math.max(0, ...taken) + 1;
}

/** A case file: who said it and when, then their words exactly as given. */
export function renderCase(number: number, text: string, by: string, at: string): string {
  return `---\n${stringify({ case: number, by, at }).trimEnd()}\n---\n${text.trimEnd()}\n`;
}

export function parseCase(source: string): Case {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source);
  if (!m?.[1])
    throw new Error(t("This is not the shape of a case file", "ケースのファイルの形が違います"));
  const head = parseDocument(m[1]).toJS() as { case?: unknown };
  if (typeof head.case !== "number")
    throw new Error(t("The case has no number", "ケースの番号がありません"));
  return { number: head.case, text: (m[2] ?? "").trimEnd() };
}

/** An Issue title for a case: its first line of content, past the headings. */
export function titleOf(text: string): string {
  const line =
    text
      .split("\n")
      .map((l) => l.replace(/^>\s?/, "").trim())
      .find((l) => l !== "" && !l.startsWith("#")) ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/** Adds a case to the end of the queue; the AI reorders it, people only cut in. */
export function enqueue(queue: string | undefined, n: number): string {
  const base = queue ?? t("# Queue\n\nTaken from the top.\n\n", "# 着手順\n\n上から着手する。\n\n");
  return `${base}${base.endsWith("\n") ? "" : "\n"}- ${n}\n`;
}
