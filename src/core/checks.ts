import { git } from "../git.js";
import { sectionOf } from "./sections.js";

/**
 * Checks `run record` makes of a finished phase's work, so that rules the skills state in words also
 * hold when an agent forgets them (docs/model.md, "Checks on recorded work"). Each is cheap: it reads
 * a file or a diff in the spec's worktree.
 */

/** The heading of the part of the implementation note that lists acceptance tests changed on purpose. */
export const ACCEPTANCE_CHANGED = "Acceptance tests changed";

/**
 * What is wrong with a note's `## How to try` section, as the gate would show it to a person: missing,
 * no step to copy, an exit code read with a shell trick, or an internal ID. Empty when nothing is.
 * `ids` are the epic's and specs' ids; one without a hyphen reads as a plain word and is not looked for.
 */
export function howToTryProblems(note: string | undefined, ids: string[]): string[] {
  const section = note === undefined ? undefined : sectionOf(note, "How to try");
  if (section === undefined) return ["it has no `## How to try` section, or the section is empty"];
  const problems: string[] = [];
  if (!/`[^`\n]+`/.test(section) && !/^\s*(```|~~~)/m.test(section))
    problems.push("it has no command to copy (in backticks)");
  if (/\$\?/.test(section))
    problems.push("it reads an exit code with `$?`: say in words what the command ends with");
  // Code is what a person copies: a file or command named after the work is fine there, so only the
  // prose is looked at for IDs.
  const found = internalIds(section, ids);
  if (found.length > 0)
    problems.push(
      `it names internal IDs (${found.join(", ")}): a person reads it, so say what they are in plain words`,
    );
  return problems;
}

/** The internal IDs the prose of `text` names (code is what a person copies, so it is left out). */
function internalIds(text: string, ids: string[]): string[] {
  const prose = text.replace(/^\s*(```|~~~)[\s\S]*?^\s*\1/gm, "").replace(/`[^`\n]+`/g, "");
  const found = new Set<string>();
  for (const m of prose.matchAll(/(?<![\w-])E\d+(?![\w-])/g)) found.add(m[0]);
  for (const id of ids)
    if (id.includes("-") && new RegExp(`(?<![\\w-])${escapeRegExp(id)}(?![\\w-])`).test(prose))
      found.add(id);
  return [...found];
}

/** The line that ends a note's part for the person judging; what follows is for the AI. */
const PRECISE = /^[ \t]*<!--\s*precise layer\s*-->[ \t]*$/im;

/**
 * What is wrong with the part of a spec's note written for the person who judges it (the gate shows
 * it first): missing, empty, or naming internal IDs. Empty when nothing is.
 */
export function judgeLayerProblems(note: string | undefined, ids: string[]): string[] {
  const marker = note === undefined ? null : PRECISE.exec(note);
  if (!note || !marker)
    return [
      "it has no part for the person judging: start the note with it, in the configured language, and end it with a line `<!-- precise layer -->`",
    ];
  const layer = note
    .slice(0, marker.index)
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  if (layer === "")
    return ["its part for the person judging (before `<!-- precise layer -->`) is empty"];
  const found = internalIds(layer, ids);
  return found.length > 0
    ? [
        `its part for the person judging names internal IDs (${found.join(", ")}): say what they are in plain words`,
      ]
    : [];
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The files where a line the acceptance phase added (between `from` and `to`) is no longer in the file
 * at `head`: a blind test changed or removed after it was written (see {@link linesGone}). Paths
 * for which `ignore` holds (the phases' own notes) are not looked at.
 */
export async function acceptanceChanges(
  tree: string,
  range: { from: string; to: string },
  head: string,
  ignore: (path: string) => boolean,
): Promise<string[]> {
  const diff = await git(tree, ["diff", "--unified=0", "--no-renames", range.from, range.to]);
  const added = new Map<string, string[]>();
  let file: string | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line === "+++ /dev/null" ? undefined : line.slice(6);
      if (file !== undefined && ignore(file)) file = undefined;
      continue;
    }
    if (file === undefined || !line.startsWith("+")) continue;
    const text = line.slice(1);
    if (text.trim() === "") continue;
    added.set(file, [...(added.get(file) ?? []), text]);
  }
  const changed: string[] = [];
  for (const [path, lines] of added) {
    let now: string;
    try {
      now = await git(tree, ["show", `${head}:${path}`]);
    } catch {
      changed.push(path);
      continue;
    }
    if (linesGone(lines, now).length > 0) changed.push(path);
  }
  return changed.sort();
}

/**
 * The lines of a test that are no longer in the file's text `now`. What a formatter rewrites does not
 * count: each line is compared without whitespace, commas, semicolons and parentheses, with quotes made
 * one kind, against the whole file treated the same way, so a line wrapped, a trailing comma added or a
 * test reindented is kept, and lines added around it change nothing. Import lines are not compared (a
 * formatter merges and sorts them). A value changed or a line removed is gone.
 */
export function linesGone(lines: string[], now: string): string[] {
  const all = normal(now);
  return lines.filter((l) => {
    if (IMPORT.test(l)) return false;
    const n = normal(l);
    return n !== "" && !all.includes(n);
  });
}

const IMPORT =
  /^\s*(import\b|from\s+\S+\s+import\b|export\s.*\sfrom\s|(const|let|var)\s.*=\s*require\()/;
const normal = (s: string) => s.replace(/[\s,;()]/g, "").replace(/['`]/g, '"');

/** Of the changed acceptance test files, those the implementation note does not list under {@link ACCEPTANCE_CHANGED}. */
export function unlistedChanges(changed: string[], implNote: string | undefined): string[] {
  const listed = implNote === undefined ? undefined : sectionOf(implNote, ACCEPTANCE_CHANGED);
  return changed.filter((p) => listed === undefined || !listed.includes(p));
}

/**
 * The paths `git status --porcelain` lists. Its first line may have lost its leading space (the
 * output is trimmed), so the status letters are taken off by their shape, not by a fixed width.
 */
export function dirtyPaths(porcelain: string): string[] {
  return porcelain
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => l.replace(/^[ MTADRCU?!]{1,2} /, "").replace(/^.* -> /, ""));
}
