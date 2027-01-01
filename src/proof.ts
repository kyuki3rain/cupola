/**
 * テストがシナリオの通りかを、二つのやり方で見る。書いた AI とは別の AI が読む（read）。わざと壊して落ちるのを見る（break）。
 * 結果は .git/cupola/proof/ に置く。シナリオの文かテストの中身が変わったら、やり直し。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bodiesOf, codeOf, isAbout, labelOf, partOf, type Test } from "./ael.ts";
import { borrow, compare, dataOf, filesIn, inboxOf, isMore } from "./handoff.ts";
import { changedFiles, type Look, type Side } from "./epic.ts";
import { linesOf, textOf } from "./formats.ts";
import { git, gitOk, lengthOf, run, Stop } from "./run.ts";
import { digest, type Duty, dutiesOf, lastRun, limitOf, type Ran, runTests, shortOf, spentOn, verdict } from "./tests.ts";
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
  /** テストのファイル全体の印。補助の関数が変わったのに気づくため。 */
  file: string;
  at?: { file: string; from: number; body: string };
  /** 入力にする、ほかのプロジェクトから渡されたデータ。 */
  data: string[];
}
interface Break {
  project: string;
  place: string;
  what: string;
  patch: string;
  caught: boolean;
  /** 落ちた組。テストを直したら、もう一度試す。 */
  hit: string[];
  /** 見逃してよいとした理由。 */
  let?: string;
}
interface Proof {
  /** 読んだ結果。`no` は、合っていないと言われた訳。 */
  read: Record<string, { mark: string; no?: string; file: string }>;
  /** 落ちるのを見た、その時の印。 */
  fell: Record<string, string>;
  breaks: Break[];
  /** 最後に出した一覧。答えの番号はこれを指す。 */
  asked: { key: string; mark: string; file: string }[];
}
const fileOf = (t: Tower, epic: string) => join(t.store, "proof", `${epic}.json`);
const load = (t: Tower, epic: string): Proof =>
  existsSync(fileOf(t, epic)) ? JSON.parse(readFileSync(fileOf(t, epic), "utf8")) : { read: {}, fell: {}, breaks: [], asked: [] };
function save(t: Tower, epic: string, p: Proof): void {
  mkdirSync(dirname(fileOf(t, epic)), { recursive: true });
  writeFileSync(fileOf(t, epic), JSON.stringify(p));
}

/** このエピックで足したか変えた、シナリオとテストの組。`all` は、テストのファイルのどこかを変えた組も入れる。 */
function pairsOf(sides: Side[], all = false): Pair[] {
  return sides.flatMap((side) => {
    // 表を回して作るテストは、回す所か補助が変わったら、場所ごとに一つだけ見直す。
    const looped = new Set<string>();
    const ids = [...new Set([...side.now.scenarios, ...side.before.scenarios].map((s) => s.id))];
    const bodies = bodiesOf(side.dir, side.now.scenarios, ids);
    const files = new Set(changedFiles(side));
    // 渡すデータに項目が増えただけなら、前からのシナリオは見直さない。
    const moved = (f: string) => files.has(f) && !isMore(Buffer.from(run("git", ["show", `${side.fork}:./${f}`], side.dir).out), readFileSync(join(side.dir, f)));
    const olds = new Map([...files].map((f) => [f, run("git", ["show", `${side.fork}:./${f}`], side.dir).out]));
    return dutiesOf([side]).flatMap((duty) => {
      const was = side.before.scenarios.find((s) => s.id === duty.scenario.id);
      return duty.tests.flatMap((test) => {
        const old = was && textOf(was) === textOf(duty.scenario) && was.tests.some((t) => labelOf(t) === labelOf(test) && t.place === duty.place);
        const at = bodies(test);
        const file = at?.file ?? test.file;
        const data = dataOf(side.dir, duty.scenario.id);
        const past = at?.rest !== undefined && files.has(file) ? partOf(olds.get(file)!, test.title!, ids) : undefined;
        const loop = at?.rest !== undefined && files.has(file) && !looped.has(`${file} ${duty.place}`) && past?.rest !== at.rest;
        if (loop) looped.add(`${file} ${duty.place}`);
        const same = () => !loop && at && (at.rest === undefined ? olds.get(file)!.includes(at.body) : past?.body === at.body);
        if (old && !data.some(moved) && (!files.has(file) || (!all && same()))) return [];
        const whole = join(side.dir, at?.file ?? test.file);
        const mark = digest(textOf(duty.scenario), at?.body ?? "", ...(loop ? [at!.rest!] : []), ...data.map((f) => readFileSync(join(side.dir, f), "utf8")));
        return [{ side, duty, test, mark, file: existsSync(whole) ? digest(readFileSync(whole, "utf8")) : "", data, key: `${side.project.name} ${duty.scenario.id} ${duty.place} ${labelOf(test)}`, ...(at ? { at } : {}) }];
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
  for (const x of pairsOf(sides, true)) if (p.read[x.key]?.mark === x.mark && p.read[x.key]!.no) gaps.push(`${x.duty.scenario.id}（${x.duty.place}）のテスト ${labelOf(x.test)} が、シナリオと合っていません: ${p.read[x.key]!.no}`);
  p.breaks.forEach((b, i) => {
    if (!b.caught && !b.let) gaps.push(`壊し方 ${i + 1}「${b.what}」（${b.place}）を、つないだテストが見逃しました。テストを直して cupola break --again。動きが変わらないか、約束していない動きだったなら cupola break --let ${i + 1} "<訳>"`);
  });
  const never = pairs.filter((x) => p.fell[x.key] !== x.mark);
  if (never.length) gaps.push(`わざと壊して、テストが落ちるのを見ていない組: ${[...Map.groupBy(never, (x) => x.duty.place)].map(([place, xs]) => `${place}（${[...new Set(xs.map((x) => x.duty.scenario.id))].join("、")}）`).join("、")}（cupola break）`);
  return gaps;
}

// ---- 読む

export function askRead(t: Tower, l: Look, all: boolean, guide: string, say: Say): void {
  const p = load(t, l.name);
  const now = new Set(pairsOf(l.sides).map((x) => x.key));
  const pairs = pairsOf(l.sides, true).filter((x) => {
    const r = p.read[x.key];
    // 「違う」は、補助の関数だけを直した時も読み直す。
    return all || (now.has(x.key) && r?.mark !== x.mark) || (r?.no !== undefined && r.file !== x.file);
  });
  if (pairs.length === 0) return say("読んでいない組はありません（全部を出すなら --all）");
  pairs.sort((a, b) => a.duty.scenario.id.localeCompare(b.duty.scenario.id));
  p.asked = pairs.map(({ key, mark, file }) => ({ key, mark, file }));
  save(t, l.name, p);
  say(guide.trim());
  for (const s of l.sides) say(`\n${s.project.name}: ${s.dir}`);
  for (const id of new Set(pairs.map((x) => x.duty.scenario.id))) {
    const mine = pairs.filter((x) => x.duty.scenario.id === id);
    say(`\n## ${mine[0]!.duty.scenario.title}\n${linesOf(mine[0]!.duty.scenario).map((x) => `  ${x}`).join("\n")}\n`);
    for (const r of new Map(mine.flatMap((x) => x.side.now.rules.filter((r) => x.duty.scenario.keeps.includes(r.id))).map((r) => [r.id, r])).values()) say(`  守る決まり ${r.id}: ${r.text.split("\n").slice(1).join(" ")}\n`);
    for (const x of mine) {
      const place = x.side.now.places.find((o) => o.id === x.duty.place)!;
      say(`${pairs.indexOf(x) + 1}. ${x.duty.place}「${place.title}」 ← ${x.at ? `${x.side.project.name}/${x.at.file}:${x.at.from}` : "見つかりません"} ${labelOf(x.test)}${x.data.length ? `（入力: ${x.data.join("、")}）` : ""}`);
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
    p.read[asked.key] = { mark: asked.mark, file: asked.file, ...(m[2] === "違う" ? { no: m[3]! } : {}) };
  }
  save(t, epic, p);
  const rest = p.asked.filter((a) => p.read[a.key]?.mark !== a.mark).length;
  say(`読んだ結果を ${lines.length} 件書きました。違う: ${no}${rest ? `。答えの無い組: ${rest}` : ""}`);
}

// ---- 壊す

/** 今、製品のどこを壊しているか。途中で強制的に止められて、元に戻せなかった時に気づくため。 */
interface Broken {
  dir: string;
  what: string;
  /** 壊す前のコミット。 */
  from: string;
  /** ファイルごとの、壊す前と壊した後の中身の印。 */
  files: Record<string, { was: string; is: string }>;
  pid: number;
}
const brokenFile = (t: Tower, epic: string) => join(t.store, "proof", `${epic}.broken.json`);
const idOf = (dir: string, file: string) => (existsSync(join(dir, file)) ? git(dir, "hash-object", "--", file) : "");
/** 壊したファイルが、今どうなっているか。`どちらでもない` は、壊した後で誰かが触った。 */
function nowOf(b: Broken): "戻った" | "壊れたまま" | "どちらでもない" {
  const files = Object.entries(b.files).map(([f, { was, is }]) => ({ was, is, now: idOf(b.dir, f) }));
  if (files.every((f) => f.now === f.was)) return "戻った";
  return files.every((f) => f.now === f.was || f.now === f.is) ? "壊れたまま" : "どちらでもない";
}
/** 人がそのまま打てるように。 */
const quoted = (path: string) => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);
const names = (b: Broken) => Object.keys(b.files).map(quoted).join(" ");
const mixed = (t: Tower, epic: string, b: Broken) =>
  `cupola break が「${b.what}」で壊したファイルに、後から別の変更が入っています。消さないように、元に戻していません。git -C ${quoted(b.dir)} diff ${b.from.slice(0, 12)} -- ${names(b)} を見て、壊した所だけを戻してください。戻したら rm ${quoted(brokenFile(t, epic))}`;

/** 壊した所を試し、どう終わっても元に戻す。 */
async function whileBroken<T>(t: Tower, epic: string, dir: string, what: string, say: Say, act: () => Promise<T>): Promise<T> {
  const from = git(dir, "rev-parse", "HEAD");
  const files = Object.fromEntries(brokenIn(dir).map((f) => [f, { was: run("git", ["rev-parse", `${from}:./${f}`], dir).out.trim(), is: idOf(dir, f) }]));
  const b: Broken = { dir, what, from, files, pid: process.pid };
  mkdirSync(dirname(brokenFile(t, epic)), { recursive: true });
  writeFileSync(brokenFile(t, epic), JSON.stringify(b));
  try {
    return await act();
  } finally {
    // 流している間に、ほかの人や AI が書いたものは消さない。
    if (nowOf(b) === "壊れたまま") git(dir, "restore", `--source=${from}`, "--staged", "--worktree", "--", ...Object.keys(files));
    if (nowOf(b) !== "戻った") throw new Stop(mixed(t, epic, b));
    rmSync(brokenFile(t, epic));
    say("  壊した所は元に戻しました");
  }
}
/** その番号で、cupola break が動いているか。番号は使い回される。 */
function isBreaking(pid: number): boolean {
  const r = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  if (!r.error && !r.stderr) return /\bbreak\b/.test(r.stdout);
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
/** 壊した所が残っているか、今まさに壊して確かめている時の、知らせる文。 */
export function stillBroken(t: Tower, epic: string): string | undefined {
  const file = brokenFile(t, epic);
  if (!existsSync(file)) return undefined;
  const b = JSON.parse(readFileSync(file, "utf8")) as Broken;
  if (isBreaking(b.pid)) return `cupola break が「${b.what}」を壊して確かめています。終わるまで待ってください`;
  const now = existsSync(b.dir) ? nowOf(b) : "戻った";
  if (now === "壊れたまま") return `cupola break が途中で止められ、「${b.what}」で壊した所が残っています。戻してください: git -C ${quoted(b.dir)} restore --source=${b.from.slice(0, 12)} --staged --worktree -- ${names(b)}`;
  if (now === "どちらでもない") return mixed(t, epic, b);
  rmSync(file);
  return undefined;
}

/** 今の壊した中身でテストを流し、つないだテストが落ちたかを見る。最後まで流れず、どちらとも言えなければ `caught` は無い。 */
async function tryBreak(l: Look, side: Side, pairs: Pair[], place: string, say: Say): Promise<{ caught?: boolean; hit: string[]; fell: Record<string, string> }> {
  const go = async (side: Side) => {
    const limit = limitOf(side.project, spentOn(l.tower, l.name, side.project.name));
    say(`${side.project.name} のテストを流しています（上限 ${lengthOf(limit)}）`);
    const r = await runTests(side, limit);
    if (r.late) say(`✗ 時間切れ: ${side.project.name} のテストが ${lengthOf(limit)}たっても終わらないので、止めました。落ちたとも見逃したとも数えません。壊したせいで終わらないなら、終わる壊し方に変えてください。もっとかかるテストなら、.cupola/config.yaml の ${side.project.name} に timeout: <秒> を書いてください`);
    return r;
  };
  const r = await go(side);
  if (r.late) return { hit: [], fell: {} };
  const ran = r.ran ?? [];
  if (!ran.some((x) => x.status === "passed"))
    throw new Stop(`通ったテストが一つもありません。動かなくなる壊し方（文法の間違いなど）では、何も分かりません\n${r.out.split("\n").slice(-12).join("\n")}`);
  const downIn = (side: Side, ran: Ran[]) => {
    const bodies = bodiesOf(side.dir, side.now.scenarios);
    return dutiesOf([side]).flatMap((d) => d.tests.filter((x) => verdict(x, bodies(x)?.body ?? "", ran)?.kind === "failed").map((x) => ({ d, x })));
  };
  const down = downIn(side, ran);
  // 自分のテストは通っても、渡すデータを受け取る側が落ちることがある。
  const far: string[] = [];
  let late = false;
  for (const [to, sent] of down.some(({ d }) => d.place === place) ? [] : r.sent) {
    const there = l.sides.find((s) => s.project.name === to);
    const gaps = there ? compare(sent, filesIn(inboxOf(there.dir, side.project.name))).filter((g) => g.is) : [];
    if (!there || gaps.length === 0) continue;
    const got = await borrow(there.dir, side.project.name, gaps, () => go(there));
    late ||= got.late;
    const theirs = downIn(there, got.ran ?? []);
    down.push(...theirs);
    if (theirs.length) far.push(`${to} の ${some([...new Set(theirs.map(({ d }) => d.scenario.id))])}`);
  }
  const fell: Record<string, string> = {};
  for (const { d, x } of down) {
    const pair = pairs.find((o) => o.side.project.name === d.side.project.name && o.duty.scenario.id === d.scenario.id && o.duty.place === d.place && labelOf(o.test) === labelOf(x));
    if (!pair) continue;
    fell[pair.key] = pair.mark;
  }
  const here = [...new Set(down.filter(({ d }) => d.place === place).map(({ d }) => d.scenario.id))];
  const there = [...new Set(down.filter(({ d }) => d.place !== place).map(({ d }) => `${d.scenario.id}（${d.place}）`))];
  const others = shortOf(ran);
  const also = others.length ? `（ほかで落ちたテスト: ${others.join("、")}）` : "";
  const caught = here.length + far.length > 0;
  const bodies = bodiesOf(side.dir, side.now.scenarios);
  const cut = caught ? [] : dutiesOf([side]).filter((d) => d.place === place && d.tests.some((x) => verdict(x, bodies(x)?.body ?? "", ran)?.kind === "none")).map((d) => d.scenario.id);
  if (cut.length) say(`✗ ${place} につないだテストが、最後まで流れませんでした: ${some([...new Set(cut)])}${also}。落ちたとも見逃したとも数えません。壊したせいでテストのファイルごと止まったなら、そうならない壊し方に変えてください`);
  else if (!late) say(here.length ? `✓ ${place} のテストが落ちました: ${some(here)}` : far.length ? `✓ ${place} のテストは通りますが、渡したデータで落ちました: ${far.join("、")}` : `✗ ${place} につないだテストは、どれも落ちません${also}`);
  if (there.length) say(`  ほかの場所でも（その場所の分に数えます）: ${some(there)}`);
  return { ...(cut.length || (late && !caught) ? {} : { caught }), hit: Object.keys(fell), fell };
}

/** 壊した所が残っている間は、試しても流しても、何も分からない。 */
export function mustBeWhole(t: Tower, epic: string): void {
  const why = stillBroken(t, epic);
  if (why) throw new Stop(why);
}

/** テストの通ったコミットからの差分を、壊し方として試し、元に戻す。 */
export async function breakIt(t: Tower, l: Look, place: string, what: string, say: Say): Promise<boolean> {
  mustBeWhole(t, l.name);
  const side = l.sides.find((s) => s.now.places.some((p) => p.id === place));
  if (!side) throw new Stop(`場所 ${place} がありません。場所の id は ${l.sides.flatMap((s) => s.now.places.map((p) => p.id)).join("、")}`);
  const files = changedSince(side.dir);
  if (files.length === 0) throw new Stop(`先に ${side.dir} で、製品のコードを一か所だけ壊してください`);
  if (lastRun(l.tower, l.name, l.sides, true) !== "通った") throw new Stop("壊す前の中身をコミットし、cupola test を通してからにしてください。壊した所をいったん戻す必要があります");
  const pairs = pairsOf(l.sides);
  const tests = new Set(side.now.scenarios.flatMap((s) => s.tests.map((x) => x.file)));
  const wrong = files.filter((f) => /^\.(ael|cupola)\//.test(f) || tests.has(f) || !gitOk(side.dir, "cat-file", "-e", `HEAD:./${f}`));
  if (wrong.length) throw new Stop(`壊すのは、もうある製品のコードだけです: ${wrong.join("、")}`);
  // git() は終わりの空行を落とすので、使わない。
  const patch = run("git", ["diff", "--binary", "--relative", "HEAD"], side.dir).out;
  const { caught, hit, fell } = await whileBroken(t, l.name, side.dir, what, say, () => tryBreak(l, side, pairs, place, say));
  // テストを流している間に、読んだ答えが入ることがあるので、書く直前に読む。
  const p = load(t, l.name);
  Object.assign(p.fell, fell);
  if (caught !== undefined) {
    const one = { project: side.project.name, place, what, patch, caught, hit };
    const old = p.breaks.findIndex((b) => b.place === place && (b.what === what || b.patch === patch));
    if (old < 0) p.breaks.push(one);
    else p.breaks[old] = one;
    if (!caught) say(`  壊し方 ${p.breaks.indexOf(one) + 1} として覚えました`);
  }
  save(t, l.name, p);
  const code = codeOf(side.dir, [place]).found.map((f) => f.file);
  if (code.length && !files.some((f) => code.includes(f))) say(`  壊したファイルは、${place} につないだコードの外です（${files.join("、")}）。部品なら、場所の code に足してください`);
  return caught ?? false;
}
const prefixOf = (dir: string) => git(dir, "rev-parse", "--show-prefix");
/** 新しいファイルも入れて、コミットしていないもの。git status は、リポジトリの根からの道で言う。 */
const changedSince = (dir: string) => git(dir, "status", "--porcelain", "-z", "--no-renames", "--", ".").split("\0").filter(Boolean).map((l) => l.slice(3 + prefixOf(dir).length));
/** 前からあるファイルで、コミットから変わったもの。 */
const brokenIn = (dir: string) => git(dir, "diff", "--name-only", "--no-renames", "-z", "--relative", "HEAD").split("\0").filter(Boolean);

/** 見逃した壊し方と、直したテストが前に落ちた壊し方を、もう一度試す。 */
export async function breakAgain(t: Tower, l: Look, say: Say): Promise<boolean> {
  mustBeWhole(t, l.name);
  if (l.sides.some((x) => changedSince(x.dir).length) || lastRun(l.tower, l.name, l.sides, true) !== "通った") throw new Stop("直した中身をコミットし、cupola test を通してからにしてください");
  const p = load(t, l.name);
  const pairs = pairsOf(l.sides);
  const stale = (key: string) => pairs.some((x) => x.key === key && p.fell[key] !== x.mark);
  let ok = true;
  let tried = 0;
  for (const [i, b] of p.breaks.entries()) {
    if (b.let || (b.caught && !b.hit.some(stale))) continue;
    const side = l.sides.find((s) => s.project.name === b.project);
    if (!side) continue;
    tried++;
    say(`壊し方 ${i + 1}「${b.what}」（${b.place}）`);
    const file = join(dirname(fileOf(t, l.name)), "patch");
    writeFileSync(file, b.patch);
    // サブフォルダでは、--directory が無いと、何もせずに成功する。
    if (run("git", ["apply", `--directory=${prefixOf(side.dir)}`, file], side.dir).code !== 0) {
      ok = false;
      say(`✗ 今のコードには当てられません。同じように壊して、同じ場所と同じ説明で cupola break を打てば、置き換わります`);
      continue;
    }
    const { caught, hit, fell } = await whileBroken(t, l.name, side.dir, b.what, say, () => tryBreak(l, side, pairs, b.place, say));
    const q = load(t, l.name);
    if (caught !== undefined) Object.assign(q.breaks[i]!, { caught, hit });
    Object.assign(q.fell, fell);
    Object.assign(p.fell, fell);
    save(t, l.name, q);
    ok &&= caught ?? false;
  }
  if (tried === 0) say("もう一度試す壊し方はありません");
  return ok;
}

export function letBreak(t: Tower, epic: string, number: number, why: string, say: Say): void {
  const p = load(t, epic);
  const b = p.breaks[number - 1];
  if (!b || !why.trim()) throw new Stop('cupola break --let <番号> "<見逃してよい訳>"');
  b.let = why;
  save(t, epic, p);
  say(`壊し方 ${number} は、見逃してよいことにしました: ${why}`);
}

/** 前からあるテストのファイルで、つないだテストの外の行を変えたもの。補助の関数を緩めると、前からのテストが黙って甘くなる。 */
export function looseEdits(sides: Pick<Side, "dir" | "fork" | "now" | "before">[]): string[] {
  const depth = (l: string) => /^\s*/.exec(l)![0].length;
  return sides.flatMap((side) => {
    const bodies = bodiesOf(side.dir, side.now.scenarios);
    const tests = side.before.scenarios.flatMap((s) => s.tests);
    return changedFiles(side).filter((file) => {
      if (!tests.some((t) => (bodies(t)?.file ?? t.file) === file)) return false;
      const old = run("git", ["show", `${side.fork}:./${file}`], side.dir).out.split("\n");
      const bound = tests.flatMap((t) => {
        const first = bodies(t)?.file === file && bodies(t)!.body.split("\n")[0];
        const from = first ? old.indexOf(first) : -1;
        if (from < 0) return [];
        const to = old.findIndex((l, i) => i > from && l.trim() !== "" && depth(l) <= depth(old[from]!));
        return [{ from, to: to < 0 ? old.length : to }];
      });
      const ids = [...side.before.scenarios, ...side.now.scenarios].map((s) => s.id);
      old.forEach((l, i) => isAbout(l, ids) && bound.push({ from: i, to: i }));
      const out = (i: number) => !bound.some((b) => b.from <= i && i <= b.to);
      return [...git(side.dir, "diff", "-U0", "--relative", side.fork, "--", file).matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)].some(([, at, n]) => {
        // 足しただけなら、字下げの中に入れた時だけ。外に足したのは新しいテスト。
        if (n === "0") return out(Number(at)) && depth(old[Number(at)] ?? "") > 0;
        return old.slice(Number(at) - 1, Number(at) - 1 + Number(n ?? 1)).some((l, i) => l.trim() !== "" && out(Number(at) - 1 + i));
      });
    });
  });
}

/** 止めはしないが、知らせること。 */
export function proofTells(t: Tower, epic: string, sides: Side[]): string[] {
  const p = load(t, epic);
  const loose = looseEdits(sides);
  const moved = [...new Set(pairsOf(sides).filter((x) => p.read[x.key]?.mark === x.mark && p.read[x.key]!.file !== x.file).map((x) => x.at?.file ?? x.test.file))].filter((f) => !loose.includes(f));
  return [
    ...(loose.length ? [`つないだテストの外で、前からある行が変わっています（${loose.join("、")}）。いくつものテストが使う補助なら、緩めていないかを cupola read --all で読んでもらってください`] : []),
    ...(moved.length ? [`別の AI が読んだ後で、テストのファイルのほかの所が変わっています（${moved.join("、")}）。いくつものテストが使う補助を変えたなら、cupola read --all で全部を読み直してもらってください`] : []),
    ...p.breaks.filter((b) => b.let).map((b) => `見逃してよいとした壊し方: ${b.what}（${b.let}）`),
  ];
}
