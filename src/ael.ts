/** AEL の道具を動かして、決まり、場所、決定を読む。 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scenario } from "./formats.ts";
import { findUp } from "./tower.ts";
import { git, gitOk, run, Stop } from "./run.ts";

export interface Rule {
  id: string;
  kind: "requirement" | "invariant";
  title: string;
  /** 決まりの文。題名、本文、補足。 */
  text: string;
  /** シナリオのほかに、決まりに直につないだテストか、確かめない理由があるか。 */
  covered: boolean;
}
export interface Place {
  id: string;
  /** その場所のある Component と、それを含む Component。 */
  of: string[];
  title: string;
  rules: string[];
  /** つながっているコード。`file` か `file#symbol`。 */
  anchors: string[];
}
export interface Decision {
  id: string;
  title: string;
  statement: string;
  by?: "人" | "AI";
  words?: string;
  rationale?: string;
  rules: string[];
}
/** シナリオを確かめるテスト。AEL の verified_by。 */
export interface Test {
  kind: "symbol" | "file" | "label";
  /** シンボルかしるしの名前。ファイルなら無い。 */
  name?: string;
  file: string;
  /** 確かめる場所。 */
  place: string;
  /** テストの名前。ファイルの中の一つや、場所ごとのサブテストを指す時に書く。 */
  title?: string;
}
export interface Told extends Scenario {
  tests: Test[];
}
/** モデルどうしの約束。AEL の Interface と、Component の implements / consumes。 */
export interface Contract {
  id: string;
  /** 約束の文。題名、本文、補足、届け方など。 */
  text: string;
  /** どのやり取りでも守る決まり。渡すデータの中身もここ。 */
  rules: string[];
  /** 受け持つ、使うと書いた Component の id。 */
  gives: string[];
  uses: string[];
  /** 同じく、リポジトリの外の相手（external の Component）の id。 */
  outside: { gives: string[]; uses: string[] };
}
export interface Model {
  /** リポジトリの中の Component の id。 */
  models: string[];
  contracts: Contract[];
  scenarios: Told[];
  rules: Rule[];
  places: Place[];
  decisions: Decision[];
}
export const EMPTY: Model = { models: [], contracts: [], rules: [], places: [], decisions: [], scenarios: [] };

const ENV = { AEL_NO_DAEMON: "1", NO_COLOR: "1" };
export function ael(dir: string, ...args: string[]) {
  return run(binary(dir), args, dir, ENV);
}
/** CUPOLA_AEL、Quintael が入れたもの、PATH の順に探す。 */
function binary(dir: string): string {
  if (process.env.CUPOLA_AEL) return process.env.CUPOLA_AEL;
  const at = findUp(dir, ".quintael/bin");
  const put = at && readdirSync(join(at, ".quintael/bin")).find((f) => /^ael-[\d.]+$/.test(f));
  if (put) return join(at, ".quintael/bin", put);
  const hit = (process.env.PATH ?? "").split(":").find((p) => p && existsSync(join(p, "ael")));
  if (hit) return join(hit, "ael");
  throw new Stop("AEL が見つかりません。curl -fsSL https://ael.sh | sh で入れるか、CUPOLA_AEL で場所を教えてください");
}

interface Key {
  kind: string;
  id: string;
}
interface Bind {
  kind: Test["kind"];
  name?: string;
  file?: string;
  path?: string;
  tag?: string;
  purpose?: string;
}
interface Match {
  entity: {
    key: Key;
    title: string;
    statement: string;
    rationale?: string;
    description?: string;
    body: Record<string, Record<string, unknown>>;
    subtype?: string;
    extra?: { by?: "人" | "AI"; words?: string; given?: string[]; when_?: string[]; then?: string[]; keeps?: Key[]; only?: Key[]; deep?: boolean };
  };
  impl_binding?: { code?: Bind[]; verified_by?: Bind[]; unverified?: unknown[] };
}

/** そのフォルダの .ael を読む。無ければ空。読めなければ例外。 */
export function readModel(dir: string): Model {
  if (!existsSync(join(dir, ".ael"))) return EMPTY;
  const r = ael(dir, "inspect", "--all", "--json", "--root", dir);
  if (r.code !== 0) {
    if (!readdirSync(join(dir, ".ael")).some((f) => f.endsWith(".k"))) return EMPTY;
    const said = (r.out + r.err).trim();
    throw new Stop(
      `.ael を読めません（${dir}）\n${said}${/panicked/.test(said) ? "\nAEL そのものが落ちています。最後に書いた文に ${…} があれば、別の書き方にしてください" : ""}`,
    );
  }
  // 書き方の間違いがあると、AEL は成功と言いながら、中身を空で返す。
  const { matches: all, compile_errors: broken = [] } = JSON.parse(r.out) as { matches: Match[]; compile_errors?: string[] };
  if (broken.length) throw new Stop(`.ael を読めません（${dir}）\n${broken.join("\n")}`);
  const model: Model = { models: [], contracts: [], rules: [], places: [], decisions: [], scenarios: [] };
  const parts = all.filter((m) => m.entity.key.kind === "component").map((m) => ({ id: m.entity.key.id, ...m.entity.body.Component }) as { id: string; parent?: Key; external?: boolean; implements?: Key[]; consumes?: Key[]; uses?: { via?: Key[] }[] });
  /** その Component と、それを含む Component。 */
  const upFrom = (id: string): string[] => {
    const up = parts.find((c) => c.id === id)?.parent?.id;
    return up ? [id, ...upFrom(up)] : [id];
  };
  // 同じリポジトリの Component を `uses` の `via` で使うのも、使うと書いたことになる。
  const keysOf = (c: (typeof parts)[number], role: "gives" | "uses") => (role === "gives" ? c.implements : [...(c.consumes ?? []), ...(c.uses ?? []).flatMap((u) => u.via ?? [])]) ?? [];
  const on = (role: "gives" | "uses", id: string, external = false) => parts.filter((c) => Boolean(c.external) === external && keysOf(c, role).some((k) => k.id === id)).map((c) => c.id);
  model.models = parts.filter((c) => !c.external).map((c) => c.id);
  for (const { entity: e, impl_binding: b } of all) {
    const body = Object.values(e.body)[0] ?? {};
    const refs = (...names: string[]) => names.flatMap((n) => ((body[n] as Key[] | undefined) ?? []).map((k) => k.id));
    const { kind, id } = e.key;
    if (kind === "requirement" || kind === "invariant")
      model.rules.push({
        id,
        kind,
        title: e.title,
        text: [e.title, e.statement, e.description ?? ""].join("\n").trim(),
        covered: Boolean(b?.verified_by?.length || b?.unverified?.length),
      });
    else if (kind === "interface")
      model.contracts.push({
        id,
        text: [e.title, e.statement, e.description, body.mechanism, body.delivery, body.compatibility].filter(Boolean).join("\n"),
        rules: refs("preserves").sort(),
        gives: on("gives", id),
        uses: on("uses", id),
        outside: { gives: on("gives", id, true), uses: on("uses", id, true) },
      });
    else if (kind === "constraint" && e.subtype === "scenario")
      model.scenarios.push({
        id,
        title: e.title,
        given: e.extra?.given ?? [],
        when: e.extra?.when_ ?? [],
        then: e.extra?.then ?? [],
        keeps: (e.extra?.keeps ?? []).map((k) => k.id),
        only: (e.extra?.only ?? []).map((k) => k.id),
        deep: e.extra?.deep ?? false,
        tests: (b?.verified_by ?? []).map(testOf),
      });
    else if (kind === "decision")
      model.decisions.push({ id, title: e.title, statement: e.statement, ...(e.rationale ? { rationale: e.rationale } : {}), ...e.extra, rules: refs("governs", "affects") });
    else if (kind === "operation" || kind === "component" || kind === "flow") {
      const rules = refs("satisfies", "preserves");
      if (rules.length)
        model.places.push({
          id,
          of: upFrom(id.split("::")[0]!),
          title: e.title,
          rules,
          anchors: (b?.code ?? []).map(anchorOf),
        });
    }
  }
  // コンポーネントは、中の操作が受け持たない決まりだけの場所になる。
  model.places = model.places
    .map((p) =>
      p.id.includes("::")
        ? p
        : { ...p, rules: p.rules.filter((r) => !model.places.some((o) => o.id.startsWith(`${p.id}::`) && o.rules.includes(r))) },
    )
    .filter((p) => p.rules.length > 0);
  return model;
}

/** purpose は「場所の id」か「場所の id ← テストの名前」。 */
function testOf(b: Bind): Test {
  const [place = "", title] = (b.purpose ?? "").split("←");
  const name = b.name ?? b.tag;
  return { kind: b.kind, ...(name ? { name } : {}), file: b.file ?? b.path ?? "", place: place.trim(), ...(title ? { title: title.trim() } : {}) };
}
const anchorOf = (b: { kind: string; name?: string; file?: string; path?: string; tag?: string }) =>
  b.kind === "symbol" ? (b.file ? `${b.file}#${b.name}` : b.name!) : b.kind === "label" ? `@ael-label ${b.tag}` : b.path!;
const bindOf = (t: Test) => anchorOf({ kind: t.kind, name: t.name!, tag: t.name!, file: t.file, path: t.file });
export const labelOf = (t: Test) => `${bindOf(t)}${t.title ? ` の「${t.title}」` : ""}`;

/** 前のコミットの .ael を読む。 */
export function readModelAt(dir: string, commit: string): Model {
  const prefix = git(dir, "rev-parse", "--show-prefix");
  if (!gitOk(dir, "cat-file", "-e", `${commit}:${prefix}.ael`)) return EMPTY;
  const tmp = mkdtempSync(join(tmpdir(), "cupola-"));
  try {
    const r = run("sh", ["-c", 'git archive "$1" .ael | tar -x -C "$2"', "sh", commit, tmp], dir);
    if (r.code !== 0) throw new Stop(`${commit} の .ael を取り出せません\n${r.err}`);
    git(tmp, "init", "-q");
    return readModel(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * コミットする前の変更を、AEL は「人の確認待ち」と言う。それは間違いではないので数えない。
 * pin とのずれは、ael.pins を置いているプロジェクトでだけ見る。無ければ、AEL は最後のコミットと比べるので、書きかけの全部がずれになる。
 */
export function checkModel(dir: string): string[] {
  const r = ael(dir, "check", "--json", "--root", dir);
  let found: { severity: string; rule: string; message: string; loc?: { file: string; line?: number } }[];
  try {
    found = JSON.parse(r.out).diagnostics;
  } catch {
    return [`ael check が動きません: ${(r.out + r.err).trim()}`];
  }
  const pinned = existsSync(join(dir, ".ael/ael.pins"));
  return found
    .filter((d) => (/^(pin|drift)\//.test(d.rule) ? pinned && (d.severity === "error" || d.rule === "pin/needs-update") : d.severity === "error" && d.rule !== "spec/readonly"))
    .map((d) => `${d.loc ? `${d.loc.file}:${d.loc.line ?? ""} ` : ""}${d.message}（${d.rule}）`);
}

interface Anchor {
  entity: Key;
  anchor: string;
  file: string;
  start_line: number;
  end_line: number;
}
/** AEL が見つけた範囲を、ファイルから読む。AEL の --snippets は、長いものを途中で切り、合わせて 12KB を超えた分は黙って省くので、使わない。 */
function reader(dir: string): (a: Anchor) => string {
  const files = new Map<string, string[]>();
  return (a) => {
    if (!files.has(a.file)) files.set(a.file, readFileSync(join(dir, a.file), "utf8").split("\n"));
    return files.get(a.file)!.slice(a.start_line - 1, a.end_line).join("\n");
  };
}

export interface Bound {
  place: string;
  file: string;
  from: number;
  to: number;
}
/** 場所ごとの、コードの行と中身。`lost` は、コードが見つからないもの。 */
export function codeOf(dir: string, ids: string[]): { found: Bound[]; lost: string[]; bodies: string[] } {
  if (ids.length === 0) return { found: [], lost: [], bodies: [] };
  const keys = ids.map((i) => `${i.includes("::") ? "operation" : "component"}.${i}`);
  const r = ael(dir, "inspect", ...keys, "--json", "--root", dir);
  if (r.code !== 0) return { found: [], lost: [], bodies: [] };
  const y = JSON.parse(r.out) as Record<"resolved_anchors" | "unresolved_anchors", Anchor[] | undefined> & {
    impl_bindings?: Record<string, { code?: Bind[] }>;
  };
  // ファイルごとのひも付けは、AEL がどちらの一覧にも出さない。AEL が読めない言語では、これだけが頼り。
  const files = ids.flatMap((id) =>
    keys.flatMap((k) => (k.endsWith(`.${id}`) ? (y.impl_bindings?.[k]?.code ?? []) : [])).flatMap((c) => (c.kind === "file" && c.path ? [{ id, path: c.path }] : [])),
  );
  const there = files.filter((f) => existsSync(join(dir, f.path)));
  // 場所そのものにつないだテストは、場所のコードではない。
  const codes = new Set(ids.flatMap((id) => keys.filter((k) => k.endsWith(`.${id}`)).flatMap((k) => (y.impl_bindings?.[k]?.code ?? []).map((c) => `${id} ${anchorOf(c)}`))));
  const mine = (all: Anchor[] | undefined) => (all ?? []).filter((a) => codes.has(`${a.entity.id} ${a.anchor}`));
  return {
    found: [
      ...mine(y.resolved_anchors).map((a) => ({ place: a.entity.id, file: a.file, from: a.start_line, to: a.end_line })),
      ...there.map((f) => ({ place: f.id, file: f.path, from: 1, to: readFileSync(join(dir, f.path), "utf8").split("\n").length })),
    ],
    lost: [
      ...mine(y.unresolved_anchors).map((a) => `${a.entity.id}（${a.anchor}）`),
      ...files.filter((f) => !there.includes(f)).map((f) => `${f.id}（${f.path}）`),
    ],
    bodies: [...mine(y.resolved_anchors).map(reader(dir)), ...there.map((f) => readFileSync(join(dir, f.path), "utf8"))],
  };
}

const word = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "").replace(/^test/, "");
/** ファイルの中で、その名前のテストが書いてある所。名前の行から、同じか浅い字下げの行の手前まで。 */
function blockOf(lines: string[], title: string): [number, number] | undefined {
  const depth = (l: string) => /^\s*/.exec(l)![0].length;
  const from = lines.findIndex((l) => word(l).endsWith(word(title)) || (/["'`]/.test(l) && word(l).includes(word(title))));
  if (from < 0) return undefined;
  const next = lines.findIndex((l, i) => i > from && l.trim() !== "" && depth(l) <= depth(lines[from]!));
  return [from, next < 0 ? lines.length : next];
}

const hasWord = (l: string, id: string) => new RegExp(`(^|[^A-Za-z0-9_])(test_)?${id}([^A-Za-z0-9_]|$)`).test(l);
/** そのシナリオの行か。表から作るテストを、シナリオごとに見分けるため。 */
export const isAbout = (l: string, ids: string[]) => ids.some((id) => hasWord(l, id));
/** テストの中身。`rest` は、表を回して作るテストの、表の外にある回す所と補助。 */
export interface Body {
  from: number;
  body: string;
  rest?: string;
}
/**
 * ファイルの中で、その名前のテストに効く所。名前がそのまま書いてあれば、そのテストだけ。
 * 表を回して作るテストは名前が書いてないので、そのシナリオの行と、どのシナリオの行でもない残り。
 */
export function partOf(text: string, title: string, ids: string[]): Body | undefined {
  const all = text.split("\n");
  const block = blockOf(all, title);
  if (block) return { from: block[0] + 1, body: all.slice(...block).join("\n") };
  const mine = ids.filter((id) => hasWord(title, id));
  const from = all.findIndex((l) => isAbout(l, mine));
  if (from < 0) return undefined;
  const depth = (l: string) => /^\s*/.exec(l)![0].length;
  const own: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < all.length; i++) {
    const l = all[i]!;
    if (l.trim() === "") continue;
    if (isAbout(l, mine)) own.push(l);
    if (!isAbout(l, ids)) {
      rest.push(l);
      continue;
    }
    const end = all.findIndex((x, n) => n > i && x.trim() !== "" && depth(x) <= depth(l));
    if (end < 0) break;
    // 閉じ括弧だけの行までが、そのテスト。
    const last = end > i + 1 && /^\s*[)\]};,]+\s*$/.test(all[end]!) ? end : end - 1;
    if (isAbout(l, mine)) own.push(...all.slice(i + 1, last + 1));
    i = last;
  }
  return { from: from + 1, body: own.join("\n"), rest: rest.join("\n") };
}

/** テストの中身。シンボルとしるしは、AEL が見つけた範囲。見つからなければ無い。 */
export function bodiesOf(dir: string, scenarios: Told[], ids = scenarios.map((s) => s.id)): (t: Test) => ({ file: string } & Body) | undefined {
  const at = new Map<string, { file: string; from: number; body: string }>();
  // ファイルでつないだものは、AEL に聞かなくても分かる。
  const asked = scenarios.filter((s) => s.tests.some((t) => t.kind !== "file"));
  if (asked.length) {
    const r = ael(dir, "inspect", ...asked.map((s) => `constraint.${s.id}`), "--json", "--root", dir);
    if (r.code !== 0) throw new Stop(`シナリオにつないだテストの場所を、AEL から読めません（${dir}）\n${(r.err || r.out).trim()}`);
    const body = reader(dir);
    for (const a of (JSON.parse(r.out) as { resolved_anchors?: Anchor[] }).resolved_anchors ?? []) at.set(a.anchor, { file: a.file, from: a.start_line, body: body(a) });
  }
  return (t) => {
    if (t.kind !== "file") return at.get(bindOf(t));
    const path = join(dir, t.file);
    if (!existsSync(path)) return undefined;
    const text = readFileSync(path, "utf8");
    return { file: t.file, ...((t.title && partOf(text, t.title, ids)) || { from: 1, body: text }) };
  };
}
