/**
 * 要件（AEL）とモデル（Quint）の管理と検証は、Quintael に任せる。
 * いつもの使い方のまま呼ぶだけで、Cupola のための呼び方は作らない。Cupola を外しても、同じコマンドで同じ結果になる。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { binary } from "./ael.ts";
import { run, Stop } from "./run.ts";

const CONFIG = ".quintael/config.yml";
/** そのリポジトリに入れたものがあれば、それを使う。無ければ、Cupola に付いてくるもの。 */
export function command(root: string, args: string[]): [string, string[]] {
  const own = join(root, "node_modules/quintael/dist/cli.js");
  return [process.execPath, [existsSync(own) ? own : fileURLToPath(import.meta.resolve("quintael/dist/cli.js")), ...args]];
}

/** AEL、設定、スキルを置く。前からあるものは変えない。 */
export function setUp(root: string): string[] {
  const at = join(root, CONFIG);
  const fresh = !existsSync(at);
  const r = run(...command(root, ["init", ...(fresh ? ["--language", "ja"] : [])]), root);
  if (r.code !== 0) throw new Stop(`quintael init が失敗しました\n${(r.out + r.err).trim()}`);
  // Cupola は、要件も人の言葉で書く。
  if (fresh) writeFileSync(at, readFileSync(at, "utf8").replace(/^ael-language: en/m, "ael-language: ja"));
  return r.out.trim().split("\n");
}

/** そのチェックアウトを `quintael check` か `quintael pin` で見る。ワークツリーに AEL は無いので、場所を教える。 */
export function quintael(root: string, tree: string, ...args: string[]): { ok: boolean; out: string } {
  if (!existsSync(join(tree, CONFIG))) return { ok: false, out: `Quintael の設定（${CONFIG}）がありません。監視塔で cupola init を打ち、出来たものをコミットしてください（エピックの途中なら、それを取り込む）` };
  const r = run(...command(root, args), tree, { QUINTAEL_AEL: binary() });
  return { ok: r.code === 0, out: (r.out + r.err).trim() };
}
