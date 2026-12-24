import { stringify } from "yaml";
import { t } from "../say.ts";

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
    throw new Error(
      t(
        `A short name is lowercase letters, digits and hyphens (such as todo-filter): ${short}`,
        `短い名前は英小文字・数字・ハイフンで（例: todo-filter）: ${short}`,
      ),
    );
  return { id: `${caseNumber}-${short}`, case: caseNumber };
}

export function parseEpicId(id: string): EpicRef | undefined {
  const m = /^(\d+)-([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(id);
  return m?.[1] ? { id, case: Number(m[1]) } : undefined;
}

/** Empty until the use cases are agreed on; then the behavior and the implementation. It is merged. */
export const branchOf = (e: EpicRef) => `epic/${e.id}`;
/** Where the use cases are agreed on by touching a rough prototype; thrown away, never merged. */
export const prototypeOf = (e: EpicRef) => `prototype/${e.id}`;
/** Where what the product does today is written down before the epic changes it, by a merge of its own. */
export const captureOf = (e: EpicRef) => `capture/${e.id}`;
/** The epic either of its two branches belongs to. */
export const epicOfBranch = (branch: string | undefined): EpicRef | undefined =>
  parseEpicId(/^(?:epic|prototype)\/(.+)$/.exec(branch ?? "")?.[1] ?? "");
export const folderOf = (e: EpicRef) => `${EPICS}/${e.id}`;
export const epicFile = (e: EpicRef) => `${folderOf(e)}/epic.md`;
export const briefFile = (e: EpicRef) => `${folderOf(e)}/brief.md`;
export const scenariosFile = (e: EpicRef) => `${folderOf(e)}/scenarios.md`;
/** The record of what people said and what was done about it, one file an event. */
export const logDir = (e: EpicRef) => `${folderOf(e)}/log`;

/** epic.md: the case it came from, word for word. */
export function renderEpic(e: EpicRef, caseText: string): string {
  const quoted = caseText
    .split("\n")
    .map((l) => (l === "" ? ">" : `> ${l}`))
    .join("\n");
  return [
    `---\n${stringify({ epic: e.id, case: e.case }).trimEnd()}\n---`,
    t(`# Epic ${e.id}`, `# エピック ${e.id}`),
    t("## Case", "## ケース"),
    quoted,
    "",
  ].join("\n\n");
}

/** The person's words back out of epic.md. */
export const caseIn = (epicMd: string) =>
  epicMd
    .split("\n")
    .filter((l) => l.startsWith(">"))
    .map((l) => l.replace(/^> ?/, ""))
    .join("\n");

/**
 * Marks where brief.md says what the AI decided, whatever language its heading is in: the one thing
 * Cupola looks for in what the AI writes.
 */
export const DECIDED = "<!-- cupola:decided -->";
export const hasDecided = (brief: string) => brief.split("\n").some((l) => l.trim() === DECIDED);
