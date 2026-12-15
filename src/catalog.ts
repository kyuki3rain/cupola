import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Config, resolveComponents } from "./config.js";
import { parseFrontMatter } from "./frontmatter.js";

/** One behavior in the catalog. */
export interface Entry {
  id: string;
  statement: string;
  origin?: string | undefined;
  verified?: string | undefined;
  mark?: string | undefined;
  /** What in the area's model states it (src/model.ts). */
  model?: string | undefined;
  /** 1-based line of the entry's heading. */
  line: number;
}

export interface Area {
  /** Path relative to the repository root. */
  path: string;
  dir: string;
  area: string;
  component: string;
  summary: string;
  kind: unknown;
  method: unknown;
  /** Whether the file has the precise-layer marker; without it, no entry is read. */
  precise: boolean;
  entries: Entry[];
  retired: { id: string; line: number }[];
}

/** The catalog level of the whole system, in the hub; no component takes the name. */
export const SYSTEM = "system";

export const ENTRY_ID = /^[a-z0-9-]+\.[a-z0-9-]+$/;
const PRECISE = "<!-- precise layer -->";

/**
 * The behavior directories of a repository, one per component it holds:
 * `<paths.behavior>/<component>/`, and in the hub `<paths.behavior>/system/`
 * for the system level. Components in other repositories are
 * not here.
 */
export function behaviorDirs(
  config: Config,
  /** The repository the catalog is read in: the hub, or a component's. */
  repo: string = config.hub,
): { dir: string; components: string[] }[] {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const behavior = config.paths.behavior;
  const own = resolveComponents(config).filter((c) => same(c.repo, repo));
  return [...(same(repo, config.hub) ? [SYSTEM] : []), ...own.map((c) => c.name)].map((name) => ({
    dir: `${behavior}/${name}`,
    components: [name],
  }));
}

const RETIRED = /^-\s+`([a-z0-9-]+\.[a-z0-9-]+)`\s*(?:→|->|—|\(|$)/;
const FIELD = /^-\s+(origin|verified|mark|model):\s*(.*)$/;

/**
 * Parses an area file. After the precise-layer marker, an entry
 * is a heading whose first token is an ID; it runs to the next heading. Its
 * statement is its first paragraph, and its fields are unindented `- key:`
 * bullets. Retired IDs are `` - `<id>` → … `` bullets outside entries. Fenced
 * code is skipped, and headings themselves are never parsed.
 */
export function parseArea(path: string, dir: string, raw: string): Area {
  const text = raw.replace(/\r\n?/g, "\n");
  const { data, body } = parseFrontMatter(text, path);
  const offset = text.slice(0, text.length - body.length).split("\n").length - 1;
  const lines = body.split("\n");
  const start = lines.findIndex((l) => l.trim() === PRECISE);
  const entries: Entry[] = [];
  const retired: Area["retired"] = [];
  let current: Entry | undefined;
  let statementOpen = false;
  let fence: string | undefined;
  for (let i = start + 1; start >= 0 && i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fenceMark = /^(```+|~~~+)/.exec(line.trim())?.[1];
    if (fence !== undefined || fenceMark) {
      if (fence === undefined) fence = fenceMark;
      else if (fenceMark?.startsWith(fence)) fence = undefined;
      if (current && statementOpen) current.statement = `${current.statement}\n${line}`.trim();
      continue;
    }
    const heading = /^#{1,6}\s+(\S+)/.exec(line);
    if (heading) {
      const id = heading[1] ?? "";
      current = ENTRY_ID.test(id) ? { id, statement: "", line: offset + i + 1 } : undefined;
      if (current) entries.push(current);
      statementOpen = current !== undefined;
      continue;
    }
    if (!current) {
      const r = RETIRED.exec(line);
      if (r) retired.push({ id: r[1] ?? "", line: offset + i + 1 });
      continue;
    }
    const field = FIELD.exec(line);
    if (field) {
      statementOpen = false;
      current[field[1] as "origin" | "verified" | "mark" | "model"] = (field[2] ?? "").trim();
    } else if (line.trim() === "") {
      if (current.statement !== "") statementOpen = false;
    } else if (statementOpen) {
      current.statement =
        current.statement === "" ? line.trim() : `${current.statement} ${line.trim()}`;
    }
  }
  return {
    path,
    dir,
    area: String(data.area ?? ""),
    component: String(data.component ?? ""),
    summary: String(data.summary ?? ""),
    kind: data.kind,
    method: data.method,
    precise: start >= 0,
    entries,
    retired,
  };
}

/** Every area file of the repository. */
export async function loadCatalog(
  root: string,
  config: Config,
  repo: string = config.hub,
): Promise<Area[]> {
  const areas: Area[] = [];
  for (const { dir } of behaviorDirs(config, repo)) {
    const full = join(root, dir);
    if (!existsSync(full)) continue;
    for (const file of (await readdir(full)).sort()) {
      if (!file.endsWith(".md") || file === "README.md") continue;
      const path = join(dir, file);
      areas.push(parseArea(path, dir, await readFile(join(root, path), "utf8")));
    }
  }
  return areas;
}

/** The generated index of one behavior directory. */
export function renderIndex(areas: Area[]): string {
  const rows = areas
    .slice()
    .sort((a, b) => a.area.localeCompare(b.area))
    .map(
      (a) => `| [${a.area}](${a.area}.md) | ${a.component} | ${a.summary.replaceAll("|", "\\|")} |`,
    );
  return `---
kind: behavior-index
method: 1
generated: cupola trace --index
---

# Behavior catalog

How the system behaves now. Read this index, then only the areas you need.

| Area | Component | What users do there |
|------|-----------|---------------------|
${rows.join("\n")}
`;
}
