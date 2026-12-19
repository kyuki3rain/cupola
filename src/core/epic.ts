import { stringify } from "yaml";
import { behaviorIdOf, entranceOf } from "./behavior.ts";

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

export const branchOf = (e: EpicRef) => `epic/${e.id}`;
export const folderOf = (e: EpicRef) => `${EPICS}/${e.id}`;
export const epicFile = (e: EpicRef) => `${folderOf(e)}/epic.md`;
export const briefFile = (e: EpicRef) => `${folderOf(e)}/brief.md`;
export const scenariosFile = (e: EpicRef) => `${folderOf(e)}/scenarios.md`;
export const reviewsDir = (e: EpicRef) => `${folderOf(e)}/reviews`;

/** The entrances whose behaviors a change touches: what the epic reserves. */
export function reservations(changedPaths: string[]): string[] {
  const ids = changedPaths.map(behaviorIdOf).filter((x): x is string => x !== undefined);
  return [...new Set(ids.map(entranceOf))].sort();
}

/** epic.md: the case it came from, word for word, and the entrances it reserves. */
export function renderEpic(e: EpicRef, caseText: string, entrances: string[]): string {
  const quoted = caseText
    .split("\n")
    .map((l) => (l === "" ? ">" : `> ${l}`))
    .join("\n");
  return [
    `---\n${stringify({ epic: e.id, case: e.case, reserves: entrances }).trimEnd()}\n---`,
    `# エピック ${e.id}`,
    "## ケース",
    quoted,
    "## 予約した入口",
    entrances.map((x) => `- ${x}`).join("\n"),
    "",
  ].join("\n\n");
}

export const BRIEF_HEADINGS = [
  "AI が決めた所",
  "シナリオで通らない振る舞い",
  "レビューコメントの振り分け",
];

/** The headings brief.md lacks; the AI writes the brief, Cupola only checks its shape. */
export function missingBriefHeadings(brief: string): string[] {
  return BRIEF_HEADINGS.filter((h) => !new RegExp(`^##\\s+${h}\\s*$`, "m").test(brief));
}
