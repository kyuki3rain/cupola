import { z } from "zod";
import { parseFrontMatter } from "../frontmatter.js";
import { METHOD } from "./events.js";

/**
 * The epic's document, as far as the CLI reads it: its front matter, and
 * nothing else (docs/model.md: the list of specs is read from the epic's
 * document as merged at G1). Headings and prose are for people and agents.
 */

const name = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "kebab-case");

export const SPEC_MODES = ["light", "full"] as const;
export const SPEC_DELIVERIES = ["deploy", "operation"] as const;

/** An operation to run after the release: a runbook the spec writes, and the parameters it is given. */
export const EpicOperation = z.strictObject({
  /** The runbook, by its path in the repository or its name. */
  runbook: z.string().min(1),
  params: z.record(z.string(), z.string()).default({}),
});
export type EpicOperation = z.infer<typeof EpicOperation>;

export const EpicSpec = z.strictObject({
  /** Names the spec inside its epic. */
  id: name,
  component: name,
  /**
   * What the user gets from this spec, one line in plain words, as a user would say it. Gate texts
   * show it to the person who judges the spec. Optional for epics written before it existed; `cupola
   * check` warns when it is missing.
   */
  goal: z.string().min(1).optional(),
  mode: z.enum(SPEC_MODES),
  delivery: z.enum(SPEC_DELIVERIES),
  /** Specs whose G2 must pass before this one starts. */
  depends_on: z.array(name).default([]),
  /**
   * Whether the spec changes its component's catalog: it then takes the exclusive use of that
   * catalog (`catalog:<component>`) until its epic ends, so that a catalog run and this spec never
   * record behavior over each other.
   */
  changes_catalog: z.boolean().default(false),
  /** For a spec delivered by operation: what the release creates, ready for a person to start. */
  operations: z.array(EpicOperation).optional(),
});
export type EpicSpec = z.infer<typeof EpicSpec>;

export const EpicDoc = z.strictObject({
  kind: z.literal("epic"),
  method: z.number().int().positive(),
  id: name,
  title: z.string().min(1),
  specs: z.array(EpicSpec).min(1),
});
export type EpicDoc = z.infer<typeof EpicDoc>;

export function parseEpicDoc(text: string, file = "the epic"): EpicDoc {
  const { data } = parseFrontMatter(text, file);
  const parsed = EpicDoc.safeParse(data);
  if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
  const doc = parsed.data;
  const ids = doc.specs.map((s) => s.id);
  if (new Set(ids).size !== ids.length) throw new Error(`${file}: spec ids repeat`);
  for (const s of doc.specs) {
    for (const d of s.depends_on) {
      if (d === s.id) throw new Error(`${file}: spec ${s.id} depends on itself`);
      if (!ids.includes(d))
        throw new Error(`${file}: spec ${s.id} depends on ${d}, which is not a spec`);
    }
    if (s.operations && s.delivery !== "operation")
      throw new Error(`${file}: spec ${s.id} lists operations but is delivered by ${s.delivery}`);
  }
  const order = dependencyOrder(doc.specs);
  if (order.length !== doc.specs.length)
    throw new Error(`${file}: the specs' dependencies go in a circle`);
  return doc;
}

/** The specs of an epic that have no `goal`: a warning for the epic's author, never a refusal. */
export const specsWithoutGoal = (doc: EpicDoc): string[] =>
  doc.specs.filter((s) => s.goal === undefined).map((s) => s.id);

/** What a spec delivers in a person's words: its goal, or the epic's title when it has none. */
export const goalOf = (doc: EpicDoc, spec: EpicSpec): string =>
  (spec.goal ?? doc.title).trim().replace(/[.。]+$/, "");

/**
 * The specs in an order that respects their dependencies (a spec after what it depends on), the
 * document's own order otherwise. Shorter than the list when the dependencies go in a circle.
 */
export function dependencyOrder(specs: EpicSpec[]): EpicSpec[] {
  const out: EpicSpec[] = [];
  const left = [...specs];
  while (left.length > 0) {
    const i = left.findIndex((s) => s.depends_on.every((d) => out.some((o) => o.id === d)));
    if (i < 0) break;
    out.push(...left.splice(i, 1));
  }
  return out;
}

/**
 * What the epic's release creates, in the order it is followed: the operations of the specs
 * delivered by operation, in dependency order (code is deployed first, by the release itself).
 * Each is named by its spec and its place in the spec's list.
 */
export function releaseOperations(
  doc: EpicDoc,
): { work: string; spec: EpicSpec; operation: EpicOperation }[] {
  return dependencyOrder(doc.specs).flatMap((spec) =>
    (spec.operations ?? []).map((operation, i) => ({
      work: `${doc.id}-${spec.id}-${i + 1}`,
      spec,
      operation,
    })),
  );
}

/**
 * Whether an epic's merges go through an epic branch: with two or more specs, specs merge into it
 * at G2 and G3 merges it into the default branch; with one, the spec's G2 is the release.
 */
export const hasEpicBranch = (doc: EpicDoc): boolean => doc.specs.length > 1;

/** What this version runs of a document: the method it writes. Modes and deliveries are the plan's to judge. */
export function assertSupported(doc: EpicDoc): void {
  if (doc.method !== METHOD) throw new Error(`the epic is method ${doc.method}, not ${METHOD}`);
}
