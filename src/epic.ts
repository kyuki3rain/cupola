/** エピックがどの段にいて、何が足りないかを、ファイルと git から毎回計算する。どこにも覚えない。 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkModel, codeOf, labelOf, type Decision, EMPTY, type Model, readModel, readModelAt } from "./ael.ts";
import { isIn } from "./desks.ts";
import { type Epic, type Handover, isTouched, type Item, markOf, type Move, movesOf, parseEpic, parseHandover, plain, textOf } from "./formats.ts";
import { git, gitOk, run, Stop } from "./run.ts";
import { contractGaps } from "./contracts.ts";
import { proofGaps, proofTells, stillBroken } from "./proof.ts";
import { dutiesOf, lastRun } from "./tests.ts";
import { branchOf, forkOf, homeOf, isOpen, isOurs, notOurs, openTower, placeOf, type Project, type Tower, treeOf } from "./tower.ts";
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
  /** このエピックで足した、変えた、消したシナリオ。 */
  moves: Move[];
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

  const doc = epicFile(tree, name, "epic.md");
  if (!existsSync(doc)) throw new Stop(`${name} の epic.md がありません。cupola epic ${name} でもう一度開いてください`);
  const epic = parseEpic(readFileSync(doc, "utf8"));
  const file = epicFile(tree, name, "handover.md");
  const handover = existsSync(file) ? parseHandover(readFileSync(file, "utf8")) : undefined;
  const h = handover?.value;
  const wrong = [...epic.errors.map((e) => `epic.md: ${e}`), ...(handover?.errors ?? []).map((e) => `handover.md: ${e}`)];
  if (epic.value.case && !epic.value.caseUrl && !existsSync(join(tree, `.cupola/cases/${epic.value.case}.md`)))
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
  const moves = movesOf(sides.flatMap((s) => s.before.scenarios), sides.flatMap((s) => s.now.scenarios));
  const result = (stage: Stage, more: string[]): Look => ({
    name,
    tree,
    tower,
    epic: epic.value,
    ...(h ? { handover: h } : {}),
    sides,
    moves,
    stage,
    todo: [...todo, ...more],
    tell,
    heard: words.length > 0,
  });
  const broken = stillBroken(t, name);
  if (broken) return result("仕上げる", [broken]);
  const first: Stage = epic.value.prototype ? "触る" : "組み込む";
  if (wrong.length) return result(h?.agreement ? "組み込む" : first, wrong);

  if (epic.value.model) {
    tell.push(...staleScenarios(sides, moves), ...staleRules(sides, moves));
    const open = agreementGaps(h, moves, epic.value.prototype);
    if (open.length) return result(first, open);
    if (epic.value.prototype && words.length && !saidIn(words, h!.agreement!.words))
      return result("触る", [`合意の引用「${h!.agreement!.words}」が、人の発言に見つかりません`]);
    const woven = [
      ...scenarioGaps(sides, moves),
      ...ruleGaps(sides),
      ...elsewhere(t, sides, moves, tell),
      ...between({ ...t, projects: tower.projects }, sides, tell),
      ...decisionGaps(h!, t, sides, tell),
    ];
    if (woven.length) return result("組み込む", woven);
    if (h!.corners.length === 0)
      return result("深掘りする", ["触らなかった場面（空、重なり、失敗など）を「深掘り」に書いてください"]);
  } else {
    if (moves.length || sides.some((s) => changedRules(s).length || changedDecisions(s).length || changedContracts(s).length))
      return result("組み込む", ["決まり、シナリオ、約束のどれかが変わっています。epic.md を「モデル: かかる」にして、合意から通してください"]);
    for (const s of sides) for (const l of touchedPlaces(s)) tell.push(l);
  }

  if (sides.every((s) => !codeChanged(s))) return result("作り直す", [epic.value.model ? "まだ実装の変更がありません（cupola build）" : "まだ変更がありません。このワークツリーで直接直してください"]);
  const built = sides.flatMap((s) => [
    ...anchorGaps(s),
    ...testGaps(s),
    ...(existsSync(join(s.dir, ".ael")) ? checkSide(s) : []),
  ]);
  const ran = lastRun(tower, name, sides);
  if (ran !== "通った") built.push(ran === "落ちた" ? "テストが落ちているか、流れていません（cupola test）" : "今の中身で cupola test を通してください");
  if (built.length) return result("作り直す", built);
  for (const s of sides) tell.push(...sizes(s), ...strays(s));
  tell.push(...proofTells(t, name, sides));
  return result("仕上げる", [
    ...proofGaps(t, name, sides),
    ...(h?.later ?? []).filter((l) => !l.done).map((l) => `後で直すこと: ${l.text}`),
    ...mergeGaps(name, reposOf(t, tree, sides)),
  ]);
}

/** マージする時に動かすリポジトリ。 */
export interface Repo {
  home: string;
  at: string;
  base: string;
  /** PR の置き場所。 */
  pulls: string;
}
export const reposOf = (t: Tower, tree: string, sides: Side[]): Repo[] => [
  { home: t.root, at: tree, base: t.base, pulls: t.pulls },
  ...sides.filter((s) => !isOurs(t, s.project)).map((s) => ({ home: homeOf(t, s.project), at: s.dir, base: s.project.base, pulls: s.project.pulls ?? t.pulls })),
];

/** マージできない訳。人に聞く前に分かるように、仕上げの段で見る。もう入ったリポジトリは見ない。 */
function mergeGaps(name: string, repos: Repo[]): string[] {
  const dirty = (dir: string, ...more: string[]) => git(dir, "status", "--porcelain", ...more).split("\n").filter(Boolean).map((l) => l.slice(3));
  return repos.flatMap((r) => {
    const { home, at, base } = r;
    const mine = dirty(at);
    const gaps = mine.length ? [`エピックにコミットしていない変更があります（${at}）: ${mine.join("、")}`] : [];
    if (isIn(r, branchOf(name))) return gaps;
    const theirs = dirty(home, "--untracked-files=no");
    const loose = new Set(git(home, "ls-files", "--others", "--full-name").split("\n"));
    const hit = git(home, "diff", "--name-only", "--no-renames", "--diff-filter=A", `${base}...${branchOf(name)}`).split("\n").filter((f) => f && loose.has(f));
    const on = git(home, "branch", "--show-current");
    return [
      ...gaps,
      ...(gitOk(at, "merge-base", "--is-ancestor", base, "HEAD") ? [] : [`${base} が先へ進んでいます。${at} に ${base} をマージし、cupola test を通してください`]),
      ...(on === base ? [] : [`${home} が ${base} ではなく ${on || "枝の無い所"} にいます`]),
      ...(theirs.length ? [`${home} の ${base} に、コミットしていない変更があります。人のものなら、どうするかを聞いてください: ${theirs.join("、")}`] : []),
      ...(hit.length ? [`${home} に、git に入れていない同じ名前のファイルがあります。人のものなら、どうするかを聞いてください: ${hit.join("、")}`] : []),
    ];
  });
}

function projectsOf(t: Tower, tree: string, epic: Epic, wrong: string[]): Project[] {
  const names = epic.projects.length ? epic.projects : t.projects.length === 1 ? [t.projects[0]!.name] : [];
  if (names.length === 0) wrong.push("epic.md の「- 対象:」に、触るプロジェクトを書いてください");
  return names.flatMap((n) => {
    const p = t.projects.find((x) => x.name === n);
    if (!p) wrong.push(`対象の ${n} は .cupola/config.yaml にありません`);
    else if (p.by) wrong.push(notOurs(p));
    else if (!isOpen(t, tree, p)) wrong.push(`${n} のワークツリーがまだありません（cupola epic で同じエピックをもう一度開く）`);
    else return [p];
    return [];
  });
}

function agreementGaps(h: Handover | undefined, moves: Move[], prototype: boolean): string[] {
  if (!h) return [`${prototype ? "プロトタイプを触ってもらい、合意したこと" : "作るもの"}を handover.md と .ael/scenarios.k に書いてください`];
  if (h.requirements.length === 0) return ["「## 要件」がありません"];
  if (!moves.some(isTouched)) return ["人が触って確かめるシナリオがありません（.ael/scenarios.k）"];
  // プロトタイプを作らない時の合意は、出来上がりを触った後の「いいね、入れて」で、マージと一緒に書く。
  if (!prototype) return [];
  if (!h.agreement) return ["人に触ってもらい、合意を cupola agree で書いてください"];
  if (h.agreement.mark !== markOf(h, moves))
    return ["合意の後で、要件、見せ方、シナリオのどれかが変わっています。変わった所をもう一度触ってもらってください"];
  return [];
}

/** 決まりとつながっているか。同じ決まりを使うプロジェクトの全部に、同じ文であるか。 */
function scenarioGaps(sides: Side[], moves: Move[]): string[] {
  const gaps: string[] = [];
  for (const { id, is } of moves) {
    if (!is) continue;
    const has = sides.filter((s) => s.now.scenarios.some((x) => x.id === id));
    const of = (s: Side) => s.now.scenarios.find((x) => x.id === id)!;
    const odd = has.find((s) => textOf(of(s)) !== textOf(of(has[0]!)));
    if (odd) gaps.push(`シナリオ ${id} の文が ${has[0]!.project.name} と ${odd.project.name} で違います`);
    for (const s of has) {
      if (of(s).keeps.length === 0) gaps.push(`シナリオ ${id}（${s.project.name}）に、守る決まり（keeps）がありません`);
      else if (dutiesOf([s]).every((d) => d.scenario.id !== id)) gaps.push(`シナリオ ${id} を確かめる場所が ${s.project.name} にありません。その決まりを使う場所（Operation の satisfies か preserves）を書いてください`);
    }
    const keeps = new Set(has.flatMap((s) => (of(s).only.length ? [] : of(s).keeps)));
    for (const s of sides)
      if (!has.includes(s) && s.now.places.some((p) => p.rules.some((r) => keeps.has(r))))
        gaps.push(`シナリオ ${id} の決まりを ${s.project.name} も使っていますが、そこにシナリオがありません。同じ文で置くか、一部の場所だけの話なら only を書いてください`);
  }
  return gaps;
}

/** 確かめるテストの無いシナリオと、知らない場所を名前にしたつなぎ。 */
function testGaps(s: Side): string[] {
  const duties = dutiesOf([s]);
  const none = Map.groupBy(duties.filter((d) => d.tests.length === 0), (d) => d.place);
  const places = new Set(s.now.places.map((p) => p.id));
  return [
    ...(duties.length && !s.project.test ? [`${s.project.name} にテストのコマンドがありません（.cupola/config.yaml の test）`] : []),
    ...[...none].map(([place, ds]) => `場所 ${place} に、テストの無いシナリオがあります: ${ds.map((d) => d.scenario.id).join("、")}（impl.Bind の verified_by）`),
    ...s.now.scenarios.flatMap((x) => [
      ...x.tests.filter((t) => !places.has(t.place)).map((t) => `シナリオ ${x.id} のテスト ${labelOf(t)} の場所「${t.place}」がありません。3つ目に書けるのは ${[...places].join("、")}`),
      // 一つのテストが場所を回す形では、ある場所だけ抜けても、テストは通る。
      ...new Set(
        x.tests
          .filter((t) => !t.title && x.tests.some((o) => o.place !== t.place && labelOf(o) === labelOf(t)))
          .map((t) => `シナリオ ${x.id} で、同じテスト ${labelOf(t)} をいくつもの場所につないでいます。場所ごとに名前の付いたサブテストにし、「<場所> ← <サブテストの名前>」と書いてください。一度に両方の場所を通るテストなら、← の後にそのテストの名前`),
      ),
    ]),
  ];
}

const changedRules = (s: Side) =>
  [
    ...s.now.rules.filter((r) => s.before.rules.find((o) => o.id === r.id)?.text !== r.text),
    ...s.before.rules.filter((o) => !s.now.rules.some((r) => r.id === o.id)),
  ].map((r) => r.id);

/** 決まりを変えたのに、変えていないシナリオ。今も正しいかは、読まないと分からない。 */
function staleScenarios(sides: Side[], moves: Move[]): string[] {
  const changed = new Set(sides.flatMap((s) => changedRules(s)));
  const stale = new Map(sides.flatMap((s) => s.now.scenarios).filter((s) => !moves.some((m) => m.id === s.id) && s.keeps.some((x) => changed.has(x))).map((s) => [s.id, s.title]));
  return [
    ...(stale.size ? [`決まりを変えましたが、変えていないシナリオがあります。今も正しいか読んでください: ${[...stale.values()].slice(0, 5).map((x) => `「${x}」`).join("")}${stale.size > 5 ? ` ほか ${stale.size - 5}（cupola scenarios）` : ""}`] : []),
    ...moves.filter((m) => m.was && !isTouched(m)).map((m) => `AI が足したシナリオを${m.is ? "変えました" : "消しました"}: ${m.was!.title}`),
  ];
}

/** シナリオの文を変えたのに、守る決まりの文が前のままのもの。決まりだけが古い値で残りやすい。 */
function staleRules(sides: Side[], moves: Move[]): string[] {
  const kept = moves.filter((m) => m.was && (!m.is || textOf(m.is) !== textOf(m.was))).flatMap((m) => m.was!.keeps);
  const changed = new Set(sides.flatMap(changedRules));
  const old = [...new Set(kept)].filter((k) => !changed.has(k) && sides.some((s) => s.now.rules.some((r) => r.id === k)));
  return old.length ? [`前からあるシナリオを変えましたが、守る決まりの文は前のままです（${old.join("、")}）。値や条件が食い違っていないか見てください`] : [];
}

function ruleGaps(sides: Side[]): string[] {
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
      if (!r.covered && !s.now.scenarios.some((f) => f.keeps.includes(r.id)))
        gaps.push(`決まり ${r.id} を確かめるものがありません。シナリオの keeps に書くか、AEL の verified_by か Gap を書いてください`);
    }
  }
  return gaps;
}

/** 変えた決まりを、対象の外のプロジェクトも使っていないか。 */
function elsewhere(t: Tower, sides: Side[], moves: Move[], tell: string[]): string[] {
  const others = t.projects.filter((p) => !sides.some((s) => s.project.name === p.name));
  if (others.length === 0) return [];
  const changed = new Map(sides.flatMap((s) => changedRules(s).map((id) => [id, s.now.rules.find((r) => r.id === id)?.text])));
  return others.flatMap((p) => {
    const there = readModel(homeOf(t, p));
    const both = [
      ...there.rules.filter((r) => changed.has(r.id) && changed.get(r.id) !== r.text).map((r) => `決まり ${r.id}`),
      ...there.scenarios.filter((s) => moves.some((m) => m.id === s.id && (!m.is || textOf(m.is) !== textOf(s)))).map((s) => `シナリオ ${s.id}`),
    ];
    // ほかの道具が付けた名前は、たまたま同じこともあるので、知らせるだけ。
    if (p.by) {
      for (const x of both) tell.push(`変えた${x} と同じ名前が ${p.name}（${p.by}）にもあり、文が違います。同じ決まりなら、${p.name} の側を先に変えて ${p.base} に入れてください。名前が同じだけなら、そのままで構いません`);
      return [];
    }
    return both.map((x) => `変えた${x} を ${p.name} も使っています。epic.md の「- 対象:」に ${p.name} を足し、cupola epic でもう一度開いてください`);
  });
}

/** 約束の文と、守る決まりの文。 */
const contractOf = (m: Model, id: string) => JSON.stringify([m.contracts.find((c) => c.id === id), m.contracts.find((c) => c.id === id)?.rules.map((r) => m.rules.find((x) => x.id === r)?.text)]);
const changedContracts = (s: Side) => [...new Set([...s.now.contracts, ...s.before.contracts].map((c) => c.id))].filter((id) => contractOf(s.now, id) !== contractOf(s.before, id));
/** 約束を、監視塔の全部と突き合わせる。止めるのは、このエピックで変えた約束だけ。ほかは知らせる。 */
function between(t: Tower, sides: Side[], tell: string[]): string[] {
  const ids = new Set(sides.flatMap((s) => s.now.contracts.map((c) => c.id)));
  const changed = new Set(sides.flatMap(changedContracts));
  if (ids.size + changed.size === 0) return [];
  const others = t.projects.filter((p) => !sides.some((s) => s.project.name === p.name)).map((project) => ({ project, now: readModel(homeOf(t, project)) }));
  const all = [...sides, ...others];
  tell.push(...contractGaps(all, sides, new Set([...ids].filter((id) => !changed.has(id))), tell));
  return contractGaps(all, sides, changed, tell);
}

/** どのプロジェクトにも同じ決定があるので、一度だけ言う。 */
const once = (list: string[], line: string) => list.includes(line) || list.push(line);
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
  const others = t.projects.filter((p) => !p.by && !sides.some((s) => s.project.name === p.name));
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
    else if (plain(d.statement) !== plain(i.text))
      gaps.push(`決定 ${i.to} の文が、AEL（「${d.statement}」）と引き継ぎテキスト（「${i.text}」）で違います。後から決めた方に合わせてください`);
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
        once(tell, is ? `AI の決定を変えました: ${what} → 「${is.statement}」` : `AI の決定をやめました: ${what}`);
      else if (is ? !asked.has(was.id) : !gone.has(was.id))
        gaps.push(
          `人の決定 ${what}（「${was.words}」）を${is ? "変えて" : "消して"}います。本人に聞き、${is ? `答えを [人] … → ${was.id}` : `「なくなる決定」に [人] … → ${was.id}`} と書いてください`,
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
function strays(s: Side): string[] {
  const added = movedLines(s);
  const { hits, likes } = looseOf(s.dir, s.now, s.now.rules);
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
  // 決まりの値は、場所の関数の外（ファイルの頭の定数など）にあることも多いので、同じファイルなら言う。
  const places = codeOf(s.dir, s.now.places.filter((p) => p.rules.length).map((p) => p.id))
    .found.filter((l) => moved.some(([f]) => f === l.file))
    .map((l) => l.place);
  const rules = new Set(s.now.places.filter((p) => places.includes(p.id)).flatMap((p) => p.rules));
  const said = s.now.decisions.filter((d) => d.by === "人" && d.rules.some((r) => rules.has(r))).map((d) => `「${d.words}」`);
  return places.length
    ? [`${s.project.name} の、決まりを使う場所のファイルを直しています（${[...new Set(places)].join("、")}）${said.length ? `。人の決定 ${said.slice(0, 6).join("")} が変わっていないか見てください` : ""}。決まりが変わるなら「モデル: かかる」です`]
    : [];
}
