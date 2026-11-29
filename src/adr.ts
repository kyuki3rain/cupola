import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Problem } from "./check.js";
import { parseFrontMatter } from "./frontmatter.js";

/**
 * Decision records: `<paths.adr>/<id>.md`, by default `.cupola/adr/`. Their index is derived from
 * their front matter whenever it is read (`cupola adr list`), never stored.
 */

const Adr = z.strictObject({
  kind: z.literal("adr"),
  method: z.number().int(),
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "an imperative slug in kebab case"),
  date: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.date()]),
  summary: z.string().min(1),
  "applies-to": z.array(z.string()).min(1),
  from: z.string().min(1),
  supersedes: z.union([z.string(), z.array(z.string())]).optional(),
});
type Adr = Omit<z.infer<typeof Adr>, "date" | "supersedes"> & {
  date: string;
  supersedes: string[];
};

async function readAdrs(
  root: string,
  adrDir: string,
): Promise<{ adrs: Adr[]; problems: Problem[] }> {
  const dir = join(root, adrDir);
  const adrs: Adr[] = [];
  const problems: Problem[] = [];
  if (!existsSync(dir)) return { adrs, problems };
  for (const f of (await readdir(dir)).sort()) {
    if (!f.endsWith(".md") || f === "README.md" || f === "TEMPLATE.md") continue;
    const file = `${adrDir}/${f}`;
    const parsed = Adr.safeParse(parseFrontMatter(await readFile(join(dir, f), "utf8")).data);
    if (!parsed.success) {
      for (const i of parsed.error.issues)
        problems.push({
          file,
          message: `front matter ${i.path.join(".") || "(root)"}: ${i.message}`,
        });
      continue;
    }
    const date =
      parsed.data.date instanceof Date
        ? parsed.data.date.toISOString().slice(0, 10)
        : parsed.data.date;
    if (parsed.data.id !== f.slice(0, -3))
      problems.push({ file, message: `id is ${parsed.data.id}, but the file is ${f}` });
    const s = parsed.data.supersedes;
    adrs.push({
      ...parsed.data,
      date,
      supersedes: s === undefined ? [] : Array.isArray(s) ? s : [s],
    });
  }
  const ids = new Set(adrs.map((a) => a.id));
  for (const a of adrs) {
    for (const sup of a.supersedes)
      if (!ids.has(sup))
        problems.push({
          file: `${adrDir}/${a.id}.md`,
          message: `supersedes ${sup}, which does not exist`,
        });
  }
  return { adrs, problems };
}

/** An ADR as `cupola adr list` gives it: its front matter, and what supersedes it. */
export interface AdrEntry {
  id: string;
  date: string;
  "applies-to": string[];
  summary: string;
  file: string;
  supersededBy?: string;
}

/**
 * The index, derived from the records whenever it is read (never stored):
 * newest first. With `appliesTo`, only the ADRs whose `applies-to` holds one of
 * the values or a dotted child of it (`operations` matches `operations.lifetime`).
 */
export async function listAdrs(
  root: string,
  adrDir: string,
  appliesTo: string[] = [],
): Promise<{ adrs: AdrEntry[]; problems: Problem[] }> {
  const { adrs, problems } = await readAdrs(root, adrDir);
  const by = new Map(adrs.flatMap((a) => a.supersedes.map((sup) => [sup, a.id] as const)));
  const matches = (a: Adr) =>
    appliesTo.length === 0 ||
    a["applies-to"].some((x) => appliesTo.some((w) => x === w || x.startsWith(`${w}.`)));
  const entries = adrs
    .filter(matches)
    .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
    .map((a) => {
      const sup = by.get(a.id);
      return {
        id: a.id,
        date: a.date,
        "applies-to": a["applies-to"],
        summary: a.summary.replace(/\s+/g, " "),
        file: `${adrDir}/${a.id}.md`,
        ...(sup ? { supersededBy: sup } : {}),
      };
    });
  return { adrs: entries, problems };
}

/** The text form: current ADRs, then superseded ones. */
export function renderAdrList(adrs: AdrEntry[]): string {
  const current = adrs
    .filter((a) => !a.supersededBy)
    .map((a) => `${a.id} — ${a.date} — ${a["applies-to"].join(", ")} — ${a.summary}`);
  const superseded = adrs
    .filter((a) => a.supersededBy)
    .map((a) => `${a.id} — superseded by ${a.supersededBy}`);
  const lines = current.length > 0 ? current : ["No ADRs."];
  return superseded.length > 0
    ? [...lines, "", "Superseded:", ...superseded].join("\n")
    : lines.join("\n");
}

/** For `cupola check`: every ADR's front matter, its id, and what it supersedes. */
export async function checkAdrs(root: string, adrDir: string): Promise<Problem[]> {
  if (!existsSync(join(root, adrDir))) return [];
  return (await readAdrs(root, adrDir)).problems;
}
