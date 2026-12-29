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
      const done = solvedAt(t);
      return numbersIn(caseDir(t.root)).map(String).filter((id) => !done.has(id)).map((id) => ({ id, title: titleOf(readFileSync(fileOf(id)!, "utf8")) }));
    },
    read: (id) => {
      const file = fileOf(id);
      if (!file) throw new Refused(`ケース ${id} がありません`);
      const text = readFileSync(file, "utf8");
      return { id, title: titleOf(text), text, open: !solvedAt(t).has(id) };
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
/** 届いたエピックで解決したケース。手元のものは番号、ほかは住所。 */
export function solvedAt(t: Tower): Set<string> {
  const at = new Map<string, { id?: string; not?: boolean }>();
  for (const line of epicsAtBase(t).split("\n")) {
    const m = /:([^:]+epic\.md):- (ケース|解決)[:：]\s*(.*)$/.exec(line);
    if (!m) continue;
    const e = at.get(m[1]!) ?? {};
    at.set(m[1]!, e);
    // 住所の付いたケースは、手元のものではない。番号が同じでも別のケース。
    if (m[2] === "ケース") e.id = m[3]!.trim().split(/\s+/).at(-1);
    else e.not = m[3]!.trim() === "まだ";
  }
  return new Set([...at.values()].flatMap((e) => (e.id && !e.not ? [e.id] : [])));
}

// ---- PR

/** 一つのリポジトリの、PR の置き場所。 */
export interface Desk extends Pulls {
  /** 入ったかを比べる相手。手元だけで進めるなら手元の、そうでなければ origin のベースブランチ。 */
  onto: string;
  /** 相手のベースブランチを見に行く。手元のベースブランチは動かさない。 */
  fetch(): void;
  /** 手元のベースブランチも、相手に合わせる。 */
  sync(): void;
}

const ontoOf = ({ home, base, pulls }: Repo) => (pulls !== LOCAL && gitOk(home, "rev-parse", "-q", "--verify", `refs/remotes/origin/${base}`) ? `refs/remotes/origin/${base}` : `refs/heads/${base}`);

export function deskOf(t: Tower, repo: Repo): Desk {
  const { home, base, pulls } = repo;
  if (pulls === LOCAL) return localPulls(home, base);
  const there = pulls === "github" ? githubPulls(home) : commandPulls(pulls, t.root, home);
  const onto = `refs/remotes/origin/${base}`;
  const must = (what: string, ...args: string[]) => {
    const r = run("git", args, home);
    if (r.code !== 0) throw new Refused(`${what}（${home}）\n${(r.err || r.out).trim()}`);
  };
  // 枝を送るのと、入った後で手元に取ってくるのは git なので、どの置き場所でも同じ。
  const fetch = () => must("origin から取ってこられません", "fetch", "origin", `+refs/heads/${base}:${onto}`);
  const sync = () => {
    fetch();
    const ahead = git(home, "log", "--format=  %h %s", `${onto}..refs/heads/${base}`);
    if (ahead) throw new Refused(`手元の ${base} に、origin へ送っていないコミットがあります（${home}）。PR に混ざるので、先に送るか、別の枝に移してください\n${ahead}`);
    if (git(home, "rev-parse", base) === git(home, "rev-parse", onto)) return;
    if (git(home, "branch", "--show-current") === base) must(`手元の ${base} を新しくできません`, "merge", "--ff-only", onto);
    else must(`手元の ${base} を新しくできません`, "branch", "-f", "--no-track", base, onto);
  };
  return {
    onto,
    fetch,
    sync,
    read: there.read,
    open: (ask) => {
      must(`枝を送れません。origin の ${ask.branch} に手元に無いコミットがあるなら、取り込み、cupola test を通し、もう一度触ってもらってください。前に送った自分のコミットを書き直しただけなら、git push --force-with-lease で送り直してください`, "push", "origin", `${ask.head}:refs/heads/${ask.branch}`);
      return there.open(ask);
    },
    merge: there.merge,
  };
}

/** PR を作らず、手元のベースブランチに直接入れる。 */
function localPulls(home: string, base: string): Desk {
  const onto = `refs/heads/${base}`;
  const read = ({ branch }: { branch: string }) => ({ state: isWithin(home, onto, branch) ? ("merged" as const) : ("open" as const), head: git(home, "rev-parse", branch) });
  return {
    onto,
    fetch: () => {},
    sync: () => {},
    read,
    open: read,
    merge: ({ head, message }) => {
      const on = git(home, "branch", "--show-current");
      if (on !== base) throw new Refused(`${home} が ${base} ではなく ${on || "枝の無い所"} にいます`);
      const r = run("git", ["merge", "--no-ff", "-q", "-m", message, head], home);
      if (r.code === 0) return;
      run("git", ["merge", "--abort"], home);
      throw new Refused(`${home} の ${base} にマージできません\n${(r.err || r.out).trim()}`);
    },
  };
}

/** 枝の中身が、もう全部 `onto` にあるか。まとめて一つのコミットにして入れた時も分かる。 */
export function isWithin(home: string, onto: string, branch: string): boolean {
  if (gitOk(home, "merge-base", "--is-ancestor", branch, onto)) return true;
  const both = run("git", ["merge-tree", "--write-tree", onto, branch], home);
  return both.code === 0 && both.out.trim() === git(home, "rev-parse", `${onto}^{tree}`);
}
/** 手元の git だけで見て、もう入っているか。 */
export const isIn = (repo: Repo, branch: string) => isWithin(repo.home, ontoOf(repo), branch);
/** エピックの文書がベースブランチにあるか。始めたばかりの枝と、入り終わった枝を見分ける。 */
export const hasLanded = (t: Tower, epic: string) =>
  gitOk(t.root, "cat-file", "-e", `${ontoOf({ home: t.root, at: t.root, base: t.base, pulls: t.pulls })}:.cupola/epics/${epic}/epic.md`);
