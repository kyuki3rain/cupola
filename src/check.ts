import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { type Area, behaviorDirs, ENTRY_ID, renderIndex } from "./catalog.js";
import type { Config } from "./config.js";
import { firstLines, modelPath, parseModel, parseModelRef, quint } from "./model.js";
import type { Marker } from "./trace.js";

export interface Problem {
  file: string;
  line?: number;
  message: string;
  /** A warning is shown and does not fail the check; absent means an error. */
  severity?: "warning";
}

const VERIFIED = /^(acceptance|acceptance-check|test|e2e|none|manual: .+|untestable: .+)$/;
const MARK = /^(provisional|known-issue|deprecated) [a-z0-9-]+$/;

/** Problems in the catalog's own rules. */
export function checkCatalog(areas: Area[], config: Config, repo: string = config.hub): Problem[] {
  const problems: Problem[] = [];
  const allowed = new Map(behaviorDirs(config, repo).map((d) => [d.dir, d.components]));
  // Entry IDs carry the area, not the component: an area name is the repository's once.
  const firstOf = new Map<string, string>();
  for (const a of areas) {
    const first = firstOf.get(a.area);
    if (first === undefined) firstOf.set(a.area, a.path);
    else if (a.area !== "")
      problems.push({
        file: a.path,
        message: `area ${a.area} is also ${first}: name this one <component>-${a.area}`,
      });
  }
  for (const a of areas) {
    const p = (message: string, line?: number) =>
      problems.push({ file: a.path, ...(line ? { line } : {}), message });
    if (a.kind !== "behavior-area") p("front matter kind must be behavior-area");
    if (typeof a.method !== "number") p("front matter method must be a number");
    if (a.area !== basename(a.path, ".md"))
      p(`area is ${a.area || "missing"}, but the file is ${basename(a.path)}`);
    const here = allowed.get(a.dir) ?? [];
    if (!here.includes(a.component)) {
      p(
        `component is ${a.component || "(missing)"}, but areas in ${a.dir}/ belong to ${here.join(" or ")}`,
      );
    }
    if (!a.precise) p("no `<!-- precise layer -->` marker, so no entry is read");
    if (a.summary.trim() === "") p("summary is missing (it goes into the index)");
    const seen = new Set<string>();
    const retired = new Set(a.retired.map((r) => r.id));
    for (const e of a.entries) {
      if (!e.id.startsWith(`${a.area}.`))
        p(`${e.id} does not start with the area name ${a.area}.`, e.line);
      if (!ENTRY_ID.test(e.id)) p(`${e.id} is not <area>.<kebab-name>`, e.line);
      if (seen.has(e.id)) p(`${e.id} is used twice; the later one is renamed`, e.line);
      if (retired.has(e.id)) p(`${e.id} is retired and must not be used again`, e.line);
      seen.add(e.id);
      if (e.statement === "") p(`${e.id} has no statement`, e.line);
      if (!e.origin) p(`${e.id} has no origin`, e.line);
      if (!e.verified) p(`${e.id} has no verified`, e.line);
      else if (!VERIFIED.test(e.verified))
        p(`${e.id}: verified "${e.verified}" is not one of the allowed values`, e.line);
      if (!e.model)
        p(`${e.id} has no model (a name in ${a.area}.qnt, or none: <kind>: <why>)`, e.line);
      else {
        const ref = parseModelRef(e.model);
        if (typeof ref === "string") p(`${e.id}: ${ref}`, e.line);
      }
      if (e.mark && !MARK.test(e.mark))
        p(`${e.id}: mark "${e.mark}" must be provisional|known-issue|deprecated <case>`, e.line);
    }
  }
  return problems;
}

/**
 * Each area against its model: the model exists, holds one module, type-checks, and declares every
 * name an entry gives; a model with no area beside it is a stray.
 */
export async function checkModels(
  root: string,
  areas: Area[],
  config: Config,
  repo: string = config.hub,
): Promise<Problem[]> {
  const problems: Problem[] = [];
  for (const a of areas) {
    if (a.entries.length === 0) continue;
    const path = modelPath(a);
    if (!existsSync(join(root, path))) {
      problems.push({
        file: a.path,
        message: `${a.area} has no model: write ${path} (\`cupola template behavior-model\`)`,
      });
      continue;
    }
    const parsed = await parseModel(root, path);
    for (const error of parsed.errors) problems.push({ file: path, message: error });
    if (parsed.errors.length > 0) continue;
    const typed = await quint(root, ["typecheck", path]);
    if (typed.code !== 0)
      problems.push({ file: path, message: `does not type-check: ${firstLines(typed.out)}` });
    for (const e of a.entries) {
      const ref = e.model ? parseModelRef(e.model) : undefined;
      if (!ref || typeof ref === "string" || !("names" in ref)) continue;
      for (const name of ref.names)
        if (!parsed.names.has(name))
          problems.push({
            file: a.path,
            line: e.line,
            message: `${e.id}: model names ${name}, which ${a.area}.qnt does not declare`,
          });
    }
  }
  const read = new Set(areas.map((a) => modelPath(a)));
  for (const { dir } of behaviorDirs(config, repo)) {
    if (!existsSync(join(root, dir))) continue;
    for (const file of (await readdir(join(root, dir))).sort())
      if (file.endsWith(".qnt") && !read.has(`${dir}/${file}`))
        problems.push({
          file: `${dir}/${file}`,
          message: `no area ${basename(file, ".qnt")}.md beside it: a model belongs to an area`,
        });
  }
  return problems;
}

/** Markers naming catalog IDs that no area has. */
export function checkOrphans(orphans: Marker[]): Problem[] {
  return orphans.map((m) => ({
    file: m.file,
    line: m.line,
    message: `@req ${m.ref} names no catalog entry`,
  }));
}

/** Generated indexes that no longer match their areas. */
export async function checkIndexes(
  root: string,
  areas: Area[],
  config: Config,
  repo: string = config.hub,
): Promise<Problem[]> {
  const problems: Problem[] = [];
  for (const { dir } of behaviorDirs(config, repo)) {
    const own = areas.filter((a) => a.dir === dir);
    if (own.length === 0) continue;
    const path = join(dir, "README.md");
    const current = existsSync(join(root, path))
      ? (await readFile(join(root, path), "utf8")).replace(/\r\n?/g, "\n")
      : "";
    if (current !== renderIndex(own))
      problems.push({ file: path, message: "out of date; run `cupola trace --index`" });
  }
  return problems;
}

/** Template placeholders left in the catalog's areas. */
export async function checkPlaceholders(root: string, areas: Area[]): Promise<Problem[]> {
  const files = areas.map((a) => a.path);
  const problems: Problem[] = [];
  for (const file of files) {
    let fence = false;
    const lines = (await readFile(join(root, file), "utf8")).split(/\r?\n/);
    lines.forEach((l, i) => {
      if (/^\s*(```|~~~)/.test(l)) fence = !fence;
      // Fenced code may use braces of its own; inline code is where IDs go, so it is checked.
      if (!fence && l.includes("{{")) {
        problems.push({ file, line: i + 1, message: "template placeholder left ({{…}})" });
      }
    });
  }
  return problems;
}

/**
 * What the catalog directory holds that no component reads: an area directly
 * in it, or a directory for no component of this repository (a misspelled
 * name, or a component of another repository).
 */
export async function checkStrayCatalog(
  root: string,
  config: Config,
  repo: string = config.hub,
): Promise<Problem[]> {
  const base = config.paths.behavior;
  if (!existsSync(join(root, base))) return [];
  const known = new Set(behaviorDirs(config, repo).map((d) => basename(d.dir)));
  const problems: Problem[] = [];
  for (const e of await readdir(join(root, base), { withFileTypes: true })) {
    const file = `${base}/${e.name}`;
    if (e.isDirectory() && !known.has(e.name))
      problems.push({
        file,
        message: `no component of this repository is ${e.name}: its areas are not read`,
      });
    else if (e.isFile() && e.name.endsWith(".md"))
      problems.push({
        file,
        message: `areas go in ${base}/<component>/: this one is not read`,
      });
  }
  return problems;
}
