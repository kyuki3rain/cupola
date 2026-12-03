import { z } from "zod";
import type { Problem } from "./check.js";
import { PRECISE, stripComments } from "./epic.js";
import { parseFrontMatter } from "./frontmatter.js";

/**
 * A runbook: a procedure a human carries out on the running system or outside
 * the code, agreed once at an epic's start and run any number of times. It is a
 * folder in the hub (`<paths.runbooks>/<id>/`): `runbook.md`, front matter then
 * steps `P#` with `- key: value` bullets, and `executions/<n>.md`, one record
 * per run of it.
 */

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STEP = /^P\d+$/;
const KEYS = ["do", "check", "stop-if", "undo"];
const PARAM = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** The name of a runbook's document inside its folder. */
export const RUNBOOK_FILE = "runbook.md";

/** A runbook's document, relative to the hub's root. */
export function runbookPath(paths: { runbooks: string }, id: string): string {
  return `${paths.runbooks}/${id}/${RUNBOOK_FILE}`;
}

/** Where a runbook's executions are, relative to the hub's root. */
export function executionsDir(paths: { runbooks: string }, runbook: string): string {
  return `${paths.runbooks}/${runbook}/executions`;
}

/** The record of one execution of a runbook. */
export function executionPath(paths: { runbooks: string }, runbook: string, n: number): string {
  return `${executionsDir(paths, runbook)}/${n}.md`;
}

export const RunbookFront = z.strictObject({
  kind: z.literal("runbook"),
  method: z.number().int(),
  id: z.string().regex(KEBAB, "a kebab-case name"),
  title: z.string().min(1),
  "applies-to": z.array(z.string().min(1)).min(1),
  /** What one run is given, by name, with what it means: each execution records their values. */
  params: z
    .record(z.string().regex(PARAM, "param names are kebab-case"), z.string().min(1))
    .default({}),
});
export type RunbookFront = z.infer<typeof RunbookFront>;

export interface RunbookStep {
  id: string;
  title: string;
  line: number;
  fields: { key: string; value: string; line: number }[];
}

export interface Runbook {
  front: unknown;
  steps: RunbookStep[];
  precise: boolean;
  placeholders: number[];
}

const FIELD = /^-\s+([a-z][a-z0-9-]*):\s*(.*)$/;

export function parseRunbook(raw: string): Runbook {
  const text = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const { data, body } = parseFrontMatter(text);
  const offset = text.slice(0, text.length - body.length).split("\n").length - 1;
  const steps: RunbookStep[] = [];
  const placeholders: number[] = [];
  let current: RunbookStep | undefined;
  let precise = false;
  let comment = false;
  let fence = false;
  body.split("\n").forEach((original, i) => {
    const n = offset + i + 1;
    if (!comment && !fence && original.trim() === PRECISE) {
      precise = true;
      return;
    }
    if (/^\s*(```|~~~)/.test(original)) {
      fence = !fence;
      return;
    }
    if (fence) return;
    const had = comment || original.includes("<!--");
    let line: string;
    [line, comment] = stripComments(original, comment);
    if (had && line.trim() === "") return;
    if (line.includes("{{")) placeholders.push(n);
    const heading = /^#{1,6}\s+(\S+)\s*(.*)$/.exec(line);
    if (heading) {
      const id = heading[1] ?? "";
      current =
        precise && STEP.test(id)
          ? { id, title: (heading[2] ?? "").trim(), line: n, fields: [] }
          : undefined;
      if (current) steps.push(current);
      return;
    }
    const field = FIELD.exec(line);
    if (field && current)
      current.fields.push({ key: field[1] ?? "", value: (field[2] ?? "").trim(), line: n });
  });
  return { front: data, steps, precise, placeholders };
}

/** Whether a step cannot be undone: the human's go is needed before it starts. */
export function irreversible(step: RunbookStep): boolean {
  return step.fields.find((f) => f.key === "undo")?.value.toLowerCase() === "none";
}

/** What `cupola check` lints in a runbook. */
export function checkRunbook(file: string, raw: string, components: string[]): Problem[] {
  const problems: Problem[] = [];
  const p = (message: string, line?: number) =>
    problems.push({ file, ...(line ? { line } : {}), message });
  const book = parseRunbook(raw);
  const front = RunbookFront.safeParse(book.front);
  if (!front.success) {
    for (const issue of front.error.issues)
      p(`front matter ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  const name = file.split("/").at(-2);
  if (front.success && front.data.id !== name)
    p(`id is ${front.data.id}, but its folder is ${name}`);
  for (const c of front.success ? front.data["applies-to"] : [])
    if (!components.includes(c)) p(`applies-to: ${c} is not a configured component`);
  if (!book.precise) p("no `<!-- precise layer -->` marker, so no step is read");
  for (const line of book.placeholders) p("template placeholder left ({{…}})", line);
  if (book.precise && book.steps.length === 0) p("no steps (### P1 …)");
  const seen = new Set<string>();
  for (const s of book.steps) {
    if (seen.has(s.id)) p(`${s.id} is used twice`, s.line);
    seen.add(s.id);
    if (s.title === "") p(`${s.id} has no title`, s.line);
    for (const f of s.fields) if (!KEYS.includes(f.key)) p(`${s.id}: unknown key ${f.key}`, f.line);
    const count = (key: string) => s.fields.filter((f) => f.key === key && f.value !== "").length;
    if (count("do") === 0) p(`${s.id} has no do`, s.line);
    if (count("check") === 0) p(`${s.id} has no check`, s.line);
    if (count("undo") !== 1)
      p(`${s.id} needs one undo: how to undo it, or none when it cannot be undone`, s.line);
  }
  return problems;
}
