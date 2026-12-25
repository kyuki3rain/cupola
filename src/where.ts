/** 決まりや言葉が、どこにあるかを探す。推論はせず、値と名前で拾う。 */
import { existsSync } from "node:fs";
import { EMPTY, linesOf, type Model, readModel } from "./ael.ts";
import { featuresIn } from "./features.ts";
import { run } from "./run.ts";
import { placeOf, isOpen, type Project, type Tower } from "./tower.ts";

export interface Hit {
  file: string;
  line: number;
  text: string;
}
interface Seen {
  project: Project;
  dir: string;
  model: Model;
}

function all(t: Tower): Seen[] {
  return t.projects.map((project) => {
    const dir = placeOf(t, t.here !== t.root && !isOpen(t, t.here, project) ? t.root : t.here, project);
    return { project, dir, model: existsSync(dir) ? readModel(dir) : EMPTY };
  });
}

/** 決まりの文とシナリオから、コードに書かれていそうなもの。3桁以上の数と、id の書き方違い。 */
export function cluesOf(id: string, texts: string[]): string[] {
  const numbers = texts.join("\n").replace(/(\d),(?=\d{3})/g, "$1").match(/\d{3,}/g) ?? [];
  return [...new Set([id.replace(/_/g, "[_-]?"), ...numbers.map((n) => numberPattern(n))])];
}
/** 5000 を、5,000 や 5_000 とも当てる。 */
const numberPattern = (n: string) => `(^|[^0-9._,])${n.replace(/\B(?=(\d{3})+$)/g, "[_,]?")}([^0-9]|$)`;

const SKIP = [".cupola", ".ael", ".claude", ".quintael", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "*.lock", "go.sum"];
/** git grep なので、git が見ているファイル（と、まだ足していないファイル）だけを探す。 */
export function search(dir: string, patterns: string[]): Hit[] {
  const r = run(
    "git",
    ["grep", "-nIiE", "--untracked", ...patterns.flatMap((p) => ["-e", p]), "--", ".", ...SKIP.map((s) => `:(exclude,glob)**/${s}`), ...SKIP.map((s) => `:(exclude,glob)**/${s}/**`)],
    dir,
  );
  return r.out.split("\n").flatMap((l) => {
    const m = /^(.+?):(\d+):(.*)$/.exec(l);
    return m ? [{ file: m[1]!, line: Number(m[2]), text: m[3]!.trim().slice(0, 120) }] : [];
  });
}

const escape = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pattern = (w: string) => (/^[\d,_]+$/.test(w) ? numberPattern(w.replace(/[,_]/g, "")) : escape(w));

export function where(t: Tower, words: string[]): string[] {
  const seen = all(t);
  const features = featuresIn(t.here);
  const ids = words.filter((w) => seen.some((s) => s.model.rules.some((r) => r.id === w)));
  const out: string[] = [];
  const patterns = words.filter((w) => !ids.includes(w)).map(pattern);
  for (const id of ids) {
    const rule = seen.flatMap((s) => s.model.rules).find((r) => r.id === id)!;
    const scenarios = features.filter((f) => f.tags.includes(id));
    out.push(`決まり ${id}: ${rule.text.split("\n").slice(1).join(" ")}`);
    for (const s of scenarios) out.push(`  シナリオ ${s.name}（${s.file}）`);
    for (const d of seen.flatMap((s) => s.model.decisions).filter((d) => d.rules.includes(id)))
      out.push(`  決定 [${d.by ?? "?"}] ${d.id}: ${d.statement}${d.words ? ` 「${d.words}」` : ""}`);
    patterns.push(...cluesOf(id, [rule.text, ...scenarios.flatMap((s) => s.steps)]));
  }
  for (const s of seen) {
    const places = s.model.places.filter((p) => ids.length === 0 || p.rules.some((r) => ids.includes(r)));
    const lines = linesOf(s.dir, places.map((p) => p.id));
    const bound = (h: Hit) => lines.find((l) => l.file === h.file && h.line >= l.from && h.line <= l.to);
    if (ids.length)
      for (const l of lines) out.push(`  場所 ${s.project.name} の ${l.place}（${l.file}:${l.from}-${l.to}）`);
    const hits = search(s.dir, patterns);
    const loose = hits.filter((h) => !bound(h));
    if (loose.length) out.push(`${s.project.name}: ひも付いていない所（${loose.length}）`);
    for (const h of loose.slice(0, 40)) out.push(`  ${h.file}:${h.line}  ${h.text}`);
    if (loose.length > 40) out.push(`  ほか ${loose.length - 40} 件。言葉を足して絞ってください`);
  }
  return out.length ? out : ["見つかりません"];
}
