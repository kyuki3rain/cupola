import { parseFrontMatter } from "../frontmatter.js";
import { METHOD } from "./events.js";

/**
 * A case's document (templates/core/case.md): front matter, a "Need", and "Solved when" with
 * ID-led criteria. The CLI reads the front matter and the criteria, nothing else; the rest is
 * prose for the person who judges.
 */
export interface CaseCriterion {
  id: string;
  text: string;
}

export interface CaseDoc {
  id: string;
  title: string;
  method: number;
  criteria: CaseCriterion[];
}

/** Kebab-case with at least one letter, so that an id is never taken for an issue number. */
const CASE_ID = /^(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CRITERION = /^[-*]\s+(C\d+)\s+(\S.*)$/;

export class CaseDocError extends Error {}

function read(body: string): { found: CaseCriterion[]; hasNeed: boolean; hasSolved: boolean } {
  const found: CaseCriterion[] = [];
  let section = "";
  let hasNeed = false;
  let hasSolved = false;
  let inComment = false;
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim();
    // Guidance comments hold example entries; they are not the case's.
    if (inComment || t.startsWith("<!--")) {
      inComment = !t.includes("-->");
      continue;
    }
    if (t.startsWith("## ")) {
      section = t;
      hasNeed ||= t === "## Need";
      hasSolved ||= t === "## Solved when";
      continue;
    }
    const m = section === "## Solved when" ? CRITERION.exec(t) : null;
    if (m?.[1] && m[2]) found.push({ id: m[1], text: m[2].trim() });
  }
  return { found, hasNeed, hasSolved };
}

/** A case document that is finished: checked before anything is filed. */
export function parseCaseDoc(text: string): CaseDoc {
  const { data, body } = parseFrontMatter(text);
  const problems: string[] = [];
  if (data.kind !== "case") problems.push("front matter kind must be case");
  if (data.method !== METHOD) problems.push(`front matter method must be ${METHOD}`);
  const id = typeof data.id === "string" ? data.id : "";
  if (!CASE_ID.test(id)) problems.push(`id ${id || "(missing)"} is not a kebab-case name`);
  const title = typeof data.title === "string" ? data.title.trim() : "";
  if (title === "") problems.push("title is missing");
  if (text.includes("{{")) problems.push("template placeholders are left ({{…}})");
  const { found, hasNeed, hasSolved } = read(body);
  if (!hasNeed) problems.push('no "## Need" section');
  if (!hasSolved) problems.push('no "## Solved when" section');
  else if (found.length === 0)
    problems.push('"## Solved when" has no criteria (- C1 <an observable state>)');
  const seen = new Set<string>();
  for (const c of found) {
    if (seen.has(c.id)) problems.push(`criterion ${c.id} is given twice`);
    seen.add(c.id);
  }
  if (problems.length > 0) throw new CaseDocError(`not a case to file: ${problems.join("; ")}`);
  return { id, title, method: METHOD, criteria: found };
}

/** The criteria of a document already filed (not checked again: the tracker may hold an older one). */
export function criteriaOfText(text: string): CaseCriterion[] {
  return read(parseFrontMatter(text).body).found;
}
