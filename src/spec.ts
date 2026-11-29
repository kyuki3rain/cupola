import { z } from "zod";
import { type Epic, EpicFront, parseEpic } from "./epic.js";
import { METHOD } from "./method/v1.js";

/**
 * A full-mode spec: the spec engine's documents under
 * `.kiro/specs/<epic>-<component>/`, whose `spec.json` carries Cupola's
 * namespaced block.
 */

export const CupolaBlock = z.strictObject({
  method: z.int().positive(),
  epic: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be a work id (kebab-case)"),
  component: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be kebab-case"),
  /** Each implemented contract, with the epic revision it implements. */
  contracts: z.record(z.string().regex(/^C\d+$/), z.int().positive()),
  /** The epic's revision this spec has taken in (the highest `R#`, 1 without one). */
  revision: z.int().positive().optional(),
});
export type CupolaBlock = z.infer<typeof CupolaBlock>;

export class SpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpecError";
  }
}

/** The branch an epic with two or more specs integrates on. */
export function epicBranchName(epic: string): string {
  return `epic/${epic}`;
}

/** The spec's name: the epic's and its component's. */
export function specName(epic: string, component: string): string {
  return `${epic}-${component}`;
}

/**
 * The names of an epic's specs, in the order of its `specs`: a
 * follow-up spec of the same component, added by a revision, is `-2`, `-3`, ….
 */
export function specNamesOf(
  epic: string,
  specs: { component: string }[],
): { name: string; component: string }[] {
  const seen = new Map<string, number>();
  return specs.map(({ component }) => {
    const n = (seen.get(component) ?? 0) + 1;
    seen.set(component, n);
    return {
      name: n === 1 ? specName(epic, component) : `${specName(epic, component)}-${n}`,
      component,
    };
  });
}

/** A revision of a running epic. */
export interface Revision {
  /** The number of `R<n>`. */
  n: number;
  changed: string[];
  /** The card that asked for it, `<spec>#<n>`, when one did. */
  from: string | undefined;
  /** Each component's plan: continue, redesign, follow-up, or drop. */
  plans: Map<string, string>;
}

export function revisionsOf(epic: Epic): Revision[] {
  return epic.entries
    .filter((e) => e.type === "R")
    .map((e) => {
      const plans = new Map<string, string>();
      let changed: string[] = [];
      let from: string | undefined;
      for (const f of e.fields) {
        if (f.key === "changed") changed = f.value.split(/[,\s]+/).filter(Boolean);
        else if (f.key === "from") from = /card\s+(\S+#\d+)/.exec(f.value)?.[1];
        else if (f.key !== "removed") plans.set(f.key, f.value.trim().split(/\s/)[0] ?? "");
      }
      return { n: Number(e.id.slice(1)), changed, from, plans };
    })
    .sort((a, b) => a.n - b.n);
}

/** The epic's revision: its highest `R#`, 1 without one. */
export function currentRevision(epic: Epic): number {
  return Math.max(1, ...revisionsOf(epic).map((r) => r.n));
}

/** The epic's front matter, or an error naming the file. */
export function epicFront(path: string, raw: string): { front: EpicFront; epic: Epic } {
  const epic = parseEpic(raw);
  const front = EpicFront.safeParse(epic.front);
  if (!front.success) {
    throw new SpecError(`${path}: its front matter is not an epic's (cupola check says why)`);
  }
  return { front: front.data, epic };
}

/** The contracts an epic gives a component, with their revisions. */
export function contractsOf(epic: Epic, component: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of epic.entries) {
    if (e.type !== "C") continue;
    const owner = e.title.split(/\s+[—–-]\s+/)[0]?.trim();
    if (owner !== component) continue;
    const rev = Number(e.fields.find((f) => f.key === "rev")?.value);
    out[e.id] = Number.isInteger(rev) && rev > 0 ? rev : 1;
  }
  return out;
}

/** The block a new spec of `component` in `epic` starts with. */
export function newBlock(epicId: string, epic: Epic, component: string): CupolaBlock {
  return {
    method: METHOD,
    epic: epicId,
    component,
    contracts: contractsOf(epic, component),
    revision: currentRevision(epic),
  };
}

/** Reads the Cupola block of a spec.json; undefined for a plain cc-sdd spec. */
export function readBlock(path: string, raw: string): CupolaBlock | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new SpecError(`${path}: not valid JSON: ${(error as Error).message}`);
  }
  const block = (json as { cupola?: unknown } | null)?.cupola;
  if (block === undefined) return undefined;
  const parsed = CupolaBlock.safeParse(block);
  if (!parsed.success) {
    const why = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new SpecError(`${path}: its cupola block is invalid: ${why}`);
  }
  return parsed.data;
}

/**
 * A new spec.json from the engine's `init.json`: the spec's name, the time,
 * the language, and Cupola's block.
 */
export function initSpecJson(
  template: string,
  spec: string,
  language: string,
  now: string,
  block: CupolaBlock,
): string {
  const filled = template
    .replaceAll("{{FEATURE_NAME}}", spec)
    .replaceAll("{{TIMESTAMP}}", now)
    .replace(/("language"\s*:\s*)"[^"]*"/, `$1${JSON.stringify(language)}`);
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(filled);
  } catch (error) {
    throw new SpecError(`the engine's init.json is not valid JSON: ${(error as Error).message}`);
  }
  return `${JSON.stringify({ ...json, language, cupola: block }, null, 2)}\n`;
}

/**
 * Puts the block back when the engine's skills rewrote spec.json without it
 * or changed it. Returns the new text, or undefined when the
 * block is intact. The method and the contract revisions the spec was created
 * with are kept; only a block lost whole takes `expected`'s.
 */
export function reassertBlock(
  path: string,
  raw: string,
  expected: CupolaBlock,
): string | undefined {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new SpecError(`${path}: not valid JSON: ${(error as Error).message}`);
  }
  const parsed = CupolaBlock.safeParse(json.cupola);
  // Work in flight keeps its method; only a block lost whole takes the expected one.
  const block: CupolaBlock = parsed.success
    ? {
        ...expected,
        method: parsed.data.method,
        contracts: parsed.data.contracts,
        revision: parsed.data.revision ?? expected.revision,
      }
    : expected;
  // The contracts are kept as they were, so only the identifying fields can differ.
  if (
    parsed.success &&
    parsed.data.epic === block.epic &&
    parsed.data.component === block.component
  ) {
    return undefined;
  }
  return `${JSON.stringify({ ...json, cupola: block }, null, 2)}\n`;
}
