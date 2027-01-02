/** 決まりや言葉が、どこにあるかを探す。推論はせず、値と名前で拾う。 */
import { spawnSync } from "node:child_process";
import { command } from "./quintael.ts";
import { binary, codeOf, type Decision, EMPTY, type Model, readModel, type Rule, type Viewed } from "./ael.ts";
import { seenIn } from "./epic.ts";
import { linesOf } from "./formats.ts";
import { run } from "./run.ts";
import { lay, openEpics, openTower, type Tower, treeOf } from "./tower.ts";

export interface Hit {
  file: string;
  line: number;
  text: string;
  /** どの手がかりで当たったか。 */
  clue: string;
}
/** 探す形と、人に見せる名前。 */
export type Clue = [pattern: string, name: string];

export const isDoc = (f: string) => /\.(md|mdx|txt|rst|adoc)$/i.test(f);
export const isTest = (f: string) => /(^|\/)(tests?|spec|specs|scenarios|features|__tests__)\/|[._-](test|spec|steps)\.|(^|\/)test_/.test(f);

/** 部品を読み込むだけの行と、コメント。 */
export const isImport = (h: Hit) => /^(import|export .* from|from|use|require|package|#|\/\/|\/?\*)/.test(h.text);

/** 5000 を、5,000 や 5_000 とも当てる。 */
const numberClue = (n: string): Clue => [`(^|[^0-9._,])${n.replace(/\B(?=(\d{3})+$)/g, "[_,]?")}([^0-9]|$)`, n];
const escape = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordClue = (w: string): Clue => (/^[\d,_]+$/.test(w) ? numberClue(w.replace(/[,_]/g, "")) : [escape(w), w]);

/** 決まりの文とシナリオから、コードに書かれていそうなもの。3桁以上の数と、id の書き方違い。 */
export function cluesOf(id: string, texts: string[]): Clue[] {
  const numbers = texts.join("\n").replace(/(\d),(?=\d{3})/g, "$1").match(/\d{3,}/g) ?? [];
  return [[id.replace(/_/g, "[_-]?"), id], ...[...new Set(numbers)].map(numberClue)];
}

/** 同じことをしていそうな、コードのひとかたまり。 */
export interface Like {
  file: string;
  from: number;
  to: number;
  names: string[];
  lines: number[];
}
const SPAN = 30;
/** 決まりを使う場所と同じ名前が、近くに固まって出てくる所。珍しい名前ほど重く数える。 */
function likesOf(dir: string, bodies: string[], loose: (hits: Hit[]) => Hit[]): Like[] {
  const sets = bodies.map((b) => new Set(b.match(/[A-Za-z_][A-Za-z0-9_]{4,}/g) ?? []));
  const names = [...new Set(sets.flatMap((s) => [...s]))].filter((n) => sets.length < 2 || sets.filter((s) => s.has(n)).length >= 2);
  if (names.length === 0) return [];
  const hits = loose(search(dir, names.map((n) => [n, n]))).filter((h) => !isDoc(h.file) && !isTest(h.file) && !isImport(h));
  const inLine = (h: Hit) => names.filter((n) => new RegExp(`(^|\\W)${n}(\\W|$)`).test(h.text));
  const at = hits.map((h) => ({ file: h.file, line: h.line, names: inLine(h) })).filter((h) => h.names.length);
  const often = new Map(names.map((n) => [n, at.filter((h) => h.names.includes(n)).length]));
  const weight = (n: string) => (often.get(n) ? 1 / often.get(n)! : 0);
  const total = names.reduce((sum, n) => sum + weight(n), 0);
  const spans = at.map((h) => {
    const near = at.filter((o) => o.file === h.file && o.line >= h.line && o.line < h.line + SPAN);
    const found = [...new Set(near.flatMap((o) => o.names))].sort((a, b) => weight(b) - weight(a));
    return { file: h.file, from: h.line, to: near.at(-1)!.line, names: found, lines: near.map((o) => o.line), score: found.reduce((sum, n) => sum + weight(n), 0) };
  });
  const kept: (typeof spans)[number][] = [];
  for (const s of spans.sort((a, b) => b.score - a.score || a.lines.length - b.lines.length))
    if (s.names.length >= 3 && s.score >= total / 8 && !kept.some((k) => k.file === s.file && k.from <= s.to && s.from <= k.to)) kept.push(s);
  return kept.slice(0, 5);
}

const SKIP = [".cupola", ".ael", ".claude", ".agents", ".quintael", "*.lock", "*-lock.*", "go.sum"];
/** git grep なので、git が見ているファイル（と、まだ足していないファイル）だけを探す。 */
export function search(dir: string, clues: Clue[]): Hit[] {
  if (clues.length === 0) return [];
  const r = run(
    "git",
    ["grep", "-nIiE", "--untracked", ...clues.flatMap(([p]) => ["-e", p]), "--", ".", ...SKIP.flatMap((s) => [`:(exclude,glob)**/${s}`, `:(exclude,glob)**/${s}/**`])],
    dir,
  );
  const tests = clues.map(([p, name]) => [new RegExp(p, "i"), name] as const);
  return r.out.split("\n").flatMap((l) => {
    const m = /^(.+?):(\d+):(.*)$/.exec(l);
    if (!m) return [];
    const clue = tests.find(([re]) => re.test(m[3]!))?.[1] ?? "";
    return [{ file: m[1]!, line: Number(m[2]), text: m[3]!.trim().slice(0, 100), clue }];
  });
}

/** 決まりに触れていそうなのに、どの場所にもひも付いていない所。 */
export function looseOf(s: Viewed, model: Model, rules: Rule[], more: Clue[] = []): { hits: Hit[]; likes: Like[] } {
  const placesOf = (id: string) => model.places.filter((p) => p.rules.includes(id)).map((p) => p.id);
  const { found } = codeOf(s, [...new Set(rules.flatMap((r) => placesOf(r.id)))]);
  const loose = (hits: Hit[]) => hits.filter((h) => !found.some((l) => l.file === h.file && h.line >= l.from && h.line <= l.to));
  const clues = rules.flatMap((r) => cluesOf(r.id, [r.text, ...model.scenarios.filter((s) => s.keeps.includes(r.id)).flatMap(linesOf)]));
  const sets = new Map(rules.map((r) => placesOf(r.id)).map((ids) => [ids.join(" "), ids]));
  const likes = [...sets.values()].flatMap((ids) => likesOf(s.dir, codeOf(s, ids).bodies, loose));
  return {
    hits: loose(search(s.dir, [...more, ...clues])),
    likes: likes.filter((l, i) => likes.findIndex((o) => o.file === l.file && o.from <= l.to && l.from <= o.to) === i),
  };
}

const MOST = 40;
/** 元のチェックアウトで聞かれても、進んでいるエピックが一つなら、その中身で答える。 */
function working(tower: Tower): { t: Tower; open: string[] } {
  const open = tower.here === tower.root ? openEpics(tower) : [];
  return { open, t: open.length === 1 ? openTower(treeOf(tower, open[0]!, "epic")) : tower };
}
/** モデルとコードを並べた所で、ael をそのまま動かす。ファイルの道は、監視塔の一番上から。 */
export function aelHere(tower: Tower, args: string[]): number {
  const { t } = working(tower);
  const seen = seenIn(t, t.here, EMPTY);
  return spawnSync(binary(), args, { cwd: seen[0]!.view(), stdio: "inherit", env: { ...process.env, AEL_NO_DAEMON: "1" } }).status ?? 1;
}
/** 今のモデルで、quintael をそのまま動かす。 */
export function quintaelHere(tower: Tower, args: string[]): number {
  const { t } = working(tower);
  lay(t, t.here);
  const [node, all] = command(t.root, args);
  return spawnSync(node, all, { cwd: t.here, stdio: "inherit", env: { ...process.env, QUINTAEL_AEL: binary() } }).status ?? 1;
}
export function where(tower: Tower, words: string[]): string[] {
  const { t, open } = working(tower);
  const m = readModel(t.here);
  const ids = words.filter((w) => m.rules.some((r) => r.id === w));
  const more = words.filter((w) => !ids.includes(w)).map(wordClue);
  const out: string[] = [];
  if (open.length === 1) out.push(`（エピック ${open[0]} の中身です）`);
  if (open.length > 1) out.push(`（${tower.base} の中身です。エピックの中身は、それぞれのワークツリーで: ${open.join("、")}）`);
  const decided = (d: Decision) => `決定 [${d.by ?? "?"}] ${d.id}: ${d.statement}${d.words ? ` 「${d.words}」` : ""}`;
  for (const d of m.decisions.filter((d) => words.includes(d.id))) out.push(`${decided(d)}（決まり: ${d.rules.join("、")}）`);
  const ruled = (r: Rule) => `決まり ${r.id}${r.owner ? `（${r.owner}）` : ""}: ${r.text.split("\n").slice(1).join(" ")}`;
  for (const id of ids) {
    out.push(ruled(m.rules.find((r) => r.id === id)!));
    for (const s of m.scenarios.filter((s) => s.keeps.includes(id))) out.push(`  シナリオ ${s.id === s.title ? s.id : `${s.id}: ${s.title}`}`);
    for (const d of m.decisions.filter((d) => d.rules.includes(id))) out.push(`  ${decided(d)}`);
  }
  for (const r of m.rules.filter((r) => !ids.includes(r.id) && words.some((w) => r.text.includes(w)))) out.push(ruled(r));
  for (const c of m.contracts.filter((c) => words.includes(c.id) || c.rules.some((r) => ids.includes(r)) || words.some((w) => c.text.includes(w))))
    out.push(`約束 ${c.id}: ${c.text.split("\n").slice(1).join(" ")}（受け持つ: ${[...c.gives, ...c.outside.gives].join("、") || "なし"}、使う: ${[...c.uses, ...c.outside.uses].join("、") || "なし"}）`);
  const seen = seenIn(t, t.here, m);
  for (const s of seen) {
    const here = s.now.places.filter((p) => p.rules.some((r) => ids.includes(r)));
    const { found, lost } = codeOf(s, here.map((p) => p.id));
    for (const l of found) out.push(`  場所 ${s.project.name} の ${l.place}（${l.file}:${l.from}-${l.to}）`);
    for (const l of lost) out.push(`  場所 ${s.project.name} の ${l} のコードが見つかりません`);
    for (const p of here) if (p.anchors.length === 0) out.push(`  場所 ${s.project.name} の ${p.id}（コードにつながっていません）`);
    const order = (h: Hit) => (isDoc(h.file) ? 2 : isTest(h.file) ? 1 : 0);
    const { hits, likes } = looseOf(s, s.now, s.now.rules.filter((r) => ids.includes(r.id)), more);
    hits.sort((a, b) => order(a) - order(b));
    if (likes.length) out.push(`${s.project.name}: 場所と似たことをしていそうな所`);
    for (const l of likes) out.push(`  ${l.file}:${l.from}-${l.to}（${l.names.slice(0, 6).join("、")}）`);
    if (hits.length) out.push(`${s.project.name}: ${ids.length ? "ひも付いていない所" : "当たった所"}（${hits.length}）`);
    for (const h of hits.slice(0, MOST)) out.push(`  ${h.file}:${h.line} [${h.clue}]  ${h.text}`);
    if (hits.length > MOST) out.push(`  ほか ${hits.length - MOST} 件。もっと珍しい言葉にすると減ります`);
  }
  return out.some((l) => !l.startsWith("（")) ? out : [...out, "見つかりません"];
}
