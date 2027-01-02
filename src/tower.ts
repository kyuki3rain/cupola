/** 監視塔（.cupola/ のあるリポジトリ）と、そこから見るプロジェクトの置き場所。 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parse } from "yaml";
import { git, gitOk, Stop } from "./run.ts";

export interface Project {
  name: string;
  path: string;
  base: string;
  /** ワークツリーを作った直後に一度だけ動かす。 */
  setup?: string;
  /** テストを流し、報告を $CUPOLA_REPORT に書くコマンド。 */
  test?: string;
  /** テストのコマンドを待つ上限の秒数。書かなければ、`limitOf` が決める。 */
  timeout?: number;
  /** テストのほかに、プロジェクトの中で通す検査。 */
  check?: string;
  /** このプロジェクトを変える、ほかの道具の名前（bessemer など）。Cupola は見て流すだけで、エピックの対象にしない。 */
  by?: string;
  /** PR の置き場所。書かなければ、監視塔と同じ。 */
  pulls?: string;
}
export interface Tower {
  /** 元のチェックアウト。 */
  root: string;
  /** 今いるチェックアウト。エピックのワークツリーの中なら、そのワークツリー。 */
  here: string;
  /** コミットしないものの置き場所。 */
  store: string;
  base: string;
  /** ケースの置き場所。local、github、または約束に合うコマンド（shared/adapters.md）。 */
  cases: string;
  /** PR の置き場所。local は、PR を作らずに手元で直接マージする。 */
  pulls: string;
  projects: Project[];
}

export function findUp(from: string, what: string): string | undefined {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (existsSync(join(dir, what))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

export function openTower(cwd: string): Tower {
  const here = findUp(cwd, ".cupola/config.yaml");
  if (!here) throw new Stop("Cupola のあるリポジトリではありません。使い始めるには cupola init");
  const common = resolve(here, git(here, "rev-parse", "--git-common-dir"));
  const root = basename(common) === ".git" ? dirname(common) : here;
  const y = parse(readFileSync(join(here, ".cupola/config.yaml"), "utf8")) as {
    base?: string;
    cases?: string;
    pulls?: string;
    projects?: Record<string, Partial<Project> | null>;
  } | null;
  const base = y?.base ?? "main";
  const projects = Object.entries(y?.projects ?? {}).map(([name, p]) => {
    if (!/^[\w-]+$/.test(name)) throw new Stop(`プロジェクトの名前は英数字とハイフンにしてください: ${name}`);
    if (p?.timeout !== undefined && !(Number(p.timeout) > 0 && Number(p.timeout) <= 86_400)) throw new Stop(`${name} の timeout は、秒数（長くても1日の 86400）にしてください（.cupola/config.yaml）`);
    const path = p?.path ?? ".";
    if (relative(here, resolve(here, path)).startsWith("..")) throw new Stop(`${name} が監視塔の外にあります（${path}）。git submodule add で監視塔の直下に置いてください（.cupola/config.yaml）`);
    return { base, ...p, name, path };
  });
  if (projects.length === 0) throw new Stop(".cupola/config.yaml の projects が空です");
  return { root, here, store: join(common, "cupola"), base, cases: y?.cases ?? "local", pulls: y?.pulls ?? "local", projects };
}

/** エピックの対象にできない訳。 */
export const notOurs = (p: Project) =>
  `${p.name} は ${p.by} で変えるプロジェクトです（.cupola/config.yaml の by）。エピックの対象にせず、${p.name} の側で先に変えて ${p.base} に入れてください`;

/** 監視塔に submodule で置いてあるか。 */
export const isSub = (t: Tower, p: Project) =>
  existsSync(join(t.root, ".gitmodules")) && git(t.root, "ls-files", "-s", "--", p.path).startsWith("160000 ");
/** プロジェクトの元の場所。 */
export function homeOf(t: Tower, p: Project): string {
  const home = resolve(t.root, p.path);
  if (!existsSync(home)) throw new Stop(`プロジェクト ${p.name} が見つかりません: ${home}`);
  // 取ってきていない submodule は空のフォルダで、中で git を打つと監視塔が答える。
  if (!existsSync(join(home, ".git")) && isSub(t, p)) throw new Stop(`プロジェクト ${p.name} の中身がまだありません。監視塔で git submodule update --init を打ってください`);
  return home;
}
/** 監視塔と同じリポジトリの中にあるか。 */
export const isOurs = (t: Tower, p: Project) =>
  resolve(homeOf(t, p), git(homeOf(t, p), "rev-parse", "--show-toplevel")) === git(t.root, "rev-parse", "--show-toplevel");

export const TREES = ".cupola/worktrees";
export const treeOf = (t: Tower, epic: string, kind: "epic" | "try") =>
  join(t.root, TREES, kind === "try" ? `${epic}-try` : epic);

/** モデルから見た、プロジェクトのファイルの頭。 */
export function prefixOf(t: Tower, p: Project): string {
  const at = relative(t.root, resolve(t.root, p.path));
  return at && `${at}/`;
}
/** そのチェックアウトの中での、プロジェクトの場所。 */
export function placeOf(t: Tower, tree: string, p: Project): string {
  const home = homeOf(t, p);
  return tree === t.root ? home : join(tree, prefixOf(t, p).slice(0, -1));
}
/** そのワークツリーに置いてあるか。 */
export const isThere = (t: Tower, tree: string, p: Project) =>
  isOurs(t, p) || existsSync(join(placeOf(t, tree, p), ".git"));
/** エピックの対象として開いてあるか。読むだけに置いたもの（`lay`）には、エピックの枝が無い。 */
export const isOpen = (t: Tower, tree: string, p: Project) =>
  isOurs(t, p) || (isThere(t, tree, p) && hasBranch(homeOf(t, p), branchOf(basename(tree))));

/** そのチェックアウトで読む、プロジェクトの場所。置いていなければ、元の場所。 */
export const seenAt = (t: Tower, tree: string, p: Project) => (tree === t.root || !isThere(t, tree, p) ? homeOf(t, p) : placeOf(t, tree, p));

/** 監視塔が指す、submodule の版。 */
export const pinned = (t: Tower, tree: string, p: Project) => git(tree, "rev-parse", `HEAD:${prefixOf(t, p).slice(0, -1)}`);
/** 対象でない submodule も、監視塔が指す版で読めるように置く。要件とモデルの検査は、つないだファイルが全部あるかを見るため。 */
export function lay(t: Tower, tree: string): void {
  if (!openEpics(t).includes(basename(tree))) return;
  for (const p of t.projects) {
    if (!isSub(t, p) || isOpen(t, tree, p)) continue;
    const [at, to] = [placeOf(t, tree, p), pinned(t, tree, p)];
    if (!isThere(t, tree, p)) addTree(t, homeOf(t, p), at, ["--detach", to]);
    else if (git(at, "rev-parse", "HEAD") !== to) git(at, "checkout", "-q", "--detach", to);
  }
}

/** submodule は、取ってきた直後は枝の無い所にいる。ベースブランチに乗せる。 */
export function settle(t: Tower, p: Project): void {
  const home = homeOf(t, p);
  if (!isSub(t, p) || git(home, "branch", "--show-current")) return;
  if (!gitOk(home, "merge-base", "--is-ancestor", "HEAD", p.base)) {
    if (!gitOk(home, "merge-base", "--is-ancestor", p.base, "HEAD")) throw new Stop(`${home} の ${p.base} と、監視塔が指す版が分かれています。どちらに合わせるか決め、${p.base} に切り替えてください`);
    git(home, "branch", "-f", p.base, "HEAD");
  }
  git(home, "switch", "-q", p.base);
}
export const subsOf = (t: Tower) => t.projects.filter((p) => isSub(t, p)).map((p) => prefixOf(t, p).slice(0, -1));
/** 監視塔の枝が指す、submodule の版を書き換える。変わったら true。 */
export function pin(t: Tower, tree: string, pins: { project: Project; to: string }[]): boolean {
  const subs = pins.filter((x) => isSub(t, x.project)).map((x) => ({ path: prefixOf(t, x.project).slice(0, -1), to: x.to }));
  for (const { path, to } of subs) git(tree, "update-index", "--cacheinfo", `160000,${to},${path}`);
  const moved = !gitOk(tree, "diff", "--cached", "--quiet", "--ignore-submodules=none");
  if (moved) git(tree, "commit", "-qm", "プロジェクトの版を進める");
  hidePins(t, tree);
  return moved;
}
/** 版を進めるのは `pin` だけなので、エピックの途中のずれは git に見せない。 */
export function hidePins(t: Tower, tree: string): void {
  const paths = subsOf(t);
  if (paths.length) git(tree, "update-index", "--skip-worktree", "--", ...paths);
}

export function addTree(t: Tower, repo: string, at: string, args: string[]): void {
  git(repo, "worktree", "prune");
  git(repo, "worktree", "add", ...args.slice(0, -1), at, args.at(-1)!);
}

export function epicsIn(tree: string): string[] {
  const dir = join(tree, ".cupola/epics");
  return existsSync(dir) ? readdirSync(dir).filter((f) => existsSync(join(dir, f, "epic.md"))).sort() : [];
}

/** 進んでいるエピック（ワークツリーのあるもの）。 */
export function openEpics(t: Tower): string[] {
  const dir = join(t.root, TREES);
  return existsSync(dir)
    ? readdirSync(dir).filter((f) => !f.endsWith("-try") && existsSync(join(dir, f, ".cupola/config.yaml"))).sort()
    : [];
}

/** 名前、番号、または今いる場所から、エピックを一つに決める。 */
export function whichEpic(t: Tower, told?: string): string {
  const open = openEpics(t);
  if (told) {
    const hit = open.filter((e) => e === told || e.startsWith(`${told}-`));
    if (hit.length === 1) return hit[0]!;
    throw new Stop(hit.length ? `どのエピックですか: ${hit.join("、")}` : `進んでいるエピックに ${told} はありません`);
  }
  const at = open.find((e) => t.here === treeOf(t, e, "epic") || t.here === treeOf(t, e, "try"));
  if (at) return at;
  if (open.length === 1) return open[0]!;
  throw new Stop(open.length ? `どのエピックか言ってください: ${open.join("、")}` : "進んでいるエピックがありません（全部のテストを流すなら cupola test --all）");
}

export const branchOf = (epic: string) => `epic/${epic}`;
export const hasBranch = (repo: string, name: string) => gitOk(repo, "rev-parse", "-q", "--verify", `refs/heads/${name}`);
/** 比べる相手。ベースブランチと分かれた所。もう入った枝なら、入る前に分かれた所。入った後も、同じ変更に見える。 */
export function forkOf(repo: string, base: string): string {
  const at = git(repo, "merge-base", base, "HEAD");
  // ベースブランチの本筋に無ければ、マージで入ったもの。本筋で最初にそれを含むコミットの、一つ前と比べる。
  const after = new Set(git(repo, "rev-list", "--ancestry-path", `${at}..${base}`).split("\n"));
  const via = git(repo, "rev-list", "--first-parent", `${at}..${base}`).split("\n").findLast((c) => c && after.has(c));
  return via && git(repo, "rev-parse", `${via}^1`) !== at ? git(repo, "merge-base", `${via}^1`, at) : at;
}
