import { parseArea } from "../catalog.js";
import { git } from "../git.js";

/**
 * Whether a branch must check catalog entries again before it is merged (docs/model.md, "Gates": a
 * catalog entry is checked again before it is merged). The catalog is not locked, so two works can
 * change behavior and its entries at once, and git merges what they wrote without a conflict even
 * when one records behavior the other changed. When the base moved and either side changed entries
 * since they parted, the base is taken in and the entries' tests are run again on the result.
 */

export interface EntryChange {
  id: string;
  /** How the entry is verified, as its side last wrote it (`test`, `manual: …`, `none`, …). */
  verified?: string;
  change: "added" | "changed" | "retired";
}

export interface CatalogOverlap {
  /** Entries the branch changed since it parted from its base. */
  ours: EntryChange[];
  /** Entries the base changed since then: what taking it in brings. */
  theirs: EntryChange[];
}

async function succeeds(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

type Seen = Map<string, { text: string; verified?: string | undefined }>;

/** Every entry of the catalog folders under `dir` at `ref`, by ID, with what it says. */
async function entriesAt(cwd: string, ref: string, dir: string): Promise<Seen> {
  const out: Seen = new Map();
  const files = (await git(cwd, ["ls-tree", "-r", "--name-only", ref, "--", dir]).catch(() => ""))
    .split("\n")
    .filter((f) => f.endsWith(".md") && !f.endsWith("/README.md"));
  for (const path of files) {
    const raw = await git(cwd, ["show", `${ref}:${path}`]).catch(() => undefined);
    if (raw === undefined) continue;
    let area: ReturnType<typeof parseArea>;
    try {
      area = parseArea(path, dir, raw);
    } catch {
      continue;
    }
    // An entry that names its area's model changes when the model does: what it promises is there.
    const model = await git(cwd, ["show", `${ref}:${path.replace(/\.md$/, ".qnt")}`]).catch(
      () => "",
    );
    for (const e of area.entries)
      out.set(e.id, {
        text: [
          e.statement,
          e.origin ?? "",
          e.verified ?? "",
          e.mark ?? "",
          e.model ?? "",
          e.model && !e.model.startsWith("none") ? model : "",
        ].join("\n"),
        verified: e.verified,
      });
  }
  return out;
}

/** The entries that differ between two commits: added, changed in what they say, or gone. */
export async function entriesChanged(
  cwd: string,
  dir: string,
  from: string,
  to: string,
): Promise<EntryChange[]> {
  const [before, after] = [await entriesAt(cwd, from, dir), await entriesAt(cwd, to, dir)];
  const out: EntryChange[] = [];
  const v = (verified: string | undefined) => (verified ? { verified } : {});
  for (const [id, now] of after) {
    const was = before.get(id);
    if (!was) out.push({ id, ...v(now.verified), change: "added" });
    else if (was.text !== now.text) out.push({ id, ...v(now.verified), change: "changed" });
  }
  for (const [id, was] of before)
    if (!after.has(id)) out.push({ id, ...v(was.verified), change: "retired" });
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * What each side changed in the catalog since `head` parted from `base`, when `base` has commits
 * `head` lacks and either side changed an entry; otherwise nothing (no re-check is needed for it).
 */
export async function catalogOverlap(
  cwd: string,
  dir: string,
  head: string,
  base: string,
): Promise<CatalogOverlap | undefined> {
  if (!(await succeeds(cwd, ["rev-parse", "-q", "--verify", `${base}^{commit}`]))) return undefined;
  if (!(await succeeds(cwd, ["rev-parse", "-q", "--verify", `${head}^{commit}`]))) return undefined;
  if (await succeeds(cwd, ["merge-base", "--is-ancestor", base, head])) return undefined;
  const parted = await git(cwd, ["merge-base", head, base]).catch(() => "");
  if (!parted) return undefined;
  const ours = await entriesChanged(cwd, dir, parted, head);
  const theirs = await entriesChanged(cwd, dir, parted, base);
  return ours.length === 0 && theirs.length === 0 ? undefined : { ours, theirs };
}

const listed = (changes: EntryChange[]): string =>
  changes.length === 0
    ? "none"
    : changes
        .map((c) => `${c.id} (${c.change}${c.verified ? `, verified: ${c.verified}` : ""})`)
        .join(", ");

/** What a redo for the catalog says: the entries each side changed, and what to do with them. */
export function overlapNote(o: CatalogOverlap): string {
  const both = o.ours.filter((c) => o.theirs.some((t) => t.id === c.id)).map((c) => c.id);
  return [
    `Catalog entries changed on this branch: ${listed(o.ours)}. Changed on the base that came in: ${listed(o.theirs)}.`,
    ...(both.length > 0 ? [`Changed on both sides: ${both.join(", ")}.`] : []),
    "Run the tests of every entry listed, and of any entry whose behavior the other side's code may change (an entry checked by hand is checked again; one with no test is read against the code). An entry that no longer holds is resolved as behavior, not as text: a catalog corrects its draft to the code; a change that supersedes an entry retires it and adds the new one; when both sides are right and differ, the phase is blocked for a person to decide.",
  ].join(" ");
}
