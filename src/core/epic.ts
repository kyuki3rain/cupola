import { stringify } from "yaml";

export const EPICS = ".cupola/epics";
export const WORKTREES = ".cupola/worktrees";

export interface EpicRef {
  /** `<case>-<short name>`. */
  id: string;
  case: number;
}

const SHORT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function epicOf(caseNumber: number, short: string): EpicRef {
  if (!SHORT.test(short))
    throw new Error(`短い名前は英小文字・数字・ハイフンで（例: todo-filter）: ${short}`);
  return { id: `${caseNumber}-${short}`, case: caseNumber };
}

export function parseEpicId(id: string): EpicRef | undefined {
  const m = /^(\d+)-([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(id);
  return m?.[1] ? { id, case: Number(m[1]) } : undefined;
}

/** Empty until the agreement; then the agreed documents and the implementation. It is merged. */
export const branchOf = (e: EpicRef) => `epic/${e.id}`;
/** Where the epic is written and reviewed by touching it; thrown away, never merged. */
export const prototypeOf = (e: EpicRef) => `prototype/${e.id}`;
/** The epic either of its two branches belongs to. */
export const epicOfBranch = (branch: string | undefined): EpicRef | undefined =>
  parseEpicId(/^(?:epic|prototype)\/(.+)$/.exec(branch ?? "")?.[1] ?? "");
export const folderOf = (e: EpicRef) => `${EPICS}/${e.id}`;
export const epicFile = (e: EpicRef) => `${folderOf(e)}/epic.md`;
export const briefFile = (e: EpicRef) => `${folderOf(e)}/brief.md`;
export const scenariosFile = (e: EpicRef) => `${folderOf(e)}/scenarios.md`;
export const reviewsDir = (e: EpicRef) => `${folderOf(e)}/reviews`;

/** epic.md: the case it came from, word for word. */
export function renderEpic(e: EpicRef, caseText: string): string {
  const quoted = caseText
    .split("\n")
    .map((l) => (l === "" ? ">" : `> ${l}`))
    .join("\n");
  return [
    `---\n${stringify({ epic: e.id, case: e.case }).trimEnd()}\n---`,
    `# エピック ${e.id}`,
    "## ケース",
    quoted,
    "",
  ].join("\n\n");
}

export const BRIEF_HEADINGS = [
  "AI が決めた所",
  "シナリオで通らない振る舞い",
  "レビューコメントの振り分け",
];

/** Where the brief says why documents were changed after they were agreed on. */
export const AFTER_AGREEMENT = "合意のあとに直した所";

/** What the brief says under one heading. */
export function briefSection(brief: string, heading: string): string {
  const lines = brief.split("\n");
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^##?\s/.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

/** The headings brief.md lacks; the AI writes the brief, Cupola only checks its shape. */
export function missingBriefHeadings(brief: string): string[] {
  return BRIEF_HEADINGS.filter((h) => !new RegExp(`^##\\s+${h}\\s*$`, "m").test(brief));
}
