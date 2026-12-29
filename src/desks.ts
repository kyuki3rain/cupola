/** ケースと PR の置き場所を、設定から決める。手元（local）の置き場所も、ここで約束に合わせる。 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Cases, commandCases, commandPulls, githubCases, githubPulls, type Pulls, Refused } from "./adapters.ts";
import type { Repo } from "./epic.ts";
import { titleOf } from "./formats.ts";
import { git, gitOk, run } from "./run.ts";
import { openEpics, type Tower, treeOf } from "./tower.ts";

export const LOCAL = "local";

// ---- ケース

export const casesOf = (t: Tower): Cases =>
  t.cases === LOCAL ? localCases(t) : t.cases === "github" ? githubCases(t.root) : commandCases(t.cases, t.root);

export const caseDir = (tree: string) => join(tree, ".cupola/cases");
const numbersIn = (dir: string) =>
  existsSync(dir) ? readdirSync(dir).flatMap((f) => (/^\d+\.md$/.test(f) ? [Number.parseInt(f)] : [])).sort((a, b) => a - b) : [];

/** 手元のファイル（.cupola/cases/）。閉じる印は書かず、届いたエピックから分かる。 */
export function localCases(t: Tower): Cases {
  const trees = () => [t.root, ...openEpics(t).map((e) => treeOf(t, e, "epic"))];
  const fileOf = (id: string) => trees().map((tree) => join(caseDir(tree), `${id}.md`)).find(existsSync);
  return {
    list: () => {
      const done = solved(t);
      return numbersIn(caseDir(t.root)).map(String).filter((id) => !done.has(id)).map((id) => ({ id, title: titleOf(readFileSync(fileOf(id)!, "utf8")) }));
    },
    read: (id) => {
      const file = fileOf(id);
      if (!file) throw new Refused(`ケース ${id} がありません`);
      const text = readFileSync(file, "utf8");
      return { id, title: titleOf(text), text, open: !solved(t).has(id) };
    },
    add: (text) => {
      const names = [...git(t.root, "branch", "--format=%(refname:short)", "--list", "epic/*").matchAll(/^epic\/(\d+)-/gm), ...epicsAtBase(t).matchAll(/epics\/(\d+)-/g)].map((m) => Number(m[1]));
      const id = String(Math.max(0, ...trees().flatMap((tree) => numbersIn(caseDir(tree))), ...names) + 1);
      mkdirSync(caseDir(t.root), { recursive: true });
      writeFileSync(join(caseDir(t.root), `${id}.md`), `${text.trim()}\n`);
      return { id, title: titleOf(text) };
    },
    close: () => {},
  };
}

/** ベースブランチにあるエピックの、ケースと解決の行。`<枝>:<ファイル>:<行>`。 */
const epicsAtBase = (t: Tower) => run("git", ["grep", "-E", "^- (ケース|解決)[:：]", t.base, "--", ".cupola/epics/*/epic.md"], t.root).out;
/** 届いたエピックで解決した、手元のケース。 */
function solved(t: Tower): Set<string> {
  const at = new Map<string, { id?: string; not?: boolean }>();
  for (const line of epicsAtBase(t).split("\n")) {
    const m = /:([^:]+epic\.md):- (ケース|解決)[:：]\s*(.*)$/.exec(line);
    if (!m) continue;
    const e = at.get(m[1]!) ?? {};
    at.set(m[1]!, e);
    // 住所の付いたケースは、手元のものではない。番号が同じでも別のケース。
    if (m[2] === "ケース") e.id = /^\d+$/.test(m[3]!.trim()) ? m[3]!.trim() : undefined;
    else e.not = m[3]!.trim() === "まだ";
  }
  return new Set([...at.values()].flatMap((e) => (e.id && !e.not ? [e.id] : [])));
}

// ---- PR

/** 置き場所と、手元のベースブランチを合わせる所。 */
export type Desk = Pulls & { sync(): void };

export function deskOf({ home, base, pulls }: Repo): Desk {
  if (pulls === LOCAL) return localPulls(home, base);
  const there = pulls === "github" ? githubPulls(home) : commandPulls(pulls, home);
  // 枝を送るのと、入った後で手元に取ってくるのは git なので、どの置き場所でも同じ。
  const sync = () => {
    git(home, "fetch", "-q", "origin", base);
    if (git(home, "branch", "--show-current") !== base) git(home, "fetch", "-q", "origin", `${base}:${base}`);
    else if (!gitOk(home, "merge", "-q", "--ff-only", "FETCH_HEAD")) throw new Refused(`${home} の ${base} が、origin の ${base} と分かれています。先に手で合わせてください`);
  };
  return {
    sync,
    read: there.read,
    open: (ask) => {
      git(home, "push", "-q", "origin", `${ask.branch}:${ask.branch}`);
      return there.open(ask);
    },
    merge: (ask) => {
      there.merge(ask);
      sync();
    },
  };
}

/** PR を作らず、手元のベースブランチに直接入れる。 */
function localPulls(home: string, base: string): Desk {
  const read = (branch: string) => ({ state: isWithin(home, base, branch) ? ("merged" as const) : ("open" as const), head: git(home, "rev-parse", branch) });
  return {
    sync: () => {},
    read,
    open: ({ branch }) => read(branch),
    merge: ({ branch, message }) => void git(home, "merge", "--no-ff", "-q", "-m", message, branch),
  };
}

/** 枝の中身が、もう全部ベースブランチにあるか。まとめて一つのコミットにして入れた時も分かる。 */
export function isWithin(home: string, base: string, branch: string): boolean {
  if (gitOk(home, "merge-base", "--is-ancestor", branch, base)) return true;
  const both = run("git", ["merge-tree", "--write-tree", base, branch], home);
  return both.code === 0 && both.out.trim() === git(home, "rev-parse", `${base}^{tree}`);
}
/** エピックの文書がベースブランチにあるか。始めたばかりの枝と、入り終わった枝を見分ける。 */
export const hasLanded = (t: Tower, epic: string) => gitOk(t.root, "cat-file", "-e", `${t.base}:.cupola/epics/${epic}/epic.md`);
