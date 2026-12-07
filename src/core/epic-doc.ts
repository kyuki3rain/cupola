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

export const EpicSpec = z.strictObject({
  /** Names the spec inside its epic. */
  id: name,
  component: name,
  mode: z.enum(SPEC_MODES),
  delivery: z.enum(SPEC_DELIVERIES),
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
  const ids = parsed.data.specs.map((s) => s.id);
  if (new Set(ids).size !== ids.length) throw new Error(`${file}: spec ids repeat`);
  return parsed.data;
}

/**
 * What the first version runs: one light spec delivered by deploy. Kept apart
 * from the schema, so that the document format already holds what comes later
 * and this is the one place to lift.
 */
export function assertSupported(doc: EpicDoc): void {
  if (doc.method !== METHOD) throw new Error(`the epic is method ${doc.method}, not ${METHOD}`);
  if (doc.specs.length !== 1)
    throw new Error("an epic has exactly one spec for now; several specs are not built yet");
  const [spec] = doc.specs;
  if (spec?.mode !== "light")
    throw new Error(`spec ${spec?.id} is ${spec?.mode}: only light specs are built so far`);
  if (spec.delivery !== "deploy")
    throw new Error(
      `spec ${spec.id} is delivered by ${spec.delivery}: only deploy is built so far`,
    );
}
