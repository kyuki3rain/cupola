/**
 * AEL の道具を動かして、決まり、場所、決定を読む。
 * モデルは監視塔の .cupola/models/<モデル>/ にある。AEL は一番上の .ael/ しか読まず、submodule の中も見ないので、
 * 読む時だけ、モデルとコードを git の外の一時フォルダに並べて見せる。対象のリポジトリには何も足さない。
 */
import { copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
  /** 書いてあるフォルダ（モデル）。 */
  owner: string;
}
export interface Place {
  id: string;
  /** その場所のある Component と、それを含む Component。 */
  of: string[];
  title: string;
  rules: string[];
  /** つながっているコード。`file` か `file#symbol`。 */
  anchors: string[];
  /** そのファイル。 */
  files: string[];
  /** 書いてあるフォルダ（モデル）。 */
  owner: string;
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
  /** 場所（Operation）を持つモデル。ほかは、決まりだけを共有する。 */
  doers: string[];
  contracts: Contract[];
  scenarios: Told[];
  rules: Rule[];
  places: Place[];
  decisions: Decision[];
}
export const EMPTY: Model = { doers: [], contracts: [], rules: [], places: [], decisions: [], scenarios: [] };

const ENV = { AEL_NO_DAEMON: "1", NO_COLOR: "1" };
function ael(dir: string, ...args: string[]) {
  return run(binary(), args, dir, ENV);
}
/** CUPOLA_AEL、Quintael が入れたもの、PATH の順に探す。 */
export function binary(): string {
  if (process.env.CUPOLA_AEL) return process.env.CUPOLA_AEL;
  const at = findUp(process.cwd(), ".quintael/bin");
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
    loc?: { file: string };
    body: Record<string, Record<string, unknown>>;
    subtype?: string;
    extra?: { by?: "人" | "AI"; words?: string; given?: string[]; when_?: string[]; then?: string[]; keeps?: Key[]; only?: Key[]; deep?: boolean };
  };
  impl_binding?: { code?: Bind[]; verified_by?: Bind[]; unverified?: unknown[] };
}

export const MODELS = ".cupola/models";
const SHARED = fileURLToPath(new URL("../shared", import.meta.url));
const inModels = (said: string) => said.replaceAll(".ael/", `${MODELS}/`);

const tmps: string[] = [];
process.on("exit", () => tmps.forEach((d) => rmSync(d, { recursive: true, force: true })));
/** モデルだけを並べた、AEL の読めるフォルダ。 */
function lay(models: string, at = ""): string {
  if (!at) tmps.push((at = mkdtempSync(join(tmpdir(), "cupola-ael-"))));
  cpSync(models, join(at, ".ael"), { recursive: true });
  mkdirSync(join(at, ".ael/ext"), { recursive: true });
  for (const f of ["decided.k", "scenario.k"]) copyFileSync(join(SHARED, f), join(at, ".ael/ext", f));
  if (!existsSync(join(at, ".ael/kcl.mod"))) ael(at, "init", "--root", at);
  return at;
}

/** プロジェクトのフォルダと、モデルから見たファイルの頭。 */
export interface Seat {
  dir: string;
  prefix: string;
}
/** モデルとコードを並べたフォルダ。初めて要る時に作る。コードは写さずに、同じ中身を指す。 */
export function viewOf(models: string, seats: Seat[]): () => string {
  let at = "";
  return () => {
    const fresh = !at;
    at = lay(models, at);
    if (fresh)
      for (const { dir, prefix } of seats)
        for (const f of git(dir, "ls-files", "-co", "--exclude-standard").split("\n")) {
          const [from, to] = [join(dir, f), join(at, prefix, f)];
          if (!f || /^\.(ael|cupola|claude)\//.test(f) || existsSync(to) || !lstatSync(from, { throwIfNoEntry: false })?.isFile()) continue;
          mkdirSync(dirname(to), { recursive: true });
          try {
            linkSync(from, to);
          } catch {
            copyFileSync(from, to);
          }
        }
    return at;
  };
}

/** AEL が見つけた間違い。 */
function wrongIn(at: string): { rule: string; text: string }[] {
  const r = ael(at, "check", "--json", "--root", at);
  let found: { severity: string; rule: string; message: string; loc?: { file: string; line?: number } }[];
  try {
    found = JSON.parse(r.out).diagnostics;
  } catch {
    return [{ rule: "spec/", text: `ael check が動きません: ${(r.out + r.err).trim()}` }];
  }
  // 持ち主のいないファイルは、数えない。モデルに書くのは、触った所だけでよい。
  return found
    .filter((d) => d.severity === "error" && !/^(pin|drift)\/|^spec\/readonly$|^bind\/unowned-file$/.test(d.rule))
    .map((d) => ({ rule: d.rule, text: inModels(`${d.loc ? `${d.loc.file}:${d.loc.line ?? ""} ` : ""}${d.message}（${d.rule}）`) }));
}
/** コードとテストまで見た時の間違い。 */
export const checkModel = (view: () => string): string[] => wrongIn(view()).map((w) => w.text);

/** プロジェクトの `.ael/` に残っている Cupola のシナリオ。読まないので、黙っていると確かめた気になる。AEL や Quintael だけの `.ael/` には何も言わない。 */
export const leftIn = (dirs: string[]): string[] =>
  dirs
    .map((dir) => join(dir, ".ael"))
    .filter((at) => existsSync(at) && readdirSync(at, { recursive: true, encoding: "utf8" }).some((f) => f.endsWith(".k") && /^import ext\.scenario\b/m.test(readFileSync(join(at, f), "utf8"))))
    .map((at) => `${at} にシナリオがありますが、Cupola は ${MODELS}/ しか読みません。README の「フォルダの形」の通りに移してください（ほかの道具のものなら、設定に by: を書く）`);

/** そのチェックアウトのモデルを読む。無ければ空。読めなければ例外。 */
export function readModel(tree: string): Model {
  const models = join(tree, MODELS);
  if (!existsSync(models) || !readdirSync(models, { recursive: true, encoding: "utf8" }).some((f) => f.endsWith(".k"))) return EMPTY;
  const at = lay(models);
  // id の重なりや、無いものを指す参照があると、AEL は成功と言いながら中身を空で返すことがある。
  const wrong = wrongIn(at).filter((w) => w.rule.startsWith("spec/"));
  const r = ael(at, "inspect", "--all", "--json", "--root", at);
  const panicked = /panicked/.test(r.out + r.err) ? "\nAEL そのものが落ちています。最後に書いた文に ${…} があれば、別の書き方にしてください" : "";
  if (wrong.length || r.code !== 0) throw new Stop(`モデルを読めません（${models}）\n${wrong.map((w) => w.text).join("\n") || inModels(r.out + r.err).trim()}${panicked}`);
  const { matches: all } = JSON.parse(r.out) as { matches: Match[] };
  const model: Model = { doers: [], contracts: [], rules: [], places: [], decisions: [], scenarios: [] };
  const parts = all.filter((m) => m.entity.key.kind === "component").map((m) => ({ id: m.entity.key.id, ...m.entity.body.Component }) as { id: string; parent?: Key; external?: boolean; implements?: Key[]; consumes?: Key[]; uses?: { via?: Key[] }[] });
  /** その Component と、それを含む Component。 */
  const upFrom = (id: string): string[] => {
    const up = parts.find((c) => c.id === id)?.parent?.id;
    return up ? [id, ...upFrom(up)] : [id];
  };
  // 同じリポジトリの Component を `uses` の `via` で使うのも、使うと書いたことになる。
  const keysOf = (c: (typeof parts)[number], role: "gives" | "uses") => (role === "gives" ? c.implements : [...(c.consumes ?? []), ...(c.uses ?? []).flatMap((u) => u.via ?? [])]) ?? [];
  const on = (role: "gives" | "uses", id: string, external = false) => parts.filter((c) => Boolean(c.external) === external && keysOf(c, role).some((k) => k.id === id)).map((c) => c.id);
  model.doers = [...new Set(all.filter((m) => m.entity.key.kind === "operation").flatMap((m) => upFrom(m.entity.key.id.split("::")[0]!)))];
  for (const { entity: e, impl_binding: b } of all) {
    const body = Object.values(e.body)[0] ?? {};
    const refs = (...names: string[]) => names.flatMap((n) => ((body[n] as Key[] | undefined) ?? []).map((k) => k.id));
    const { kind, id } = e.key;
    const owner = /^\.ael\/(.+)\/[^/]+$/.exec(e.loc?.file ?? "")?.[1] ?? "";
    if (kind === "requirement" || kind === "invariant")
      model.rules.push({
        id,
        kind,
        title: e.title,
        text: [e.title, e.statement, e.description ?? ""].join("\n").trim(),
        covered: Boolean(b?.verified_by?.length || b?.unverified?.length),
        owner,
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
          files: (b?.code ?? []).flatMap((c) => c.file ?? c.path ?? []),
          owner,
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

/** 前のコミットのモデルを読む。 */
export function readModelAt(tree: string, commit: string): Model {
  if (!gitOk(tree, "cat-file", "-e", `${commit}:${MODELS}`)) return EMPTY;
  const tmp = mkdtempSync(join(tmpdir(), "cupola-"));
  try {
    const r = run("sh", ["-c", 'git archive "$1" "$3" | tar -x -C "$2"', "sh", commit, tmp, MODELS], tree);
    if (r.code !== 0) throw new Stop(`${commit} のモデルを取り出せません\n${r.err}`);
    return readModel(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** 一つのプロジェクトから見たモデル。場所とテストは、そこにあるものだけで、ファイルの道もそこから。 */
export function sliceOf(m: Model, seat: Seat, all: Seat[]): Model {
  const isMine = (f: string) => homeOfFile(f, all)?.prefix === seat.prefix;
  const own = (x: string) => (x.startsWith(seat.prefix) ? x.slice(seat.prefix.length) : x);
  const places = m.places.filter((p) => (p.files.length ? p.files.some(isMine) : all.length === 1)).map((p) => ({ ...p, anchors: p.anchors.map(own), files: p.files.map(own) }));
  return {
    ...m,
    places,
    scenarios: m.scenarios.map((s) => ({ ...s, tests: s.tests.filter((t) => (t.file ? isMine(t.file) : places.some((p) => p.id === t.place))).map((t) => ({ ...t, file: own(t.file) })) })),
  };
}
/** そのファイルのあるプロジェクト。 */
export const homeOfFile = <T extends Seat>(file: string, all: T[]): T | undefined =>
  all.filter((s) => file.startsWith(s.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0];

interface Anchor {
  entity: Key;
  anchor: string;
  file: string;
  start_line: number;
  end_line: number;
}
/** AEL に聞く時の、プロジェクトの見方。 */
export interface Viewed extends Seat {
  view: () => string;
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
export function codeOf({ dir, prefix, view }: Viewed, ids: string[]): { found: Bound[]; lost: string[]; bodies: string[] } {
  if (ids.length === 0) return { found: [], lost: [], bodies: [] };
  const at = view();
  const keys = ids.map((i) => `${i.includes("::") ? "operation" : "component"}.${i}`);
  const r = ael(at, "inspect", ...keys, "--json", "--root", at);
  if (r.code !== 0) return { found: [], lost: [], bodies: [] };
  const y = JSON.parse(r.out) as Record<"resolved_anchors" | "unresolved_anchors", Anchor[] | undefined> & {
    impl_bindings?: Record<string, { code?: Bind[] }>;
  };
  // ファイルごとのひも付けは、AEL がどちらの一覧にも出さない。AEL が読めない言語では、これだけが頼り。
  const files = ids.flatMap((id) =>
    keys.flatMap((k) => (k.endsWith(`.${id}`) ? (y.impl_bindings?.[k]?.code ?? []) : [])).flatMap((c) => (c.kind === "file" && c.path?.startsWith(prefix) ? [{ id, path: c.path.slice(prefix.length) }] : [])),
  );
  const there = files.filter((f) => existsSync(join(dir, f.path)));
  // 場所そのものにつないだテストは、場所のコードではない。
  const codes = new Set(ids.flatMap((id) => keys.filter((k) => k.endsWith(`.${id}`)).flatMap((k) => (y.impl_bindings?.[k]?.code ?? []).map((c) => `${id} ${anchorOf(c)}`))));
  const mine = (all: Anchor[] | undefined) => (all ?? []).filter((a) => codes.has(`${a.entity.id} ${a.anchor}`) && (a.file ?? prefix).startsWith(prefix)).map((a) => ({ ...a, file: a.file?.startsWith(prefix) ? a.file.slice(prefix.length) : a.file }));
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

/** 同じ行を何度も見るので、一度見た行は覚えておく。 */
function once<T>(of: (s: string) => T): (s: string) => T {
  const known = new Map<string, T>();
  return (s) => {
    if (!known.has(s)) known.set(s, of(s));
    return known.get(s)!;
  };
}
const word = once((s) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "").replace(/^test/, ""));
/** ファイルの中で、その名前のテストが書いてある所。名前の行から、同じか浅い字下げの行の手前まで。 */
function blockOf(lines: string[], title: string): [number, number] | undefined {
  const depth = (l: string) => /^\s*/.exec(l)![0].length;
  const from = lines.findIndex((l) => word(l).endsWith(word(title)) || (/["'`]/.test(l) && word(l).includes(word(title))));
  if (from < 0) return undefined;
  const next = lines.findIndex((l, i) => i > from && l.trim() !== "" && depth(l) <= depth(lines[from]!));
  return [from, next < 0 ? lines.length : next];
}

const linesIn = once((text) => text.split("\n"));
const wordsIn = once((l) => new Set(l.split(/[^A-Za-z0-9_]+/).flatMap((w) => [w, w.replace(/^test_/, "")])));
const hasWord = (l: string, id: string) => wordsIn(l).has(id);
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
  const all = linesIn(text);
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
export function bodiesOf({ dir, prefix, view }: Viewed, scenarios: Told[], ids = scenarios.map((s) => s.id)): (t: Test) => ({ file: string } & Body) | undefined {
  const at = new Map<string, { file: string; from: number; body: string }>();
  // ファイルでつないだものは、AEL に聞かなくても分かる。
  const asked = scenarios.filter((s) => s.tests.some((t) => t.kind !== "file"));
  if (asked.length) {
    const top = view();
    const r = ael(top, "inspect", ...asked.map((s) => `constraint.${s.id}`), "--json", "--root", top);
    if (r.code !== 0) throw new Stop(`シナリオにつないだテストの場所を、AEL から読めません（${dir}）\n${(r.err || r.out).trim()}`);
    const body = reader(dir);
    const own = (x: string) => x.slice(x.startsWith(prefix) ? prefix.length : 0);
    for (const a of (JSON.parse(r.out) as { resolved_anchors?: Anchor[] }).resolved_anchors ?? [])
      if (a.file.startsWith(prefix)) at.set(own(a.anchor), { file: own(a.file), from: a.start_line, body: body({ ...a, file: own(a.file) }) });
  }
  const texts = new Map<string, string | undefined>();
  return (t) => {
    if (t.kind !== "file") return at.get(bindOf(t));
    const path = join(dir, t.file);
    if (!texts.has(path)) texts.set(path, existsSync(path) ? readFileSync(path, "utf8") : undefined);
    const text = texts.get(path);
    if (text === undefined) return undefined;
    return { file: t.file, ...((t.title && partOf(text, t.title, ids)) || { from: 1, body: text }) };
  };
}
