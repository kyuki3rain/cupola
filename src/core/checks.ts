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
  const found = new Set<string>();
  for (const m of section.matchAll(/(?<![\w-])E\d+(?![\w-])/g)) found.add(m[0]);
  for (const id of ids)
    if (id.includes("-") && new RegExp(`(?<![\\w-])${escapeRegExp(id)}(?![\\w-])`).test(section))
      found.add(id);
  if (found.size > 0)
    problems.push(
      `it names internal IDs (${[...found].join(", ")}): a person reads it, so say what they are in plain words`,
    );
  return problems;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The files where a line the acceptance phase added (between `from` and `to`) is no longer in the file
 * at `head`: a blind test changed or removed after it was written. Lines are compared trimmed, so a
 * test moved or reindented still counts as kept, and lines added around it change nothing. Paths for
 * which `ignore` holds (the phases' own notes) are not looked at.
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
    const text = line.slice(1).trim();
    if (text === "") continue;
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
    const left = new Map<string, number>();
    for (const l of now.split("\n")) {
      const t = l.trim();
      left.set(t, (left.get(t) ?? 0) + 1);
    }
    for (const l of lines) {
      const n = left.get(l) ?? 0;
      if (n === 0) {
        changed.push(path);
        break;
      }
      left.set(l, n - 1);
    }
  }
  return changed.sort();
}

/** Of the changed acceptance test files, those the implementation note does not list under {@link ACCEPTANCE_CHANGED}. */
export function unlistedChanges(changed: string[], implNote: string | undefined): string[] {
  const listed = implNote === undefined ? undefined : sectionOf(implNote, ACCEPTANCE_CHANGED);
  return changed.filter((p) => listed === undefined || !listed.includes(p));
}
