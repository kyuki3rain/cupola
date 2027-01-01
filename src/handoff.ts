/**
 * プロジェクトの間で渡すデータ。渡す側のテストが、本当に出したデータを `$CUPOLA_SENT/<受ける側>/<シナリオの id>.<拡張子>` に書く。
 * 受ける側は、その写しを `handoffs/<渡す側>/` に持ち、テストの入力にする。Cupola は、二つが同じかだけを見る。中身の形は知らない。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** ファイルの名前と中身。 */
export type Sent = Map<string, Buffer>;
export const HANDOFFS = "handoffs";
export const inboxOf = (dir: string, from: string) => join(dir, HANDOFFS, from);

export function filesIn(dir: string): Sent {
  if (!existsSync(dir)) return new Map();
  const all = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  return new Map(all.map((f) => join(f.parentPath, f.name)).sort().map((f) => [f.slice(dir.length + 1), readFileSync(f)]));
}

/** 今の写しとの違い。`was` が無ければ新しく渡すもの、`is` が無ければもう渡していないもの。 */
export interface Gap {
  file: string;
  was?: Buffer;
  is?: Buffer;
}
export function compare(sent: Sent, inbox: Sent): Gap[] {
  return [...new Set([...sent.keys(), ...inbox.keys()])].sort().flatMap((file) => {
    const [is, was] = [sent.get(file), inbox.get(file)];
    return is && was && is.equals(was) ? [] : [{ file, ...(was ? { was } : {}), ...(is ? { is } : {}) }];
  });
}

/** 受ける側の写しを、今渡しているものに合わせる。 */
export function take(dir: string, from: string, gaps: Gap[]): void {
  for (const g of gaps) {
    const at = join(inboxOf(dir, from), g.file);
    if (!g.is) rmSync(at);
    else {
      mkdirSync(dirname(at), { recursive: true });
      writeFileSync(at, g.is);
    }
  }
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const flat = (v: Json, at = ""): [string, string][] =>
  v !== null && typeof v === "object" && Object.keys(v).length
    ? Object.entries(v).flatMap(([k, x]) => flat(x, Array.isArray(v) ? `${at}[${k}]` : at ? `${at}.${k}` : k))
    : [[at, JSON.stringify(v)]];
const parsed = (b: Buffer): Json | undefined => {
  try {
    return JSON.parse(b.toString()) as Json;
  } catch {
    return undefined;
  }
};
/** 違いを、同じ値の道が違うものごとに一行にまとめる。一つの原因で、全部のシナリオのデータが変わるため。 */
export function sayGaps(gaps: Gap[]): string[] {
  const same = Map.groupBy(gaps, (g) => (!g.was ? "+" : !g.is ? "-" : oddIn(g)?.map(([k]) => k).join("\0") || g.file));
  return [...same].map(([k, all]) => (k === "+" ? `新しく渡すもの ${all.map((g) => g.file).join("、")}` : k === "-" ? `もう渡さないもの ${all.map((g) => g.file).join("、")}` : `${sayGap(all[0]!)}${all.length > 1 ? `（同じ所が違うもの、ほか ${all.length - 1} 件）` : ""}`));
}
/** 受ける側の写しを変えて何かをし、元に戻す。 */
export async function borrow<T>(dir: string, from: string, gaps: Gap[], act: () => Promise<T>): Promise<T> {
  take(dir, from, gaps);
  try {
    return await act();
  } finally {
    take(dir, from, gaps.map(({ file, was, is }) => ({ file, ...(is ? { was: is } : {}), ...(was ? { is: was } : {}) })));
  }
}
/** そのシナリオの写しのファイル。 */
export const dataOf = (dir: string, id: string): string[] =>
  existsSync(join(dir, HANDOFFS)) ? readdirSync(join(dir, HANDOFFS)).flatMap((from) => [...filesIn(inboxOf(dir, from)).keys()].filter((f) => f.startsWith(`${id}.`)).map((f) => join(HANDOFFS, from, f))) : [];
/** JSON の、違う値の道と、前と今の値。JSON でなければ undefined。 */
function oddIn({ was, is }: Gap): [string, string, string][] | undefined {
  const [a, b] = [was && parsed(was), is && parsed(is)];
  if (a === undefined || b === undefined) return undefined;
  const [x, y] = [new Map(flat(a)), new Map(flat(b))];
  return [...new Set([...x.keys(), ...y.keys()])].filter((k) => x.get(k) !== y.get(k)).map((k) => [k, x.get(k) ?? "無し", y.get(k) ?? "無し"]);
}
/** 前からある値はそのままで、項目が増えただけか。 */
export const isMore = (was: Buffer, is: Buffer) => oddIn({ file: "", was, is })?.every(([, old]) => old === "無し") ?? false;
/** 何が違うかを一行で。JSON なら値の道で、ほかは最初に違う行で言う。 */
export function sayGap(g: Gap): string {
  if (!g.was) return `${g.file}: 新しく渡しています`;
  if (!g.is) return `${g.file}: もう渡していません`;
  const odd = oddIn(g);
  if (odd?.length === 0) return `${g.file}: 値は同じで、書き方だけが違います`;
  if (odd) return `${g.file}: ${odd.slice(0, 4).map(([k, was, is]) => `${k} が ${was} から ${is} に`).join("、")}${odd.length > 4 ? ` ほか ${odd.length - 4}` : ""}`;
  const [x, y] = [g.was.toString().split("\n"), g.is.toString().split("\n")];
  const i = y.findIndex((l, n) => l !== x[n]);
  const n = i < 0 ? y.length : i;
  return `${g.file}: ${n + 1}行目「${(x[n] ?? "").slice(0, 60)}」→「${(y[n] ?? "").slice(0, 60)}」`;
}
