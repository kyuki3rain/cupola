/** エピックがどの段にいて、何が足りないかを、ファイルと git から毎回計算する。どこにも覚えない。 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkModel, codeOf, type Decision, EMPTY, type Model, readModel, readModelAt } from "./ael.ts";
import { featuresAt, featuresIn, type Kept } from "./features.ts";
import {
  DEEP,
  type Epic,
  type Handover,
  type Item,
  markOf,
  parseEpic,
  parseHandover,
  plain,
  sameSteps,
} from "./formats.ts";
import { git, gitOk, run } from "./run.ts";
import { lastRun } from "./scenarios.ts";
import { forkOf, homeOf, isOpen, isOurs, openTower, placeOf, type Project, type Tower, treeOf } from "./tower.ts";
import { isDoc, isImport, isTest, looseOf } from "./where.ts";
import { saidIn, wordsOf } from "./words.ts";

export const STAGES = ["触る", "組み込む", "深掘りする", "作り直す", "仕上げる"] as const;
export type Stage = (typeof STAGES)[number];

/** エピックの中の、一つのプロジェクト。 */
export interface Side {
  project: Project;
  dir: string;
  fork: string;
  now: Model;
  before: Model;
}
export interface Look {
  name: string;
  tree: string;
  /** エピックのワークツリーから読んだ監視塔。 */
  tower: Tower;
  epic: Epic;
  handover?: Handover;
  sides: Side[];
  features: Kept[];
  stage: Stage;
  /** 先へ進む前に直すこと。 */
  todo: string[];
  /** 人に一行で知らせること。 */
  tell: string[];
  /** 人の言葉の引用を確かめられたか。 */
  heard: boolean;
}

export const epicFile = (tree: string, name: string, file: string) => join(tree, ".cupola/epics", name, file);

export function look(t: Tower, name: string): Look {
  const tree = treeOf(t, name, "epic");
  const tower = openTower(tree);
  const words = wordsOf(t);
  const todo: string[] = [];
  const tell: string[] = [];

  const epic = parseEpic(readFileSync(epicFile(tree, name, "epic.md"), "utf8"));
  const file = epicFile(tree, name, "handover.feature");
  const handover = existsSync(file) ? parseHandover(readFileSync(file, "utf8")) : undefined;
  const h = handover?.value;
  const wrong = [...epic.errors.map((e) => `epic.md: ${e}`), ...(handover?.errors ?? []).map((e) => `handover.feature: ${e}`)];
  if (!existsSync(join(tree, `.cupola/cases/${epic.value.case}.md`)))
    wrong.push(`ケース ${epic.value.case} がありません（.cupola/cases/${epic.value.case}.md）`);

  // 人の決定は、本人の発言に遡れる時だけ。
  const quoted = [
    ...epic.value.does,
    ...epic.value.doesNot,
    ...(h ? [...h.requirements, ...h.looks, ...h.decisions, ...h.goneDecisions] : []),
  ].filter((i) => i.by === "人");
  if (words.length === 0) tell.push("この端末には人の発言の記録が無いので、[人] の引用は確かめていません");
  else
    for (const i of quoted) {
      if (!saidIn(words, i.because))
        wrong.push(`[人]「${i.text}」の引用「${i.because}」が、人の発言に見つかりません。本人の言葉でなければ [AI] にしてください`);
      if (i.why && !saidIn(words, i.why))
        wrong.push(`[人]「${i.text}」の理由「${i.why}」が、人の発言に見つかりません。本人が言っていなければ、理由は書かないでください`);
    }

  // プロジェクトの設定は、エピックの中で足したものが先。
  const sides = projectsOf({ ...t, projects: tower.projects }, tree, epic.value, wrong).map((project): Side => {
    const dir = placeOf(t, tree, project);
    const fork = forkOf(dir, project.base);
    return { project, dir, fork, now: EMPTY, before: EMPTY };
  });
  for (const s of sides) {
    try {
      s.now = readModel(s.dir);
    } catch (e) {
      wrong.push((e as Error).message);
    }
    try {
      s.before = readModelAt(s.dir, s.fork);
    } catch (e) {
      wrong.push(`${s.project.name} の、エピックを始める前の .ael が読めないので、人の決定が変わっていないかを確かめられません。${s.project.base} で直し、エピックに取り込んでください\n${(e as Error).message}`);
    }
  }
  // 同じリポジトリの中の、対象でないプロジェクト。下で見るのは対象だけなので、黙って通ってしまう。
  for (const p of tower.projects.filter((p) => existsSync(join(tree, p.path)) && isOurs(t, p) && !sides.some((s) => s.project.name === p.name))) {
    const dir = placeOf(t, tree, p);
    if (changedFiles({ dir, fork: forkOf(dir, p.base) }).some((f) => f.startsWith(".ael/")))
      wrong.push(`対象でない ${p.name} の .ael が変わっています。epic.md の「- 対象:」に ${p.name} を足すか、元に戻してください`);
  }
  const features = featuresIn(tree);
  const result = (stage: Stage, more: string[]): Look => ({
    name,
    tree,
    tower,
    epic: epic.value,
    ...(h ? { handover: h } : {}),
    sides,
    features,
    stage,
    todo: [...todo, ...more],
    tell,
    heard: words.length > 0,
  });
  if (wrong.length) return result(h?.agreement ? "組み込む" : "触る", wrong);

  const oldFeatures = featuresAt(tree, forkOf(tree, t.base));
  if (epic.value.model) {
    tell.push(...staleScenarios(sides, features, oldFeatures));
    const open = agreementGaps(h);
    if (open.length) return result("触る", open);
    if (words.length && !saidIn(words, h!.agreement!.words))
      return result("触る", [`合意の引用「${h!.agreement!.words}」が、人の発言に見つかりません`]);
    const woven = [
      ...scenarioGaps(h!, features, oldFeatures, sides, t.projects),
      ...ruleGaps(sides, features),
      ...elsewhere(t, sides),
      ...decisionGaps(h!, t, sides, tell),
    ];
    if (woven.length) return result("組み込む", woven);
    if (h!.corners.length === 0)
      return result("深掘りする", ["触らなかった場面（空、重なり、失敗など）を「深掘り:」に書いてください"]);
  } else {
    const moved = sides.some((s) => changedRules(s).length || changedDecisions(s).length);
    if (moved || changedScenarios(features, oldFeatures).length)
      return result("組み込む", ["決まりかシナリオが変わっています。epic.md を「モデル: かかる」にして、合意から通してください"]);
    for (const s of sides) for (const l of touchedPlaces(s)) tell.push(l);
  }

  if (sides.every((s) => !codeChanged(s))) return result("作り直す", ["まだ実装の変更がありません（cupola build）"]);
  const built = sides.flatMap((s) => [
    ...anchorGaps(s),
    ...(s.now.places.length && !s.project.scenarios && features.length
      ? [`${s.project.name} にシナリオを流すコマンドがありません（.cupola/config.yaml の scenarios）`]
      : []),
    ...(existsSync(join(s.dir, ".ael")) ? checkSide(s) : []),
  ]);
  const ran = lastRun(tower, name, sides);
  if (ran !== "通った") built.push(ran === "落ちた" ? "シナリオかテストが落ちています（cupola test）" : "今の中身で cupola test を通してください");
  if (built.length) return result("作り直す", built);
  for (const s of sides) tell.push(...sizes(s), ...strays(s, features));
  return result("仕上げる", [
    ...(h?.later ?? []).filter((l) => !l.done).map((l) => `後で直すこと: ${l.text}`),
    ...mergeGaps(t, reposOf(t, tree, sides)),
  ]);
}

/** マージする時に動かすリポジトリ。 */
export interface Repo {
  home: string;
  at: string;
  base: string;
}
export const reposOf = (t: Tower, tree: string, sides: Side[]): Repo[] => [
  { home: t.root, at: tree, base: t.base },
  ...sides.filter((s) => !isOurs(t, s.project)).map((s) => ({ home: homeOf(t, s.project), at: s.dir, base: s.project.base })),
];

/** マージできない訳。人に聞く前に分かるように、仕上げの段で見る。 */
function mergeGaps(t: Tower, repos: Repo[]): string[] {
  const dirty = (dir: string, ...more: string[]) => git(dir, "status", "--porcelain", ...more).split("\n").filter(Boolean).map((l) => l.slice(3));
  return repos.flatMap(({ home, at, base }) => {
    const mine = dirty(at);
    const theirs = dirty(home, "--untracked-files=no");
    const on = git(home, "branch", "--show-current");
    return [
      ...(mine.length ? [`エピックにコミットしていない変更があります（${at}）: ${mine.join("、")}`] : []),
      ...(gitOk(at, "merge-base", "--is-ancestor", base, "HEAD") ? [] : [`${base} が先へ進んでいます。${at} に ${base} をマージし、cupola test を通してください`]),
      ...(on === base ? [] : [`${home} が ${base} ではなく ${on || "枝の無い所"} にいます`]),
      ...(theirs.length ? [`${home} の ${base} に、コミットしていない変更があります。人のものなら、どうするかを聞いてください: ${theirs.join("、")}`] : []),
    ];
  });
}

function projectsOf(t: Tower, tree: string, epic: Epic, wrong: string[]): Project[] {
  const names = epic.projects.length ? epic.projects : t.projects.length === 1 ? [t.projects[0]!.name] : [];
  if (names.length === 0) wrong.push("epic.md の「- 対象:」に、触るプロジェクトを書いてください");
  return names.flatMap((n) => {
    const p = t.projects.find((x) => x.name === n);
    if (!p) wrong.push(`対象の ${n} は .cupola/config.yaml にありません`);
    else if (!isOpen(t, tree, p)) wrong.push(`${n} のワークツリーがまだありません（cupola epic で同じエピックをもう一度開く）`);
    else return [p];
    return [];
  });
}

function agreementGaps(h?: Handover): string[] {
  if (!h) return ["プロトタイプを触ってもらい、合意したことを handover.feature に書いてください"];
  if (h.requirements.length === 0) return ["要件: がありません"];
  if (h.scenarios.length === 0) return ["シナリオがありません"];
  if (!h.agreement) return ["人に触ってもらい、合意を cupola agree で書いてください"];
  if (h.agreement.mark !== markOf(h))
    return ["合意の後で、要件、見せ方、シナリオのどれかが変わっています。変わった所をもう一度触ってもらってください"];
  return [];
}

const find = <T extends { name: string }>(all: T[], name: string) => all.find((s) => plain(s.name) === plain(name));

function changedScenarios(now: Kept[], old: Kept[]) {
  return [
    ...now.flatMap((s) => {
      const was = find(old, s.name);
      return !was ? [{ name: s.name, how: "足した" }] : sameSteps(s, was) ? [] : [{ name: s.name, how: "変えた" }];
    }),
    ...old.filter((s) => !find(now, s.name)).map((s) => ({ name: s.name, how: "消した" })),
  ];
}

function scenarioGaps(h: Handover, now: Kept[], old: Kept[], sides: Side[], projects: Project[]): string[] {
  const gaps: string[] = [];
  const rules = new Set(sides.flatMap((s) => s.now.rules.map((r) => r.id)));
  const names = now.map((s) => plain(s.name));
  for (const s of now) if (names.indexOf(plain(s.name)) !== names.lastIndexOf(plain(s.name)))
    gaps.push(`features に同じ名前のシナリオが二つあります: ${s.name}`);
  for (const s of h.scenarios) {
    const kept = find(now, s.name);
    if (!kept) gaps.push(`シナリオ「${s.name}」がまだ .cupola/features/ にありません`);
    else if (!sameSteps(s, kept))
      gaps.push(`シナリオ「${s.name}」が、合意した中身と違います。合意の通りに直すか、触る所からやり直してください`);
    else if (!kept.tags.some((x) => rules.has(x)))
      gaps.push(`シナリオ「${s.name}」に、守っている決まりのタグ（@決まりの id）がありません`);
  }
  const known = new Set([...rules, ...projects.map((p) => p.name), ...sides.flatMap((s) => s.now.places.map((p) => p.id)), DEEP]);
  for (const c of changedScenarios(now, old)) {
    const told = c.how === "消した" ? h.goneScenarios.some((n) => plain(n) === plain(c.name)) : find(h.scenarios, c.name);
    if (!told)
      gaps.push(
        `シナリオ「${c.name}」を${c.how}ことが、引き継ぎテキストにありません。頼まれた変更なら${c.how === "消した" ? "「なくなるシナリオ:」に" : ""}書き、違えば戻してください`,
      );
    for (const x of find(now, c.name)?.tags ?? [])
      if (!known.has(x)) gaps.push(`シナリオ「${c.name}」のタグ @${x} に当たる決まりがありません`);
  }
  for (const n of h.goneScenarios) if (find(now, n)) gaps.push(`なくなるはずのシナリオ「${n}」がまだ残っています`);
  return gaps;
}

const changedRules = (s: Side) =>
  [
    ...s.now.rules.filter((r) => s.before.rules.find((o) => o.id === r.id)?.text !== r.text),
    ...s.before.rules.filter((o) => !s.now.rules.some((r) => r.id === o.id)),
  ].map((r) => r.id);

/** 決まりを変えたのに、変えていないシナリオ。今も正しいかは、読まないと分からない。 */
function staleScenarios(sides: Side[], now: Kept[], old: Kept[]): string[] {
  const moved = new Set(changedScenarios(now, old).map((c) => c.name));
  const changed = new Set(sides.flatMap((s) => changedRules(s)));
  const stale = now.filter((s) => !moved.has(s.name) && s.tags.some((x) => changed.has(x)));
  return stale.length ? [`決まりを変えましたが、変えていないシナリオがあります。今も正しいか読んでください: ${stale.map((s) => `「${s.name}」`).join("")}`] : [];
}

function ruleGaps(sides: Side[], features: Kept[]): string[] {
  const gaps: string[] = [];
  const seen = new Map<string, [string, string]>();
  for (const s of sides) {
    const changed = new Set(changedRules(s));
    for (const r of s.now.rules) {
      const other = seen.get(r.id);
      if (other && other[1] !== r.text)
        gaps.push(`決まり ${r.id} の文が ${other[0]} と ${s.project.name} で違います。同じ決まりなら同じ文に、違う決まりなら id を分けてください`);
      seen.set(r.id, other ?? [s.project.name, r.text]);
      if (!changed.has(r.id)) continue;
      if (!s.now.places.some((p) => p.rules.includes(r.id)))
        gaps.push(`決まり ${r.id} を使う場所が ${s.project.name} にありません（Operation の satisfies か preserves）`);
      if (!r.covered && !features.some((f) => f.tags.includes(r.id)))
        gaps.push(`決まり ${r.id} を確かめるものがありません。シナリオに @${r.id} を付けるか、AEL の verified_by か Gap を書いてください`);
    }
  }
  return gaps;
}

/** 変えた決まりを、対象の外のプロジェクトも使っていないか。 */
function elsewhere(t: Tower, sides: Side[]): string[] {
  const others = t.projects.filter((p) => !sides.some((s) => s.project.name === p.name));
  if (others.length === 0) return [];
  const changed = new Map(sides.flatMap((s) => changedRules(s).map((id) => [id, s.now.rules.find((r) => r.id === id)?.text])));
  return others.flatMap((p) =>
    readModel(homeOf(t, p))
      .rules.filter((r) => changed.has(r.id) && changed.get(r.id) !== r.text)
      .map((r) => `変えた決まり ${r.id} を ${p.name} も使っています。epic.md の「- 対象:」に ${p.name} を足し、cupola epic でもう一度開いてください`),
  );
}

const sameDecision = (a: Decision, b: Decision) =>
  a.by === b.by && plain(a.statement) === plain(b.statement) && plain(a.words ?? "") === plain(b.words ?? "");
const changedDecisions = (s: Side) =>
  s.before.decisions.flatMap((was) => {
    const is = s.now.decisions.find((d) => d.id === was.id);
    return is && sameDecision(is, was) ? [] : [{ was, is }];
  });

/** 一つの決定の id を、二行以上が指している所。AEL には一つしか残らない。 */
export function doubled(h: Handover, rules: { has(id: string): boolean }): string[] {
  const ids = [...h.requirements, ...h.looks, ...h.decisions].flatMap((i) => (i.to && i.to !== "なし" && !rules.has(i.to) ? [i.to] : []));
  return [...new Set(ids.filter((id, n) => ids.indexOf(id) !== n))].map(
    (id) => `決定 ${id} を指す行が二つ以上あります。一つの決定なら一行にまとめ、別の決定なら id を分けてください`,
  );
}

function decisionGaps(h: Handover, t: Tower, sides: Side[], tell: string[]): string[] {
  const all = sides.flatMap((s) => s.now.decisions);
  const rules = new Set(sides.flatMap((s) => s.now.rules.map((r) => r.id)));
  const gaps = doubled(h, rules);
  // 同じ id の決定は、どのプロジェクトでも同じ中身。
  const others = t.projects.filter((p) => !sides.some((s) => s.project.name === p.name));
  const shared = [
    ...sides.map((s) => ({ name: s.project.name, decisions: s.now.decisions })),
    ...others.map((p) => ({ name: p.name, decisions: readModel(homeOf(t, p)).decisions })),
  ];
  shared.forEach((a, i) => {
    for (const b of shared.slice(i + 1))
      for (const d of a.decisions) {
        const e = b.decisions.find((x) => x.id === d.id);
        if (e && !sameDecision(d, e) && i < sides.length) gaps.push(`決定 ${d.id} の中身が ${a.name} と ${b.name} で違います`);
      }
  });
  const mine = [...h.requirements, ...h.looks, ...h.decisions];
  const check = (i: Item) => {
    if (!i.to) return gaps.push(`「${i.text}」に、AEL の決定の id がありません（→ id。組み込まない AI の決定なら → なし）`);
    if (h.requirements.includes(i) && rules.has(i.to)) {
      if (i.by === "人") gaps.push(`人の要件「${i.text}」は、決まりではなく決定の id につないでください。本人の言葉が AEL に残りません`);
      return;
    }
    if (i.to === "なし") {
      if (i.by === "人") gaps.push(`人の決定「${i.text}」は、AEL に残してください（→ なし にはできません）`);
      return;
    }
    const d = all.find((x) => x.id === i.to);
    if (!d) gaps.push(`決定 ${i.to} が AEL にありません（「${i.text}」）`);
    else if (d.by !== i.by) gaps.push(`決定 ${i.to} の by が「${d.by ?? "なし"}」ですが、引き継ぎテキストでは「${i.by}」です`);
    else if (i.by === "人" && plain(d.words ?? "") !== plain(i.because))
      gaps.push(`決定 ${i.to} の words が、引き継ぎテキストの引用「${i.because}」と違います`);
    else if (i.why && plain(d.rationale ?? "") !== plain(i.why))
      gaps.push(`決定 ${i.to} の rationale が、引き継ぎテキストにある本人の理由「${i.why}」と違います`);
  };
  for (const i of mine) check(i);
  const asked = new Set(mine.filter((i) => i.by === "人").map((i) => i.to));
  const gone = new Map(h.goneDecisions.filter((i) => i.by === "人").map((i) => [i.to, i.because]));
  for (const s of sides) {
    for (const { was, is } of changedDecisions(s)) {
      const what = `${was.id}「${was.statement}」`;
      if (was.by !== "人")
        tell.push(is ? `AI の決定を変えました: ${what} → 「${is.statement}」` : `AI の決定をやめました: ${what}`);
      else if (is ? !asked.has(was.id) : !gone.has(was.id))
        gaps.push(
          `人の決定 ${what}（「${was.words}」）を${is ? "変えて" : "消して"}います。本人に聞き、${is ? `答えを [人] … → ${was.id}` : `「なくなる決定:」に [人] … → ${was.id}`} と書いてください`,
        );
      else if (plain(was.words ?? "") === plain((is ? is.words : gone.get(was.id)) ?? "") && plain(was.statement) !== plain(is?.statement ?? ""))
        gaps.push(`人の決定 ${what}を、前と同じ言葉「${was.words}」のまま${is ? "変えて" : "消して"}います。本人に聞き直し、その答えを引用してください`);
    }
    for (const d of s.now.decisions)
      if (!d.by && !s.before.decisions.some((o) => o.id === d.id))
        gaps.push(`決定 ${d.id} に by がありません。decided.Decided で書いてください`);
  }
  return gaps;
}

function anchorGaps(s: Side): string[] {
  const places = s.now.places.filter((p) => p.id.includes("::"));
  return [
    ...places.filter((p) => p.anchors.length === 0).map((p) => `場所 ${p.id} がコードにつながっていません（impl.Bind の code）`),
    ...codeOf(s.dir, places.map((p) => p.id)).lost.map((l) => `場所 ${l} のコードが見つかりません。AEL が読めない言語なら impl.file でつないでください`),
  ];
}

function checkSide(s: Side): string[] {
  if (!s.project.check) return checkModel(s.dir).map((m) => `${s.project.name}: ${m}`);
  const r = run("sh", ["-c", s.project.check], s.dir);
  return r.code === 0 ? [] : [`${s.project.name}: ${s.project.check} が通りません\n${(r.out + r.err).trim()}`];
}

/** ベースから変わったファイル。まだコミットしていないものも入る。 */
export function changedFiles(s: Pick<Side, "dir" | "fork">): string[] {
  return [
    ...git(s.dir, "diff", "--name-only", "--relative", s.fork).split("\n"),
    ...git(s.dir, "ls-files", "--others", "--exclude-standard").split("\n"),
  ].filter(Boolean);
}
const codeChanged = (s: Side) => changedFiles(s).some((f) => !/^\.(cupola|ael|claude|quintael)\//.test(f));

/** ファイルごとの、変わった行の数。頼んでいない大きな変更に、人が気づけるように。 */
function sizes(s: Side): string[] {
  const files = git(s.dir, "diff", "--numstat", "--relative", s.fork, "--", ".", ":(exclude).cupola", ":(exclude).ael")
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\t"));
  for (const f of git(s.dir, "ls-files", "--others", "--exclude-standard", "--", ".", ":(exclude).cupola", ":(exclude).ael").split("\n").filter(Boolean))
    files.push([String(readFileSync(join(s.dir, f), "utf8").split("\n").length), "0", f]);
  return files.length ? [`${s.project.name} で変わった所: ${files.map(([a, d, f]) => `${f} +${a} -${d}`).join("、")}`] : [];
}

/** この変更で足した行と、消した所のすぐ後の行。 */
function movedLines(s: Side): Set<string> {
  const moved = new Set<string>();
  let file = "";
  let line = 0;
  for (const l of git(s.dir, "diff", "-U0", "--relative", s.fork).split("\n")) {
    if (l.startsWith("+++ ")) file = l.slice(6);
    else if (l.startsWith("@@")) {
      line = Number(/\+(\d+)/.exec(l)?.[1]);
      moved.add(`${file}:${line}`);
    }
    else if (l.startsWith("+")) moved.add(`${file}:${line++}`);
  }
  return moved;
}

/** この変更で足した行のうち、決まりに触れていそうなのに、どの場所にも入っていないもの。 */
function strays(s: Side, features: Kept[]): string[] {
  const added = movedLines(s);
  const { hits, likes } = looseOf(s.dir, s.now, s.now.rules, features);
  const loose = [
    ...hits.filter((h) => added.has(`${h.file}:${h.line}`) && !isTest(h.file) && !isDoc(h.file) && !isImport(h)).map((h) => `${h.file}:${h.line}（${h.clue}）`),
    ...likes.filter((l) => l.lines.filter((n) => added.has(`${l.file}:${n}`)).length * 2 > l.lines.length).map((l) => `${l.file}:${l.from}-${l.to}（${l.names.slice(0, 4).join("、")}）`),
  ];
  return loose.length
    ? [`${s.project.name} に足した所で、決まりに触れていそうなのに、どの場所にもひも付いていないもの: ${loose.slice(0, 8).join("、")}`]
    : [];
}

function touchedPlaces(s: Side): string[] {
  const moved = [...movedLines(s)].map((m) => m.split(":") as [string, string]);
  const places = codeOf(s.dir, s.now.places.map((p) => p.id))
    .found.filter((l) => moved.some(([f, n]) => f === l.file && Number(n) >= l.from && Number(n) <= l.to))
    .map((l) => l.place);
  return places.length
    ? [`${s.project.name} の、決まりを使う場所を直しています（${[...new Set(places)].join("、")}）。決まりが変わるなら「モデル: かかる」です`]
    : [];
}
