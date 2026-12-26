/**
 * テストがシナリオの通りかを、二つのやり方で見る。書いた AI とは別の AI が読む（read）。わざと壊して落ちるのを見る（break）。
 * 結果は .git/cupola/proof/ に置く。シナリオの文かテストの中身が変わったら、やり直し。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bodiesOf, codeOf, labelOf, type Test } from "./ael.ts";
import { changedFiles, type Look, type Side } from "./epic.ts";
import { linesOf, textOf } from "./formats.ts";
import { git, gitOk, run, Stop } from "./run.ts";
import { type Duty, dutiesOf, lastRun, runTests, verdict } from "./tests.ts";
import type { Tower } from "./tower.ts";

type Say = (line: string) => void;
/** シナリオ、場所、テストの一組。 */
interface Pair {
  side: Side;
  duty: Duty;
  test: Test;
  key: string;
  /** シナリオの文とテストの中身の印。 */
  mark: string;
  at?: { file: string; from: number; body: string };
}
interface Break {
  project: string;
  place: string;
  what: string;
  patch: string;
  caught: boolean;
  /** 見逃してよいとした理由。 */
  let?: string;
}
interface Proof {
  /** 読んだ結果。`no` は、合っていないと言われた訳。 */
  read: Record<string, { mark: string; no?: string }>;
  /** 落ちるのを見た、その時の印。 */
  fell: Record<string, string>;
  breaks: Break[];
  /** 最後に出した一覧。答えの番号はこれを指す。 */
  asked: { key: string; mark: string }[];
}
const fileOf = (t: Tower, epic: string) => join(t.store, "proof", `${epic}.json`);
const load = (t: Tower, epic: string): Proof =>
  existsSync(fileOf(t, epic)) ? JSON.parse(readFileSync(fileOf(t, epic), "utf8")) : { read: {}, fell: {}, breaks: [], asked: [] };
function save(t: Tower, epic: string, p: Proof): void {
  mkdirSync(dirname(fileOf(t, epic)), { recursive: true });
  writeFileSync(fileOf(t, epic), JSON.stringify(p));
}

/** このエピックで足したか変えた、シナリオとテストの組。 */
function pairsOf(sides: Side[]): Pair[] {
  return sides.flatMap((side) => {
    const bodies = bodiesOf(side.dir, side.now.scenarios);
    const files = new Set(changedFiles(side));
    return dutiesOf([side]).flatMap((duty) => {
      const was = side.before.scenarios.find((s) => s.id === duty.scenario.id);
      return duty.tests.flatMap((test) => {
        const old = was && textOf(was) === textOf(duty.scenario) && was.tests.some((t) => labelOf(t) === labelOf(test) && t.places.includes(duty.place));
        const at = bodies(test);
        if (old && !files.has(at?.file ?? test.file)) return [];
        const mark = createHash("sha256").update(`${textOf(duty.scenario)}\0${at?.body ?? ""}`).digest("hex").slice(0, 16);
        return [{ side, duty, test, mark, key: `${side.project.name} ${duty.scenario.id} ${duty.place} ${labelOf(test)}`, ...(at ? { at } : {}) }];
      });
    });
  });
}

const some = (list: string[]) => `${list.slice(0, 6).join("、")}${list.length > 6 ? ` ほか ${list.length - 6}` : ""}`;

export function proofGaps(t: Tower, epic: string, sides: Side[]): string[] {
  const pairs = pairsOf(sides);
  const p = load(t, epic);
  const gaps: string[] = [];
  const unread = pairs.filter((x) => p.read[x.key]?.mark !== x.mark);
  if (unread.length) gaps.push(`テストがシナリオの通りかを、書いた AI とは別の AI が読んでいません: ${unread.length} 組（cupola read）`);
  for (const x of pairs) if (p.read[x.key]?.mark === x.mark && p.read[x.key]!.no) gaps.push(`${x.duty.scenario.id}（${x.duty.place}）のテスト ${labelOf(x.test)} が、シナリオと合っていません: ${p.read[x.key]!.no}`);
  p.breaks.forEach((b, i) => {
    if (!b.caught && !b.let) gaps.push(`壊し方 ${i + 1}「${b.what}」（${b.place}）を、つないだテストが見逃しました。テストを直して cupola break --again、製品の動きが変わらない壊し方だったなら cupola break --let ${i + 1} "<訳>"`);
  });
  const fell = (x: Pair) => p.fell[x.key] === x.mark;
  const scenarios = [...new Set(pairs.map((x) => x.duty.scenario.id))].filter((id) => !pairs.some((x) => x.duty.scenario.id === id && fell(x)));
  const places = [...new Set(pairs.map((x) => x.duty.place))].filter((id) => !pairs.some((x) => x.duty.place === id && fell(x)));
  if (places.length) gaps.push(`わざと壊して、テストが落ちるのを見ていない場所: ${some(places)}（cupola break）`);
  if (scenarios.length) gaps.push(`一度も落ちるのを見ていないシナリオ: ${some(scenarios)}（cupola break）`);
  return gaps;
}

// ---- 読む

export function askRead(t: Tower, l: Look, guide: string, say: Say): void {
  const p = load(t, l.name);
  const pairs = pairsOf(l.sides).filter((x) => p.read[x.key]?.mark !== x.mark);
  if (pairs.length === 0) return say("読んでいない組はありません");
  p.asked = pairs.map(({ key, mark }) => ({ key, mark }));
  save(t, l.name, p);
  say(guide.trim());
  for (const s of l.sides) say(`\n${s.project.name}: ${s.dir}`);
  for (const id of new Set(pairs.map((x) => x.duty.scenario.id))) {
    const mine = pairs.filter((x) => x.duty.scenario.id === id);
    say(`\n## ${mine[0]!.duty.scenario.title}\n${linesOf(mine[0]!.duty.scenario).map((x) => `  ${x}`).join("\n")}\n`);
    for (const x of mine) {
      const place = x.side.now.places.find((o) => o.id === x.duty.place)!;
      say(`${pairs.indexOf(x) + 1}. ${x.duty.place}「${place.title}」 ← ${x.at ? `${x.side.project.name}/${x.at.file}:${x.at.from}` : "見つかりません"} ${labelOf(x.test)}`);
    }
  }
}

/** `番号 合う` か `番号 違う 訳`。 */
export function takeRead(t: Tower, epic: string, answer: string, say: Say): void {
  const p = load(t, epic);
  const lines = answer.split("\n").map((l) => l.trim()).filter((l) => /^\d/.test(l));
  let no = 0;
  for (const line of lines) {
    const m = /^(\d+)[.:：]?\s*(合う|違う)[:：、。]?\s*(.*)$/.exec(line);
    const asked = m && p.asked[Number(m[1]) - 1];
    if (!asked) throw new Stop(`「番号 合う」か「番号 違う 訳」で書いてください: ${line}`);
    if (m[2] === "違う" && !m[3]) throw new Stop(`何が違うかを書いてください: ${line}`);
    if (m[2] === "違う") no++;
    p.read[asked.key] = { mark: asked.mark, ...(m[2] === "違う" ? { no: m[3]! } : {}) };
  }
  save(t, epic, p);
  const rest = p.asked.filter((a) => p.read[a.key]?.mark !== a.mark).length;
  say(`読んだ結果を ${lines.length} 件書きました。違う: ${no}${rest ? `。答えの無い組: ${rest}` : ""}`);
}

// ---- 壊す

/** 今の壊した中身でテストを流し、つないだテストが落ちたかを見る。 */
function tryBreak(p: Proof, side: Side, pairs: Pair[], place: string, say: Say): boolean {
  const r = runTests(side);
  const ran = r.ran ?? [];
  if (!ran.some((x) => x.status === "passed"))
    throw new Stop(`通ったテストが一つもありません。動かなくなる壊し方（文法の間違いなど）では、何も分かりません\n${r.out.split("\n").slice(-12).join("\n")}`);
  const bodies = bodiesOf(side.dir, side.now.scenarios);
  const down = dutiesOf([side]).flatMap((d) => d.tests.filter((x) => verdict(x, bodies(x)?.body ?? "", ran)?.kind === "failed").map((x) => ({ d, x })));
  for (const { d, x } of down) {
    const pair = pairs.find((o) => o.side === side && o.duty.scenario.id === d.scenario.id && o.duty.place === d.place && labelOf(o.test) === labelOf(x));
    if (pair) p.fell[pair.key] = pair.mark;
  }
  const here = [...new Set(down.filter(({ d }) => d.place === place).map(({ d }) => d.scenario.id))];
  const there = [...new Set(down.filter(({ d }) => d.place !== place).map(({ d }) => `${d.scenario.id}（${d.place}）`))];
  const others = ran.filter((x) => x.status === "failed").length;
  say(here.length ? `✓ ${place} のテストが落ちました: ${some(here)}` : `✗ ${place} につないだテストは、どれも落ちません${others ? `（ほかで落ちたテスト: ${others} 件）` : ""}`);
  if (there.length) say(`  ほかの場所でも: ${some(there)}`);
  return here.length > 0;
}

/** テストの通ったコミットからの差分を、壊し方として試し、元に戻す。 */
export function breakIt(t: Tower, l: Look, place: string, what: string, say: Say): void {
  const side = l.sides.find((s) => s.now.places.some((p) => p.id === place));
  if (!side) throw new Stop(`場所 ${place} がありません。場所の id は ${l.sides.flatMap((s) => s.now.places.map((p) => p.id)).join("、")}`);
  const files = changedSince(side.dir);
  if (files.length === 0) throw new Stop(`先に ${side.dir} で、製品のコードを一か所だけ壊してください`);
  if (lastRun(l.tower, l.name, l.sides, true) !== "通った") throw new Stop("壊す前の中身をコミットし、cupola test を通してからにしてください。壊した所をいったん戻す必要があります");
  const pairs = pairsOf(l.sides);
  const tests = new Set(side.now.scenarios.flatMap((s) => s.tests.map((x) => x.file)));
  const wrong = files.filter((f) => /^\.(ael|cupola)\//.test(f) || tests.has(f) || !gitOk(side.dir, "ls-files", "--error-unmatch", f));
  if (wrong.length) throw new Stop(`壊すのは、もうある製品のコードだけです: ${wrong.join("、")}`);
  const patch = `${git(side.dir, "diff", "--relative")}\n`;
  const p = load(t, l.name);
  try {
    const caught = tryBreak(p, side, pairs, place, say);
    p.breaks.push({ project: side.project.name, place, what, patch, caught });
    save(t, l.name, p);
    if (!caught) say(`  壊し方 ${p.breaks.length} として覚えました`);
    const code = codeOf(side.dir, [place]).found.map((f) => f.file);
    if (code.length && !files.some((f) => code.includes(f))) say(`  壊したファイルは、${place} につないだコードの外です（${files.join("、")}）。部品なら、場所の code に足してください`);
  } finally {
    git(side.dir, "checkout", "--", ...files);
  }
  say("  壊した所は元に戻しました");
}
const changedSince = (dir: string) => git(dir, "status", "--porcelain", "--no-renames", "--", ".").split("\n").filter(Boolean).map((l) => l.slice(3)).map((f) => strip(dir, f));
/** git status は、リポジトリの根からの道で言う。 */
const strip = (dir: string, f: string) => {
  const prefix = git(dir, "rev-parse", "--show-prefix");
  return f.startsWith(prefix) ? f.slice(prefix.length) : f;
};

/** 見逃した壊し方を、直したテストでもう一度試す。 */
export function breakAgain(t: Tower, l: Look, say: Say): void {
  if (l.sides.some((x) => changedSince(x.dir).length) || lastRun(l.tower, l.name, l.sides, true) !== "通った") throw new Stop("直した中身をコミットし、cupola test を通してからにしてください");
  const p = load(t, l.name);
  const pairs = pairsOf(l.sides);
  const open = p.breaks.filter((b) => !b.caught && !b.let);
  if (open.length === 0) return say("見逃した壊し方はありません");
  for (const b of open) {
    const side = l.sides.find((s) => s.project.name === b.project)!;
    say(`壊し方 ${p.breaks.indexOf(b) + 1}「${b.what}」`);
    const file = join(dirname(fileOf(t, l.name)), "patch");
    writeFileSync(file, b.patch);
    const r = run("git", ["apply", file], side.dir);
    if (r.code !== 0) {
      say(`✗ 今のコードには当てられません。同じ壊し方を手でして cupola break し、これは --let にしてください`);
      continue;
    }
    try {
      b.caught = tryBreak(p, side, pairs, b.place, say);
    } finally {
      git(side.dir, "checkout", "--", ...changedSince(side.dir));
    }
    save(t, l.name, p);
  }
}

export function letBreak(t: Tower, epic: string, number: number, why: string, say: Say): void {
  const p = load(t, epic);
  const b = p.breaks[number - 1];
  if (!b || !why.trim()) throw new Stop('cupola break --let <番号> "<見逃してよい訳>"');
  b.let = why;
  save(t, epic, p);
  say(`壊し方 ${number} は、見逃してよいことにしました: ${why}`);
}
/** 人に一行で知らせる、見逃してよいとした壊し方。 */
export const letOnes = (t: Tower, epic: string) => load(t, epic).breaks.filter((b) => b.let).map((b) => `見逃してよいとした壊し方: ${b.what}（${b.let}）`);
