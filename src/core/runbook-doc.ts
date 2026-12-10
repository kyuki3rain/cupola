import { z } from "zod";
import { parseFrontMatter } from "../frontmatter.js";
import { parseEntries } from "./entries.js";

/**
 * A runbook as the CLI reads it (templates/core/runbook.md): its front matter (what a run is
 * given) and its ID-led steps `R1`, `R2`, … with `do`, `check`, `stop when`, `undo` (and
 * `confirm`). Headings and prose are for whoever follows it.
 */

const name = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "kebab-case");
const paramName = z.string().regex(/^[a-z][a-z0-9_-]*$/, "a lower-case name");

export const RunbookFront = z.strictObject({
  kind: z.literal("runbook"),
  method: z.number().int().positive(),
  id: name,
  title: z.string().min(1),
  /** What a run is given: a name and what it means. */
  params: z.array(z.strictObject({ name: paramName, meaning: z.string() })).default([]),
});
export type RunbookFront = z.infer<typeof RunbookFront>;

export interface RunbookStep {
  id: string;
  title: string;
  do: string;
  check: string;
  stopWhen: string;
  undo: string;
  /** Present when the step needs an explicit "go on" before it (`- confirm: yes`). */
  confirm: boolean;
}

export interface RunbookDoc {
  id: string;
  title: string;
  params: { name: string; meaning: string }[];
  steps: RunbookStep[];
}

export const STEP_ID = /^R\d+$/;
/** A step a run added to the runbook (a departure): never in the document. */
export const ADDED_STEP_ID = /^X\d+$/;

export function parseRunbook(text: string, file = "the runbook"): RunbookDoc {
  const { data, body } = parseFrontMatter(text, file);
  const parsed = RunbookFront.safeParse(data);
  if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
  const front = parsed.data;
  const names = front.params.map((p) => p.name);
  if (new Set(names).size !== names.length) throw new Error(`${file}: parameter names repeat`);
  const steps = parseEntries(body, STEP_ID).map((e) => ({
    id: e.id,
    title: e.title,
    do: e.fields.do ?? "",
    check: e.fields.check ?? "",
    stopWhen: e.fields["stop-when"] ?? e.fields["stop-if"] ?? "",
    undo: e.fields.undo ?? "",
    confirm: /^yes\b/i.test(e.fields.confirm ?? ""),
  }));
  if (steps.length === 0)
    throw new Error(`${file}: it has no step (a heading R1, R2, … with bullets)`);
  const ids = steps.map((s) => s.id);
  if (new Set(ids).size !== ids.length) throw new Error(`${file}: step ids repeat`);
  for (const s of steps)
    for (const key of ["do", "check", "stopWhen", "undo"] as const)
      if (s[key].trim() === "")
        throw new Error(
          `${file}: step ${s.id} says nothing of ${key === "stopWhen" ? "stop when" : key}`,
        );
  return { id: front.id, title: front.title, params: front.params, steps };
}

/** The parameters a run is given, against what the runbook declares: what is missing, what is unknown. */
export function paramProblems(
  doc: RunbookDoc,
  given: Record<string, string> | undefined,
): string[] {
  const have = given ?? {};
  const declared = doc.params.map((p) => p.name);
  return [
    ...declared.filter((n) => have[n] === undefined).map((n) => `parameter ${n} is not given`),
    ...Object.keys(have)
      .filter((n) => !declared.includes(n))
      .map((n) => `${n} is not a parameter of ${doc.id} (${declared.join(", ") || "none"})`),
  ];
}

/** A step's text with its parameters put in where it names them as `<param>`. */
export function fill(text: string, params: Record<string, string> | undefined): string {
  return text.replace(/<([a-z][a-z0-9_-]*)>/g, (all, n: string) => params?.[n] ?? all);
}
