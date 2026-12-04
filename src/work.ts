import { join } from "node:path";
import { type Config, resolveComponents } from "./config.js";
import { parseFrontMatter } from "./frontmatter.js";
import type { WorkKind } from "./method/v1.js";
import type { Card } from "./record.js";
import { readBlock } from "./spec.js";
import type { Tree } from "./tree.js";

/**
 * A work item's own document: a fix, fix spec, or catalog spec under
 * `.cupola/specs/`, or a full spec's `spec.json`.
 */
export interface SpecDocument {
  kind: WorkKind;
  id: string;
  component: string;
  epic: string | null;
  /** Path relative to the repository root. */
  path: string;
}

const DOC_KINDS = new Set(["fix", "fix-spec", "catalog"]);

export class WorkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkError";
  }
}

/** No document for the work item exists in the tree that was searched. */
export class MissingWorkError extends WorkError {
  constructor(message: string) {
    super(message);
    this.name = "MissingWorkError";
  }
}

const WORK_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isWorkId(id: unknown): id is string {
  return typeof id === "string" && WORK_ID.test(id);
}

/** Work ids are kebab-case names; anything else could leave `.cupola/`. */
export function assertWorkId(id: string): void {
  if (!isWorkId(id)) throw new WorkError(`${JSON.stringify(id)} is not a work id (kebab-case)`);
}

/**
 * Finds the document of a work item in this repository: a full spec's
 * `spec.json` with Cupola's block, or the document of a fix, fix spec, or
 * catalog spec in `.cupola/specs/`.
 */
export async function findSpecDocument(
  tree: Tree,
  config: Config,
  id: string,
  /** The repository the tree is of, when known: the document's component must be one of its. */
  repo?: string,
): Promise<SpecDocument> {
  assertWorkId(id);
  const components = resolveComponents(config);
  const specJson = `.kiro/specs/${id}/spec.json`;
  const raw = await tree.read(specJson);
  const block = raw === undefined ? undefined : readBlock(specJson, raw);
  if (block) {
    if (!components.some((c) => c.name === block.component)) {
      throw new WorkError(`${specJson}: component ${block.component} is not configured`);
    }
    // A follow-up spec of the same component is `-2`, `-3`, ….
    if (
      id !== `${block.epic}-${block.component}` &&
      !id.startsWith(`${block.epic}-${block.component}-`)
    ) {
      throw new WorkError(
        `${specJson}: a spec of ${block.epic} in ${block.component} is named ${block.epic}-${block.component}, not ${id}`,
      );
    }
    return { kind: "spec", id, component: block.component, epic: block.epic, path: specJson };
  }
  const path = specDocPath(id);
  const text = await tree.read(path);
  if (text !== undefined) {
    const { data } = parseFrontMatter(text);
    if (typeof data.kind !== "string" || !DOC_KINDS.has(data.kind)) {
      throw new WorkError(`${path}: kind must be fix, fix-spec, or catalog`);
    }
    if (data.id !== id) throw new WorkError(`${path}: id is ${String(data.id)}, expected ${id}`);
    const named = components.find((c) => c.name === data.component);
    if (!named)
      throw new WorkError(`${path}: component ${String(data.component)} is not configured`);
    if (repo && named.repo.toLowerCase() !== repo.toLowerCase())
      throw new WorkError(`${path}: component ${named.name} is in ${named.repo}, not ${repo}`);
    if (data.epic !== undefined && data.epic !== null && !isWorkId(data.epic))
      throw new WorkError(
        `${path}: epic ${JSON.stringify(data.epic)} is not a work id (kebab-case)`,
      );
    return {
      kind: data.kind as SpecDocument["kind"],
      id,
      component: named.name,
      epic: typeof data.epic === "string" ? data.epic : null,
      path,
    };
  }
  throw new MissingWorkError(
    `no work item ${id}: no ${path}, and no ${specJson} with a cupola block`,
  );
}

/** The document of a fix, fix spec, or catalog spec, at the repository's root. */
export function specDocPath(id: string): string {
  return `.cupola/specs/${id}.md`;
}

export function runDir(id: string): string {
  assertWorkId(id);
  return join(".cupola", "runs", id);
}

/** Reads the cards of a work item's progress record. */
export async function readCards(tree: Tree, id: string): Promise<Card[]> {
  return readCardsIn(tree, join(runDir(id), "cards"));
}

/** Reads the cards of a directory: a progress record's, or an epic's. */
export async function readCardsIn(tree: Tree, dir: string): Promise<Card[]> {
  const cards: Card[] = [];
  for (const file of (await tree.list(dir)).filter((f) => f.endsWith(".md"))) {
    const where = join(dir, file);
    const { data } = parseFrontMatter((await tree.read(where)) ?? "");
    if (data.kind !== "card" || typeof data.card !== "number") {
      throw new WorkError(`${where}: not a card`);
    }
    const type = String(data.type ?? "");
    if (type === "no-go") {
      // Answered once it says where to go back: written so by a gate that read the No-Go, or by
      // cupola-decide when the No-Go had no content and the card asked its giver.
      const redo = str(data.redo);
      const effect = redo === undefined ? null : redo === "revision" ? "revise-epic" : "continue";
      cards.push({
        card: data.card,
        type,
        file,
        effect,
        answered: effect !== null,
        redo,
        take: str(data.take),
        ask: asked(data.ask),
      });
      continue;
    }
    const answer = str(data.answer);
    let effect: string | null = null;
    if (answer === "other") effect = "continue";
    else if (answer !== undefined) {
      const options = (data.options ?? {}) as Record<string, unknown>;
      const chosen = options[answer];
      if (typeof chosen !== "string")
        throw new WorkError(`${where}: answer ${answer} is not one of the options`);
      effect = chosen;
    }
    const offers = Object.values((data.options ?? {}) as Record<string, unknown>).map(String);
    cards.push({
      card: data.card,
      type,
      file,
      effect,
      answered: effect !== null,
      offers,
      case: type === "stop-fix" ? str(data.case) : undefined,
      recommended: str(data.recommended),
      ask: asked(data.ask),
    });
  }
  return cards.sort((a, b) => a.card - b.card);
}

/** A card's `ask:`: a list, or one value (commas separate several); free text, kept as written. */
function asked(value: unknown): string[] {
  const all = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  return all
    .flatMap((v) => String(v ?? "").split(","))
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

function str(value: unknown): string | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  return String(value);
}

/**
 * Whether a checkout's branch is one a work item runs on: its own branch, or,
 * for an epic with two or more specs, its epic branch (where its own record
 * lives).
 */
export function runsOn(branch: string, id: string): boolean {
  return branch === workBranchName(id) || branch === `epic/${id}`;
}

/** What every work item's branch starts with. */
export const WORK_BRANCH_PREFIX = "cupola/";

/** The branch a work item runs on; an internal convention of Cupola. */
export function workBranchName(id: string): string {
  assertWorkId(id);
  return `${WORK_BRANCH_PREFIX}${id}`;
}
