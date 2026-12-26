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
/** 何が違うかを一行で。JSON なら値の道で、ほかは最初に違う行で言う。 */
export function sayGap(g: Gap): string {
  if (!g.was) return `${g.file}: 新しく渡しています`;
  if (!g.is) return `${g.file}: もう渡していません`;
  const [a, b] = [parsed(g.was), parsed(g.is)];
  if (a !== undefined && b !== undefined) {
    const [was, is] = [new Map(flat(a)), new Map(flat(b))];
    const odd = [...new Set([...was.keys(), ...is.keys()])].filter((k) => was.get(k) !== is.get(k));
    if (odd.length) return `${g.file}: ${odd.slice(0, 4).map((k) => `${k} が ${was.get(k) ?? "無し"} から ${is.get(k) ?? "無し"} に`).join("、")}${odd.length > 4 ? ` ほか ${odd.length - 4}` : ""}`;
    return `${g.file}: 値は同じで、書き方だけが違います`;
  }
  const [x, y] = [g.was.toString().split("\n"), g.is.toString().split("\n")];
  const i = y.findIndex((l, n) => l !== x[n]);
  const n = i < 0 ? y.length : i;
  return `${g.file}: ${n + 1}行目「${(x[n] ?? "").slice(0, 60)}」→「${(y[n] ?? "").slice(0, 60)}」`;
}
